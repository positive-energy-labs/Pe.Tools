using Autodesk.Revit.UI;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.Revit.Global.Services.Document;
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
using Serilog;
using System.Diagnostics;
using DbDocument = Autodesk.Revit.DB.Document;
using SdkWireReply = (string Verdict, string? Code, string? Message, string? ResultJson, string? TouchedJson, string? EvidenceJson);

namespace Pe.Revit.Global.Services.Host;

/// <summary>Product call policy and execution for the SDK operation catalog.</summary>
internal static class ProductOpDispatcher {
    // Process lifetime is deliberate: uncertain in-flight operations remain tracked until late settlement.
    internal static readonly BridgeRequestEvidence RequestEvidence = new();
    internal static bool AllowsFind(OpEffect effect) => HostOperationDefinition.AllowsFindEffect(effect);

    /// <summary>Queue an authenticated Person request. The admission callback runs before control returns to Revit.</summary>
    internal static async Task<(JObject Frame, bool Forward)> RunFindAsync(
        RevitTaskQueue queue, Op op, Guid requestId, string body, string? expectedOpenId,
        Func<bool> isCurrent, Action? onAdmit, CancellationToken ct) {
        var id = requestId.ToString("D");
        if (!AllowsFind(op.Definition.Effect))
            return FindRefusal("OperationUnavailable", "This operation requires the Host.");
        try {
            var pending = queue.RunForResult(context => {
                if (!isCurrent() || context.Application is not { } app)
                    return Task.FromResult(FindRefusal("StalePage", "The One Find page changed."));
                var document = app.ActiveUIDocument?.Document;
                var openId = document is null ? null : DocumentTrackerAccessor.Current?.Find(document)?.OpenId;
                return ExecuteFindAsync(document is not null, openId, expectedOpenId,
                    () => RunFindAttemptAsync(op, document, openId, id, body, context.Cancellation));
            }, new RevitRunOptions { RequestId = id, Label = op.Key }, ct);
            if (!pending.IsCompleted) onAdmit?.Invoke();
            var queued = await pending.ConfigureAwait(false);
            return queued.Ok
                ? await queued.GetValueOrThrow().ConfigureAwait(false)
                : FindRefusal(queued.Outcome.ToString(), queued.Detail ?? "Revit did not run the operation.");
        } catch (ArgumentException error) {
            return FindRefusal("AttemptAlreadyQueued", error.Message);
        }
    }

    private static (JObject Frame, bool Forward) FindRefusal(string code, string message) =>
        (new JObject { ["verdict"] = BridgeWire.Verdicts.Refused, ["code"] = code, ["detail"] = message }, false);

    internal static Task<(JObject Frame, bool Forward)> ExecuteFindAsync(
        bool hasDocument, string? openId, string? expectedOpenId, Func<Task<(JObject Frame, bool Forward)>> run) {
        if (openId != expectedOpenId || hasDocument && openId is null)
            return Task.FromResult(FindRefusal("stale-fence", "The active Revit document changed. Reopen One Find."));
        return run();
    }

    private static async Task<(JObject Frame, bool Forward)> RunFindAttemptAsync(
        Op op, DbDocument? document, string? openId, string id, string body, CancellationToken ct) {
        const string door = "pe-tools/find";
        JObject Frame(SdkOperationReply reply) => JObject.FromObject(new {
            requestId = id, key = op.Key, verdict = reply.Verdict, code = reply.Code, detail = reply.Message,
            result = reply.ResultJson is { } result ? JToken.Parse(result) : null,
            touched = reply.TouchedJson is { } touched ? JToken.Parse(touched) : null,
            evidence = reply.EvidenceJson is { } evidence ? JToken.Parse(evidence) : null
        }, JsonSerializer.Create(SdkOperations.Json));
        try {
            ct.ThrowIfCancellationRequested();
            var target = SdkOperations.Wrap(op.Definition.Needs, document);
            using var process = Process.GetCurrentProcess();
            var start = new DateTimeOffset(process.StartTime.ToUniversalTime());
            var clock = Stopwatch.StartNew();
            var attempt = OpAttempt.Begin(id, door, op.Key, openId, OpAttempt.DocumentOf(openId), body, process.Id, start);
            Log.Debug("One Find SDK attempt admission took {ElapsedMs} ms", clock.Elapsed.TotalMilliseconds);
            if (attempt.Disposition == OpAttempt.Disposition.Replay && attempt.Response is { } replay)
                return (JObject.Parse(replay), false);
            if (attempt.Disposition is not (OpAttempt.Disposition.Admitted or OpAttempt.Disposition.Unreceipted))
                return (Frame(SdkOperationReply.FromError(BridgeOperationExceptions.BadRequest(
                    attempt.Detail ?? $"Operation attempt is {attempt.Disposition}."))), false);
            using var request = RevitReceiptTransport.EnterRequest(id);
            var result = attempt.Disposition == OpAttempt.Disposition.Admitted
                ? SdkOperationReply.FromRun(await OpRunner.RunAsync(op, body, target, ct, door).ConfigureAwait(false))
                : SdkOperationReply.FromError(BridgeOperationExceptions.BadRequest(attempt.Detail ?? "The SDK could not open the receipt."));
            var frame = Frame(result);
            try {
                OpAttempt.Complete(id, door, attempt.Receipt, result.Verdict, frame.ToString(Formatting.None));
            } catch (Exception error) {
                Log.Error(error, "One Find operation {RequestId} did not record a durable result", id);
                return (new JObject {
                    ["verdict"] = "unknown", ["code"] = "ReceiptUnavailable",
                    ["detail"] = "Revit may have run the operation. Check Revit before trying again."
                }, false);
            }
            return (frame, true);
        } catch (Exception error) {
            return (Frame(SdkOperationReply.FromError(error)), false);
        }
    }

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
                    var (document, resolved) = target is null ? (null, null) : ResolveSdkDocument(op, target, body,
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
                    // A reviewed step that finished in this API turn states the basis it left: nothing else could
                    // edit between its last commit and this read, so the next step of its command can chain on it.
                    var after = target?.ChangeRevision is not null && resolved is not null && running.IsCompleted
                        ? PeDocumentIdentity.Observe(resolved)
                        : null;
                    return SdkOperationReply.FromRun(ReviewedStepBasis.Attach(await running.ConfigureAwait(false), after));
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

    private static (object? Wrapped, DbDocument Document) ResolveSdkDocument(Op op, SdkOperationTarget target, string body, UIApplication app) {
        var fence = target.Fence;
        var (document, refusal) = PeDocumentIdentity.ResolveActTarget(app,
            new DocumentActTarget(new DocumentKey(target.Key), new OpenFence(fence.IncarnationId, fence.OpenId, fence.KeyEpoch)));
        if (document is null)
            throw DocumentActRefused(refusal ?? "stale-fence");
        // The reviewed basis (or the one the previous step of the command returned) can already be stale while its
        // SSE update is still in flight. Revision and source are checked here, exactly; the host's roster check may lag.
        if (target.ChangeRevision is { } reviewed && PeDocumentIdentity.Observe(document) is var observed
            && (observed.Revision != reviewed || target.Source is { } source && observed.Source.Value != source))
            throw DocumentActRefused("stale-fence", "The reviewed document changed. Read and plan again.");
        if (op.Key == "document.temporary.release") {
            var release = JsonConvert.DeserializeObject<TemporaryDocumentReleaseRequest>(body, SdkOperations.Json);
            target.RequireMatch(release?.ExpectedFence);
        }
        return (SdkOperations.Wrap(op.Definition.Needs, document), document);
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
