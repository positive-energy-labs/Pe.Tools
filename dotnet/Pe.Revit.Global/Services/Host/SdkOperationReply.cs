using Newtonsoft.Json;
using Pe.Revit.Loader;
using Pe.Revit.Tasks;
using Pe.Shared.HostContracts.Bridge;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.RevitData.Rehearsal;
using Serilog;

namespace Pe.Revit.Global.Services.Host;

internal sealed record SdkOperationReply(
    string Verdict, string? Code, string? Message, string? ResultJson, string? TouchedJson, string? EvidenceJson) {
    internal (string Verdict, string? Code, string? Message, string? ResultJson, string? TouchedJson, string? EvidenceJson) ToWire() =>
        (this.Verdict, this.Code, this.Message, this.ResultJson, this.TouchedJson, this.EvidenceJson);

    internal static SdkOperationReply FromRun(OpRun run) {
        if (run.Error is { } error)
            return FromError(error, run.Touched, run.EvidenceJson);
        var touched = JsonConvert.SerializeObject(run.Touched, SdkOperations.Json);
        try {
            var result = JsonConvert.SerializeObject(run.Response, SdkOperations.Json);
            return run.Response is ExecuteRevitScriptData { Status: ScriptExecutionStatus.Cancelled }
                ? new(BridgeWire.Verdicts.Cancelled, "Cancelled", "Script execution was cancelled.", result, touched, run.EvidenceJson)
                : new(BridgeWire.Verdicts.Ok, null, null, result, touched, run.EvidenceJson);
        } catch (Exception serializationError) {
            return FromError(serializationError, run.Touched, run.EvidenceJson);
        }
    }

    internal static SdkOperationReply FromError(Exception error, Touched? touched = null, string? evidence = null) {
        var code = (error as BridgeOperationException)?.Issues.FirstOrDefault()?.Code;
        var verdict = error switch {
            OperationCanceledException => BridgeWire.Verdicts.Cancelled,
            BridgeOperationException { StatusCode: BridgeOperationExceptions.CancelledStatusCode } => BridgeWire.Verdicts.Cancelled,
            BridgeOperationException { StatusCode: >= 400 and < 500 }
                when touched is null || (touched is Touched.None && IsRefusal(code)) => BridgeWire.Verdicts.Refused,
            _ => BridgeWire.Verdicts.Failed
        };
        // A rehearsal step's failure redacted as a type no constructor could rebuild keeps its own type's name.
        var typeName = error is RehearsalRedactedException redacted ? redacted.OriginalType : error.GetType().Name;
        return new(verdict, code ?? (verdict == BridgeWire.Verdicts.Refused ? "OperationRefused" : typeName),
            error.Message, null, JsonConvert.SerializeObject(touched ?? new Touched.None(), SdkOperations.Json), evidence);
    }

    // PeDocumentIdentity.ResolveActTarget and SdkOperationTarget emit unprefixed refusal codes
    // ("stale-fence", "document-closed", ...), while BridgeWire.Codes prefixes them with "doc.".
    private static bool IsRefusal(string? code) => code is not null && (
        code is BridgeWire.Codes.NoMatch or BridgeWire.Codes.BadBody or BridgeWire.Codes.AttemptConflict
            or "AttemptConflict" or "not-found" ||
        (code.StartsWith("doc.", StringComparison.Ordinal) ? code.Substring(4) : code) is
            "stale-fence" or "document-closed" or "ambiguous" or "linked-read-only");

    internal static async Task<SdkOperationReply> FromQueueAsync(RevitTaskResult<Task<SdkOperationReply>> queue) {
        if (queue.Ok)
            return await queue.GetValueOrThrow().ConfigureAwait(false);
        if (queue.Outcome == RevitTaskOutcome.Faulted && queue.Fault is { } error)
            return FromError(error);

        var (verdict, code, touched) = queue.Outcome switch {
            // RevitTaskOutcome.TimedOut can also mean "yielded during execution", so this mapping is
            // pre-dispatch only because ProductOpDispatcher sets no RevitRunOptions.Timeout and
            // ExecuteAsync catches every exception inside the API turn.
            RevitTaskOutcome.TimedOut => (BridgeWire.Verdicts.TimedOut, BridgeWire.Codes.TimedOutBeforeDispatch, (Touched)new Touched.None()),
            RevitTaskOutcome.AbandonedStillRunning => (BridgeWire.Verdicts.Abandoned, nameof(RevitTaskOutcome.AbandonedStillRunning),
                new Touched.Unknown(TouchedUnknownReason.CancelledMidEffect)),
            RevitTaskOutcome.CancelledBeforeDispatch => (BridgeWire.Verdicts.Cancelled, BridgeWire.Codes.CancelledBeforeDispatch, new Touched.None()),
            RevitTaskOutcome.CancelledCooperatively => (BridgeWire.Verdicts.Cancelled, nameof(RevitTaskOutcome.CancelledCooperatively),
                new Touched.Unknown(TouchedUnknownReason.CancelledMidEffect)),
            RevitTaskOutcome.RefusedQueueUnresponsive => (BridgeWire.Verdicts.Refused, BridgeWire.Codes.QueueUnresponsive, new Touched.None()),
            _ => (BridgeWire.Verdicts.Refused, BridgeWire.Codes.QueueDisposed, new Touched.None())
        };
        return new(verdict, code, queue.Detail ?? code, null, JsonConvert.SerializeObject(touched, SdkOperations.Json), null);
    }

    internal static async Task SettleLateAsync(BridgeRequestEvidence evidence, string requestId,
        Task<SdkOperationReply> completion, Action<string, string?, string?, string?, string?, string?> settle) {
        evidence.Uncertain(requestId, nameof(RevitTaskOutcome.AbandonedStillRunning));
        try {
            var end = await completion.ConfigureAwait(false);
            settle(end.Verdict, end.Code, end.Message, end.ResultJson, end.TouchedJson, end.EvidenceJson);
        } catch (Exception error) {
            Log.Error(error, "SDK operation {RequestId} could not publish its late receipt", requestId);
        } finally {
            evidence.Forget(requestId);
        }
    }
}
