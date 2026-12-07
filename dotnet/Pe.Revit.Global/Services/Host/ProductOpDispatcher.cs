using Newtonsoft.Json;
using Pe.Revit.Loader;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Operations;
using Pe.Revit.Tasks;
using Pe.Shared.HostContracts.Bridge;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Families;
using System.Runtime.ExceptionServices;
using DbDocument = Autodesk.Revit.DB.Document;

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

    internal static (string ResultJson, string? TouchedJson, string? EvidenceJson) RunSdk(
        Op op, string body, DbDocument? document, CancellationToken cancellationToken,
        Func<string, object?, OperationScope?, object?>? runOnApiThread = null) {
        body = string.IsNullOrWhiteSpace(body) || body.Trim() == "null" ? "{}" : body;
        cancellationToken.ThrowIfCancellationRequested();
        OpCallGate.Require(op.Definition, null, body);
        // The SDK validates any target and admits the attempt before calling the product body.
        var wrapped = SdkOperations.Wrap(op.Definition.Needs, document);
        var running = runOnApiThread is null
            ? OpRunner.RunAsync(op, body, wrapped, cancellationToken)
            : OpRunner.RunAsync(op, wrapped, scope => Task.FromResult(runOnApiThread(body, wrapped, scope)));
        if (!running.IsCompleted)
            throw new InvalidOperationException($"SDK operation '{op.Key}' must complete in its API turn.");
        return SdkResult(running.GetAwaiter().GetResult());
    }

    internal static (string ResultJson, string? TouchedJson, string? EvidenceJson) SdkResult(OpRun ran) {
        if (ran.Error is not null)
            ExceptionDispatchInfo.Capture(ran.Error).Throw();
        return (JsonConvert.SerializeObject(ran.Response, SdkOperations.Json),
            JsonConvert.SerializeObject(ran.Touched, SdkOperations.Json), ran.EvidenceJson);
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
