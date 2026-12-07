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

internal sealed record ResolvedDocumentAct(string Key, DocumentOpenFence Fence);

/// <summary>Product call policy and execution shared by the WebSocket and SDK entry points.</summary>
internal static class ProductOpDispatcher {
    // Process lifetime is deliberate: replacing the socket must preserve native execution evidence.
    // TODO: Prove abandoned completion and reconnect replay in a controlled dev session.
    internal static readonly BridgeRequestEvidence RequestEvidence = new();

    /// <summary>The door whose wire format is used for WebSocket attempt replay.</summary>
    internal const string AttemptDoor = "pe-tools/bridge";

    internal static bool IsMutation(Op op) => op.Definition.Effect is OpEffect.SessionWrite or OpEffect.ModelWrite;

    internal static Task<RevitTaskResult<Task<OpRun?>>> RouteBridgeAsync(
        Op op, RevitTaskQueue queue, Func<bool, CancellationToken, Task<OpRun?>> run,
        CancellationToken requestToken, CancellationToken settlementToken,
        Action<RevitTaskResult<Task<OpRun?>>> onLateCompletion) =>
        op.Thread == OpThread.Revit
            ? queue.RunForResult(context => run(true, context.Cancellation), new RevitRunOptions { Label = op.Key },
                settlementToken, onLateCompletion: onLateCompletion)
            : Task.FromResult(new RevitTaskResult<Task<OpRun?>>(RevitTaskOutcome.Completed,
                run(false, requestToken), null, null));

    internal static object? PrepareBridgeRead(Op op, BridgeRequest request, bool onRevitThread,
        CancellationToken cancellationToken, out ResolvedDocumentAct? resolved) {
        OpCallGate.Require(op.Definition, request.DerivedCommand, request.PayloadJson);
        resolved = null;
        return onRevitThread ? ResolveDocument(op, request, false, cancellationToken, out resolved) : null;
    }

    internal static async Task<OpRun> RunBridgeAsync(Op op, BridgeRequest request, object? document,
        CancellationToken cancellationToken, Action onStarted) {
        using var scope = RevitReceiptTransport.EnterRequest(request.RequestId);
        RequestEvidence.Begin(request.RequestId);
        onStarted();
        // The request token outlives the queue turn when a handler returns an incomplete task.
        return await OpRunner.RunAsync(op, request.PayloadJson, document, cancellationToken, request.DerivedCommand)
            .ConfigureAwait(false);
    }

    internal static async Task<SdkWireReply> RunSdkAsync(Op op, object? uiApp, string requestId, string body,
        string? targetJson, Action<string, string?, string?, string?, string?, string?> lateSettle,
        CancellationToken cancellationToken, RevitTaskQueue queue, ScriptingBridgeMessageHandler scripting) {
        body = string.IsNullOrWhiteSpace(body) || body.Trim() == "null" ? "{}" : body;
        var evidenceStarted = false;
        var settlingLate = false;
        try {
            cancellationToken.ThrowIfCancellationRequested();
            OpCallGate.Require(op.Definition, null, body);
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
                        : OpRunner.RunAsync(op, body, document, cancellationToken);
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

    /// <summary>Look up the request before resolving its target. Only an absent attempt may enter the native gate.</summary>
    [System.Runtime.CompilerServices.MethodImpl(System.Runtime.CompilerServices.MethodImplOptions.NoInlining)]
    internal static OpAttempt.Result BeginAttempt(Op op, BridgeRequest request, bool onRevitThread,
        CancellationToken cancellationToken, out object? document, out ResolvedDocumentAct? resolved) {
        document = null;
        resolved = null;
        if (LookupAttempt(request) is { } previous)
            return previous;
        OpCallGate.Require(op.Definition, request.DerivedCommand, request.PayloadJson);
        if (onRevitThread)
            document = ResolveDocument(op, request, true, cancellationToken, out resolved);
        using var process = Process.GetCurrentProcess();
        return OpAttempt.Begin(request.RequestId, AttemptDoor, request.OperationKey, resolved?.Fence.OpenId,
            request.TargetDocumentKey, request.PayloadJson, process.Id,
            new DateTimeOffset(process.StartTime.ToUniversalTime(), TimeSpan.Zero));
    }

    internal static OpAttempt.Result? LookupAttempt(BridgeRequest request) {
        try {
            var observation = OpAttempt.Observe(request.RequestId);
            if (observation is OpAttempt.ObservationAbsent)
                return null;
            if (observation is not OpAttempt.ObservationFound found)
                return new(OpAttempt.Disposition.Unknown, null, null, "The attempt could not be verified.");
            var original = found.Value;
            if (original.Key != request.OperationKey ||
                original.Digest != OpAttempt.Digest(request.OperationKey, request.TargetDocumentKey, request.PayloadJson))
                return new(OpAttempt.Disposition.Conflict, null, null, original.Key);
            var answer = OpAttempt.Read(request.RequestId, AttemptDoor);
            if (answer is null)
                return new(OpAttempt.Disposition.Unknown, null, null, "The attempt record disappeared.");
            if (answer.Terminal?.Verdict == MutationAdmission.Verdicts.Unknown)
                return new(OpAttempt.Disposition.Unknown, null, null, "The original attempt recorded an uncertain outcome.");
            // SDK Read answers for the recorded opening. This door must also verify that opening
            // still exists here. The key and epoch can change during an in-place Save As.
            if (answer.Disposition == OpAttempt.Disposition.Ended || answer.Terminal is not { } terminal ||
                terminal.Verdict == MutationAdmission.Verdicts.Refused ||
                original.OpenId is null || PeDocumentIdentity.TryGetKey(original.OpenId, out _))
                return answer;
            using var process = Process.GetCurrentProcess();
            var ended = new OpAttempt.EndedOutcome(original.RequestId, terminal.Verdict, terminal.Door,
                original.OriginalProcess.pid, original.OriginalProcess.processStartUtc, original.Process,
                original.OpenId, original.Document ?? original.OpenId, original.SavedAfterCommit,
                original.SaveKind, original.SavedUtc, original.SavedPath, null, process.Id,
                process.StartTime.ToUniversalTime().ToString("o", System.Globalization.CultureInfo.InvariantCulture),
                terminal.Response);
            return new(OpAttempt.Disposition.Ended, null, null, ended.Message(), terminal.Door, ended, terminal);
        } catch (Exception ex) when (ex is not OperationCanceledException) {
            return new(OpAttempt.Disposition.Unadmitted, null, null, ex.Message);
        }
    }

    internal static object? ResolveDocument(Op op, BridgeRequest request, bool mutation, CancellationToken cancellationToken,
        out ResolvedDocumentAct? resolved) {
        cancellationToken.ThrowIfCancellationRequested();
        resolved = null;
        if (request.OperationKey == "document.temporary.release") {
            var release = JsonConvert.DeserializeObject<TemporaryDocumentReleaseRequest>(request.PayloadJson, SdkOperations.Json)
                ?? throw DocumentActRefused("stale-fence");
            if (release.ExpectedFence is not { } expected ||
                request.TargetDocumentKey != expected.Key || request.TargetDocumentFence != expected.Fence)
                throw DocumentActRefused("stale-fence");
            var act = RevitDataRequestService.ResolveTemporaryRelease(release);
            Volatile.Write(ref resolved, new(act.Key, act.Fence));
            return null;
        }
        if (op.Definition.Needs == OpNeeds.Nothing)
            return null;

        if (mutation || request.TargetDocumentFence is not null) {
            if (string.IsNullOrWhiteSpace(request.TargetDocumentKey) || request.TargetDocumentFence is not { } fence)
                throw DocumentActRefused("stale-fence");
            var key = request.TargetDocumentKey!;
            var (target, refusal) = PeDocumentIdentity.ResolveActTarget(RevitUiSession.CurrentUIApplication,
                new DocumentActTarget(new DocumentKey(key), new OpenFence(fence.IncarnationId, fence.OpenId, fence.KeyEpoch)));
            if (target is null) {
                var code = refusal ?? "document-closed";
                // The SDK reports a retired Save As key as stale while its opening survives.
                // Bridge intake reports a missing key as not-found, even in that case.
                if (mutation && (code == "document-closed" ||
                    (code == "stale-fence" && !PeDocumentIdentity.ReadSnapshot().Documents.Any(row => row.Key.Value == key))))
                    code = "not-found";
                throw DocumentActRefused(code);
            }
            Volatile.Write(ref resolved, new(key, fence));
            return SdkOperations.Wrap(op.Definition.Needs, target);
        }

        var row = ResolveReadTarget(request.TargetDocumentKey, PeDocumentIdentity.ReadSnapshot().Documents);
        var (document, readRefusal) = PeDocumentIdentity.ResolveActTarget(RevitUiSession.CurrentUIApplication,
            new DocumentActTarget(row.Key, row.Fence));
        if (document is null)
            throw DocumentActRefused(readRefusal ?? "document-closed");
        Volatile.Write(ref resolved, new(row.Key.Value, ProjectFence(row.Fence)!));
        return SdkOperations.Wrap(op.Definition.Needs, document);
    }

    internal static LiveDocument ResolveReadTarget(string? key, IReadOnlyList<LiveDocument> roster, string missing = "document-closed") {
        var matches = roster.Where(row => row.Key.Value == key).Take(2).ToArray();
        if (matches.Length != 1)
            throw DocumentActRefused(matches.Length == 0 ? missing : "ambiguous");
        return matches[0];
    }

    internal static BridgeOperationException DocumentActRefused(string code) {
        var message = code switch {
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
