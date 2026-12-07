using Autodesk.Revit.UI;
using Newtonsoft.Json;
using Pe.Revit.Loader;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Operations;
using Pe.Revit.Scripting.Transport;
using Pe.Revit.Tasks;
using Pe.Shared.HostContracts.Bridge;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Families;
using SdkWireReply = (string Verdict, string? Code, string? Message, string? ResultJson, string? TouchedJson, string? EvidenceJson);

namespace Pe.Revit.Global.Services.Host;

/// <summary>Product call policy and execution for the SDK operation catalog.</summary>
internal static class ProductOpDispatcher {
    // Process lifetime is deliberate: uncertain in-flight operations remain tracked until late settlement.
    internal static readonly BridgeRequestEvidence RequestEvidence = new();

    internal static async Task<SdkWireReply> RunSdkAsync(Op op, object? uiApp, string requestId, string body,
        string? targetJson, string? via, Action<string, string?, string?, string?, string?, string?> lateSettle,
        CancellationToken cancellationToken, RevitTaskQueue queue, ScriptingBridgeMessageHandler scripting) {
        body = string.IsNullOrWhiteSpace(body) || body.Trim() == "null" ? "{}" : body;
        var evidenceStarted = false;
        var settlingLate = false;
        try {
            cancellationToken.ThrowIfCancellationRequested();
            OpCallGate.Require(op.Definition, via, body);
            // Family build and workspace bootstrap can write, but neither acts on an existing document.
            var target = SdkOperationTarget.Parse(targetJson,
                required: op.Definition.Needs != OpNeeds.Nothing || op.Key == "document.temporary.release");
            RequestEvidence.Begin(requestId);
            evidenceStarted = true;

            async Task<SdkOperationReply> ExecuteAsync(UIApplication? app, CancellationToken beforeDispatch) {
                try {
                    beforeDispatch.ThrowIfCancellationRequested();
                    var document = target is null ? null : ResolveSdkDocument(op, target, body,
                        app ?? throw new InvalidOperationException("The Revit API context is unavailable."));
                    using var scope = RevitReceiptTransport.EnterRequest(requestId);
                    // Keep script execution in this API turn so the queue can track a stuck script.
                    // Other handlers use their normal entry point, including those that return an incomplete Task.
                    var running = op.Key == "scripting.execute"
                        ? OpRunner.RunAsync(op, document, scope => Task.FromResult<object?>(scripting.ExecuteOnApiThread(
                            JsonConvert.DeserializeObject<ExecuteRevitScriptRequest>(body, SdkOperations.Json)
                            ?? throw BridgeOperationExceptions.BadRequest("scripting.execute needs a request body."),
                            (RevitDocument)document!, beforeDispatch, scope)))
                        : OpRunner.RunAsync(op, body, document, cancellationToken, via);
                    return SdkOperationReply.FromRun(await running.ConfigureAwait(false));
                } catch (Exception error) {
                    return SdkOperationReply.FromError(error);
                }
            }

            Task<SdkOperationReply> execution;
            if (op.Thread == OpThread.Revit || target is not null) {
                var late = new TaskCompletionSource<RevitTaskResult<Task<SdkOperationReply>>>(TaskCreationOptions.RunContinuationsAsynchronously);
                var queued = await queue.RunForResult(
                    context => ExecuteAsync(context.Application ?? uiApp as UIApplication, context.Cancellation),
                    new RevitRunOptions { Label = op.Key }, cancellationToken,
                    onLateCompletion: result => late.TrySetResult(result)).ConfigureAwait(false);
                execution = SdkOperationReply.FromQueueAsync(queued);
                if (queued.Outcome == RevitTaskOutcome.AbandonedStillRunning) {
                    settlingLate = true;
                    _ = SdkOperationReply.SettleLateAsync(RequestEvidence, requestId,
                        AwaitLateQueueAsync(late.Task), lateSettle);
                    return (await execution.ConfigureAwait(false)).ToWire();
                }
            } else {
                execution = ExecuteAsync(null, cancellationToken);
            }

            // The API queue only knows when a handler returns its Task. A handler that has yielded
            // can still be writing in a subsequent API turn, so use its eventual result for settlement.
            if (!execution.IsCompleted && !await CompletesWithinCancellationGrace(execution, cancellationToken).ConfigureAwait(false)) {
                settlingLate = true;
                _ = SdkOperationReply.SettleLateAsync(RequestEvidence, requestId, execution, lateSettle);
                return (await SdkOperationReply.FromQueueAsync(new(RevitTaskOutcome.AbandonedStillRunning,
                    null, null, $"'{op.Key}' did not settle after cancellation.")).ConfigureAwait(false)).ToWire();
            }
            return (await execution.ConfigureAwait(false)).ToWire();
        } catch (Exception error) {
            return SdkOperationReply.FromError(error).ToWire();
        } finally {
            if (evidenceStarted && !settlingLate)
                RequestEvidence.Forget(requestId);
        }
    }

    private static async Task<SdkOperationReply> AwaitLateQueueAsync(Task<RevitTaskResult<Task<SdkOperationReply>>> late) =>
        await SdkOperationReply.FromQueueAsync(await late.ConfigureAwait(false)).ConfigureAwait(false);

    private static async Task<bool> CompletesWithinCancellationGrace(Task execution, CancellationToken ct) {
        var cancelled = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        using var registration = ct.Register(() => cancelled.TrySetResult(true));
        if (await Task.WhenAny(execution, cancelled.Task).ConfigureAwait(false) == execution)
            return true;
        return await Task.WhenAny(execution, Task.Delay(new RevitTaskQueueOptions().AbandonGrace)).ConfigureAwait(false) == execution;
    }

    private static object? ResolveSdkDocument(Op op, SdkOperationTarget target, string body, UIApplication app) {
        var fence = target.Fence;
        var (document, refusal) = PeDocumentIdentity.ResolveActTarget(app,
            new DocumentActTarget(new DocumentKey(target.Key), new OpenFence(fence.IncarnationId, fence.OpenId, fence.KeyEpoch)));
        if (document is null)
            throw DocumentActRefused(refusal ?? "stale-fence");
        if (op.Key == "document.temporary.release") {
            var release = JsonConvert.DeserializeObject<TemporaryDocumentReleaseRequest>(body, SdkOperations.Json);
            target.RequireMatch(release?.ExpectedFence);
        }
        return SdkOperations.Wrap(op.Definition.Needs, document);
    }

    internal static BridgeOperationException DocumentActRefused(string code, string? message = null) {
        message ??= code switch {
            "not-found" or "document-closed" => "The selected document key is closed.",
            "ambiguous" => "The selected document key names multiple open documents.",
            "linked-read-only" => "The selected document is a loaded link; it is read-only through its host.",
            _ => "The selected document no longer has the requested execution fence."
        };
        return BridgeOperationExceptions.Conflict(message, [BridgeOperationExceptions.Issue("$", code, message, null)]);
    }

    internal static DocumentOpenFence? ProjectFence(OpenFence? fence) =>
        fence is null ? null : new DocumentOpenFence(fence.IncarnationId, fence.OpenId, fence.KeyEpoch);
}
