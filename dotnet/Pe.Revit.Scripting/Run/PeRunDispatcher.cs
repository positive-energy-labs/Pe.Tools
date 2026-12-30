using Autodesk.Revit.UI;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Json;
using Pe.Revit.Operations;
using Pe.Revit.Scripting.Execution;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.HostContracts.Run;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.Product;
using Pe.Shared.RevitData.Serialization;
using PeSdk.Public.Identity;
using PeSdk.Public.Operations;
using PeSdk.Public.Ui;
using PeSdk.Public.Wire;
using DbDocument = Autodesk.Revit.DB.Document;

namespace Pe.Revit.Scripting.Run;

public sealed class PeRunDispatcher(
    RevitScriptExecutionService scriptService,
    CsMemberRegistry memberRegistry,
    RevitTaskQueue queue,
    IUiDocumentTracker documents,
    Func<string, IDisposable>? enterRequestScope = null
) : IPeAsyncOperationHandler {
    private readonly CsMemberDispatcher _members = new(memberRegistry ?? throw new ArgumentNullException(nameof(memberRegistry)));

    public PeOperationDescriptor Descriptor { get; } = new(
        RunWireLimits.OperationKey, EffectClass.DocumentMutating,
        "Execute a C# script source or canonical C# library member under the uniform Run envelope.",
        RequiresFence: false, ExecutionMode: PeOperationExecutionMode.OffApiThread);

    public CsMemberRegistry MemberRegistry => this._members.Registry;

    public static PeRunDispatcher Bind(PeOperationCatalog catalog, RevitScriptExecutionService scriptService, CsMemberRegistry memberRegistry,
        RevitTaskQueue queue, IUiDocumentTracker documents, Func<string, IDisposable>? enterRequestScope = null) {
        var dispatcher = new PeRunDispatcher(scriptService, memberRegistry, queue, documents, enterRequestScope);
        catalog.ReplaceAsync(dispatcher);
        return dispatcher;
    }

    public async Task<PeOperationOutcome> ExecuteAsync(IPeOperationContext context) {
        var runId = string.IsNullOrWhiteSpace(context.RequestId) ? Guid.NewGuid().ToString("N") : context.RequestId;
        var (changeRev, source, metaKey) = ParseMeta(context.MetadataJson);
        RunRequest req;
        try {
            context.CancellationToken.ThrowIfCancellationRequested();
            var raw = string.IsNullOrWhiteSpace(context.InputJson) || context.InputJson!.Trim() == "null" ? "{}" : context.InputJson;
            req = JsonConvert.DeserializeObject<RunRequest>(raw, RevitDataJson.Wire) ?? throw BridgeOperationExceptions.BadRequest("Run request payload cannot be null.");
            req.ThrowIfInvalid();
        } catch (OperationCanceledException ex) { return Fail(runId, RunMode.Read, RunOutcome.Cancelled, OpVerdict.Cancelled, PeErrorCodes.Cancelled, ex.Message, EffectKnowledge.Unchanged); }
        catch (Exception ex) { return OutcomeFromException(runId, RunMode.Read, ex); }

        try {
            if (context.ExpectedFence is not null && metaKey is not null && !string.Equals(metaKey, context.ExpectedFence.DocumentKeyId, StringComparison.Ordinal))
                return Reject(runId, req.Mode, PeErrorCodes.DocFenceMismatch, $"Metadata key '{metaKey}' does not match expectedFence document '{context.ExpectedFence.DocumentKeyId}'.");

            CsMemberBinding? binding = null;
            if (req.IsMemberRun) {
                if (!this._members.TryResolve(req.Member!, out binding))
                    return Reject(runId, req.Mode, "MEMBER_NOT_FOUND", $"C# member '{req.Member}' is not registered.");
                if (binding.Descriptor.ExperimentalDiagnosticId is { } expId && (req.OptIn is null || !req.OptIn.Contains(expId, StringComparer.Ordinal)))
                    return Reject(runId, req.Mode, "EXPERIMENTAL_OPT_IN_REQUIRED", $"C# member '{req.Member}' requires experimental opt-in '{expId}'.");
            }

            var requiresFence = req.Mode != RunMode.Read || (binding?.Descriptor.RequiresFence == true);
            if (requiresFence && context.ExpectedFence is null)
                return Reject(runId, req.Mode, PeErrorCodes.FenceRequired, $"Run in mode '{req.Mode.ToString().ToLowerInvariant()}' requires an expectedFence.");

            var needsDoc = requiresFence || context.ExpectedFence is not null || metaKey is not null || (binding is not null && binding.Descriptor.DocumentKind != CsMemberDocumentKind.None);
            var needsSta = req.IsSourceRun || needsDoc || (binding?.Descriptor.RequiresRevitThread == true);

            if (!needsSta && binding is not null) {
                using var _ = enterRequestScope?.Invoke(runId);
                var env = RunEnvelopeDiagnostics.Skipped(req.Mode, "no-document");
                var telemetry = RunTelemetry.ForMember(binding.Descriptor);
                try {
                    var val = await this._members.InvokeAsync(req.Member!, req.Input, null, RevitDocumentBinder.Instance, req.OptIn, context.CancellationToken).ConfigureAwait(false);
                    return MemberOk(runId, req.Mode, val, env, null, telemetry);
                } catch (Exception ex) { return OutcomeFromException(runId, req.Mode, ex, env, telemetry); }
            }

            return await queue.InvokeAsync<PeOperationOutcome>((uiApp, staToken) => {
                using var linked = CancellationTokenSource.CreateLinkedTokenSource(staToken, context.CancellationToken);
                linked.Token.ThrowIfCancellationRequested();
                (documents as UiDocumentTracker)?.SyncWithUiApplication(uiApp);
                DbDocument? doc = null;
                if (needsDoc) {
                    var (resolved, refusal) = ResolveDoc(uiApp, metaKey, changeRev, source, context.ExpectedFence, requiresFence, runId, req.Mode);
                    if (refusal is not null) return refusal;
                    doc = resolved;
                } else if (req.IsSourceRun) doc = uiApp.ActiveUIDocument?.Document;

                using var _ = enterRequestScope?.Invoke(runId);
                return req.IsSourceRun ? this.RunSource(runId, req, doc, changeRev, linked.Token)
                    : this.RunMember(runId, req, uiApp, doc, changeRev, linked.Token, RunTelemetry.ForMember(binding!.Descriptor));
            }, timeout: null, cancellationToken: context.CancellationToken).ConfigureAwait(false);
        } catch (RevitTaskCancelledException ex) { return Fail(runId, req.Mode, RunOutcome.Cancelled, OpVerdict.Cancelled, PeErrorCodes.Cancelled, ex.Message, ex.CancelledBeforeDispatch ? EffectKnowledge.Unchanged : EffectKnowledge.Unknown); }
        catch (RevitTaskTimeoutException ex) { return Fail(runId, req.Mode, RunOutcome.TimedOut, OpVerdict.Failed, PeErrorCodes.Timeout, ex.Message, ex.CancelledBeforeDispatch ? EffectKnowledge.Unchanged : EffectKnowledge.Unknown, ex.CancelledBeforeDispatch); }
        catch (OperationCanceledException ex) { return Fail(runId, req.Mode, RunOutcome.Cancelled, OpVerdict.Cancelled, PeErrorCodes.Cancelled, ex.Message, EffectKnowledge.Unchanged); }
        catch (Exception ex) { return OutcomeFromException(runId, req.Mode, ex); }
    }

    private PeOperationOutcome RunSource(string runId, RunRequest req, DbDocument? doc, long? changeRev, CancellationToken ct) {
        var seconds = req.Workspace is { TimeoutSeconds: > 0 } ws ? Math.Min(ws.TimeoutSeconds, 3600) : 600;
        using var timeout = new CancellationTokenSource();
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(timeout.Token, ct);
        var scope = new ScriptCancellationScope(linked.Token, () => timeout.IsCancellationRequested, seconds, () => timeout.CancelAfter(TimeSpan.FromSeconds(seconds)));
        var res = scriptService.ExecuteUnderEnvelope(doc, req, runId, scope);
        var s = res.Data;
        var metaJson = BuildMeta(changeRev is not null && doc is { IsValidObject: true } ? documents.CaptureBasis(doc) : null);

        if (s.Status == ScriptExecutionStatus.Succeeded && res.ViolationCode is null) {
            var (inline, artifact) = Spill(runId, s.Data);
            var resp = RunResponse.Ok(runId, req.Mode, inline, artifact, s.Output, res.Envelope, s.Changes, s.Diagnostics, s.Failures, s.Artifacts).WithTelemetry(res.Telemetry);
            return PeOperationOutcome.Committed(SerializeWire(resp), req.Mode == RunMode.Commit ? EffectKnowledge.Confirmed : EffectKnowledge.Unchanged, metaJson);
        }

        var (outcome, verdict, code, msg) = MapScriptFailure(s, res.ViolationCode, res.ViolationMessage);
        var failResp = RunResponse.Failure(runId, outcome, req.Mode, new(code, msg), s.Output, res.Envelope, s.Changes, s.Diagnostics, s.Failures, s.Artifacts).WithTelemetry(res.Telemetry);
        var knowledge = failResp.Envelope.Knowledge();
        return new(verdict, knowledge, SerializeWire(failResp), new(code, msg, Retryable: false), metaJson);
    }

    private PeOperationOutcome RunMember(string runId, RunRequest req, UIApplication uiApp, DbDocument? doc, long? changeRev, CancellationToken ct, RunTelemetry telemetry) {
        var envOpts = new RunEnvelopeOptions(req.Mode, req.AllowIrreversible, $"Pe Run {req.Member}", SuppressDialogs: req.Workspace?.SuppressDialogs ?? false);
        var env = RunEnvelope.Execute(uiApp.Application, doc, envOpts, _ => this._members.InvokeAsync(req.Member!, req.Input, doc, RevitDocumentBinder.Instance, req.OptIn, ct).GetAwaiter().GetResult());
        var after = changeRev is not null && doc is { IsValidObject: true } ? documents.CaptureBasis(doc) : null;
        if (env.Succeeded) return MemberOk(runId, req.Mode, env.Value, env.Diagnostics, after, telemetry);
        if (env is { Failure: { } error, ViolationCode: null })
            return OutcomeFromException(runId, req.Mode, error, env.Diagnostics, telemetry, BuildMeta(after));
        var code = env.ViolationCode ?? PeErrorCodes.InternalError;
        var msg = env.ViolationMessage ?? "Run failed under envelope enforcement.";
        var resp = RunResponse.Failure(runId, RunOutcome.Failed, req.Mode, new(code, msg), envelope: env.Diagnostics).WithTelemetry(telemetry);
        return new(OpVerdict.Failed, env.Diagnostics.Knowledge(), SerializeWire(resp), new(code, msg, Retryable: false), BuildMeta(after));
    }

    private (DbDocument? Doc, PeOperationOutcome? Refusal) ResolveDoc(UIApplication uiApp, string? metaKey, long? changeRev, string? source, OpenFence? fence, bool requiresFence, string runId, RunMode mode) {
        if (requiresFence && fence is null) return (null, Reject(runId, mode, PeErrorCodes.FenceRequired, $"Run in mode '{mode.ToString().ToLowerInvariant()}' requires an expectedFence."));
        if (fence is not null && metaKey is not null && !string.Equals(metaKey, fence.DocumentKeyId, StringComparison.Ordinal))
            return (null, Reject(runId, mode, PeErrorCodes.DocFenceMismatch, $"Metadata key '{metaKey}' does not match expectedFence document '{fence.DocumentKeyId}'."));
        var res = documents.ResolveActTarget(uiApp, fence?.DocumentKeyId ?? metaKey, fence);
        if (!res.Resolved || res.Document is null) {
            var err = res.Error ?? new PeError(PeErrorCodes.DocFenceMismatch, "The selected document no longer has the requested execution fence.", false);
            return (null, Reject(runId, mode, err.Code, err.Message));
        }
        if (changeRev is not null || source is not null) {
            var basis = documents.CaptureBasis(res.Document);
            if (basis is null || (changeRev is { } r && basis.Revision != r) || (source is { } s && !string.Equals(DocumentIdentityExtensions.SourceKeyOf(basis), s, StringComparison.Ordinal)))
                return (null, Reject(runId, mode, PeErrorCodes.DocFenceMismatch, "The reviewed document changed. Read and plan again."));
        }
        return (res.Document, null);
    }

    private static PeOperationOutcome MemberOk(string runId, RunMode mode, object? val, RunEnvelopeDiagnostics env, DocumentBasis? after, RunTelemetry telemetry) {
        var (inline, artifact) = Spill(runId, val);
        var resp = RunResponse.Ok(runId, mode, inline, artifact, envelope: env).WithTelemetry(telemetry);
        var knowledge = mode == RunMode.Commit ? EffectKnowledge.Confirmed : mode == RunMode.Preview ? EffectKnowledge.Unchanged : EffectKnowledge.None;
        return PeOperationOutcome.Committed(SerializeWire(resp), knowledge, BuildMeta(after));
    }

    private static (JToken?, RunArtifactHandle?) Spill(string runId, object? val) => val is null ? (null, null) : RunResultSpill.Materialize(SerializeWire(val), () => {
        var safe = new string(runId.Select(ch => Path.GetInvalidFileNameChars().Contains(ch) ? '-' : ch).ToArray());
        return Path.Combine(ProductRuntimeLayout.Current.State.PodlessRunsPath, string.IsNullOrWhiteSpace(safe) ? Guid.NewGuid().ToString("N") : safe, "result.json");
    });

    private static (RunOutcome, OpVerdict, string, string) MapScriptFailure(ExecuteRevitScriptData s, string? vCode, string? vMsg) {
        if (!string.IsNullOrWhiteSpace(vCode)) {
            var refuse = vCode is RunEnvelopePolicy.PreviewWorksharedAttachedCode or RunEnvelopePolicy.PreviewRefusedCode;
            return (refuse ? RunOutcome.Refused : RunOutcome.Failed, refuse ? OpVerdict.Rejected : OpVerdict.Failed, vCode!, vMsg ?? vCode!);
        }
        var msg = ScriptFailureText.Of(s);
        return s.Status switch {
            ScriptExecutionStatus.Cancelled => (RunOutcome.Cancelled, OpVerdict.Cancelled, PeErrorCodes.Cancelled, msg),
            ScriptExecutionStatus.TimedOut => (RunOutcome.TimedOut, OpVerdict.Failed, PeErrorCodes.Timeout, msg),
            ScriptExecutionStatus.CompilationFailed => (RunOutcome.Failed, OpVerdict.Failed, "SCRIPT_COMPILATION_FAILED", msg),
            ScriptExecutionStatus.ReferenceResolutionFailed => (RunOutcome.Failed, OpVerdict.Failed, "SCRIPT_REFERENCE_RESOLUTION_FAILED", msg),
            ScriptExecutionStatus.Rejected => (RunOutcome.Refused, OpVerdict.Rejected, "SCRIPT_REJECTED", msg),
            _ => (RunOutcome.Failed, OpVerdict.Failed, "SCRIPT_RUNTIME_FAILED", msg)
        };
    }

    private static PeOperationOutcome Reject(string runId, RunMode mode, string code, string msg) =>
        Fail(runId, mode, RunOutcome.Refused, OpVerdict.Rejected, code, msg, EffectKnowledge.Unchanged);

    private static PeOperationOutcome Fail(string runId, RunMode mode, RunOutcome outcome, OpVerdict verdict, string code, string msg, EffectKnowledge knowledge, bool retryable = false) =>
        new(verdict, knowledge, SerializeWire(RunResponse.Failure(runId, outcome, mode, new(code, msg, retryable))), new(code, msg, Retryable: retryable));

    private static PeOperationOutcome OutcomeFromException(string runId, RunMode mode, Exception err, RunEnvelopeDiagnostics? envelope = null,
        RunTelemetry? telemetry = null, string? meta = null) {
        var client = err is BridgeOperationException { StatusCode: >= 400 and < 500 };
        var (outcome, verdict, code) = err switch {
            OperationCanceledException or BridgeOperationException { StatusCode: BridgeOperationExceptions.CancelledStatusCode }
                => (RunOutcome.Cancelled, OpVerdict.Cancelled, PeErrorCodes.Cancelled),
            BridgeOperationException b => (client ? RunOutcome.Refused : RunOutcome.Failed, client ? OpVerdict.Rejected : OpVerdict.Failed,
                b.Issues.FirstOrDefault()?.Code ?? (client ? PeErrorCodes.InvalidRequest : PeErrorCodes.InternalError)),
            _ => (RunOutcome.Failed, OpVerdict.Failed, PeErrorCodes.InternalError)
        };
        var response = RunResponse.Failure(runId, outcome, mode, new(code, err.Message), envelope: envelope).WithTelemetry(telemetry ?? RunTelemetry.Empty);
        var knowledge = envelope is null && verdict == OpVerdict.Failed ? EffectKnowledge.Unknown : response.Envelope.Knowledge();
        return new(verdict, knowledge, SerializeWire(response), new(code, err.Message, Retryable: false), meta);
    }

    private static string? BuildMeta(DocumentBasis? after) =>
        after is null ? null : $"{{\"nativeEvidence\":{SerializeWire(new { documentKey = after.DocumentKeyId, revision = after.Revision, after = after.ToWire() })}}}";

    private static string SerializeWire(object? value) =>
        value is null ? "null"
#if NET8_0_OR_GREATER
        : value.GetType().IsCollectible ? CollectibleJson.Serialize(value, value.GetType(), CollectibleJson.Wire)
#endif
        : JsonConvert.SerializeObject(value, RevitDataJson.Wire);

    private static (long? ChangeRev, string? Source, string? Key) ParseMeta(string? json) {
        if (string.IsNullOrWhiteSpace(json)) return (null, null, null);
        try {
            if (JToken.Parse(json!) is not JObject o) return (null, null, null);
            long? rev = o["changeRevision"] is JValue { Type: JTokenType.Integer } v && v.Value<long>() is var r && r >= 0 ? r : null;
            static string? Str(JToken? t) => t is JValue { Type: JTokenType.String, Value: string s } && !string.IsNullOrWhiteSpace(s) ? s : null;
            return (rev, Str(o["source"]), Str(o["key"]));
        } catch (JsonException) { return (null, null, null); }
    }
}
