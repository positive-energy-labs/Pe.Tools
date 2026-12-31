using Autodesk.Revit.UI;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Json;
using Pe.Revit.Operations;
using Pe.Revit.Scripting.Execution;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.HostContracts.Bridge;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Families;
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
        PeOperationOutcome? completed = null;
        var (changeRev, source, metaKey, via) = ParseMeta(context.MetadataJson);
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

            var descriptor = binding?.Descriptor;
            if (descriptor is { RequiresVia: true } && via is null)
                return Reject(runId, req.Mode, PeErrorCodes.InvalidRequest, $"'{req.Member}' is internal; invoke its derived command.");
            if (descriptor?.ScopeType is { } scope && scope != typeof(TransactRead) && req.Mode == RunMode.Read)
                return Reject(runId, req.Mode, PeErrorCodes.InvalidRequest, $"'{req.Member}' requires a write mode.");
            var requiresFence = descriptor?.RequiresFence == true || (req.Mode != RunMode.Read && (descriptor is null || descriptor.DocumentKind != CsMemberDocumentKind.None));
            if (requiresFence && context.ExpectedFence is null)
                return Reject(runId, req.Mode, PeErrorCodes.FenceRequired, $"Run in mode '{req.Mode.ToString().ToLowerInvariant()}' requires an expectedFence.");

            var needsDoc = requiresFence || context.ExpectedFence is not null || metaKey is not null || (binding is not null && binding.Descriptor.DocumentKind != CsMemberDocumentKind.None);
            var needsSta = req.IsSourceRun || needsDoc || (binding?.Descriptor.RequiresRevitThread == true);

            if (!needsSta && binding is not null) {
                using var _ = enterRequestScope?.Invoke(runId);
                var env = RunEnvelopeDiagnostics.Skipped(req.Mode, "no-document");
                var telemetry = RunTelemetry.ForMember(binding.Descriptor);
                try {
                    var val = await this._members.InvokeAsync(req.Member!, req.Input, null, RevitDocumentBinder.Instance, req.OptIn, context.CancellationToken, via: via).ConfigureAwait(false);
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
                return completed = req.IsSourceRun ? this.RunSource(runId, req, doc, changeRev, linked.Token)
                    : this.RunMember(runId, req, uiApp, doc, changeRev, linked.Token, descriptor!, via, RunTelemetry.ForMember(descriptor!));
            }, timeout: null, cancellationToken: context.CancellationToken).ConfigureAwait(false);
        } catch (RevitTaskCancelledException ex) {
            await ex.ExecutionCompletion.ConfigureAwait(false);
            return completed ?? Fail(runId, req.Mode, RunOutcome.Cancelled, OpVerdict.Cancelled, PeErrorCodes.Cancelled, ex.Message, ex.CancelledBeforeDispatch ? EffectKnowledge.Unchanged : EffectKnowledge.Unknown);
        }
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

    private PeOperationOutcome RunMember(string runId, RunRequest req, UIApplication uiApp, DbDocument? doc, long? changeRev, CancellationToken ct, CsMemberDescriptor member, string? via, RunTelemetry telemetry) {
        if (member.InputType == typeof(TemporaryDocumentReleaseRequest)) {
            var expected = req.Input?.ToObject<TemporaryDocumentReleaseRequest>()?.ExpectedFence;
            var tracked = doc is null ? null : documents.TryGet(doc);
            if (tracked is null || expected?.Key != tracked.Key.Id || expected.Fence != tracked.Fence.ToWireFence())
                return Reject(runId, req.Mode, PeErrorCodes.DocFenceMismatch, "Temporary release fence does not match the targeted document.");
        }
        var scope = MemberEffects.Create(member.ScopeType, doc);
        using var window = OperationMonitor.Watch(scope, doc);
        using var door = HomeDoor.Enter(member.InputType == typeof(ExecuteRevitScriptRequest) ? "scripting.execute" : member.MemberId, member.Writes ?? []);
        var opts = new RunEnvelopeOptions(req.Mode, req.AllowIrreversible, $"Pe Run {req.Member}",
            SuppressDialogs: req.Workspace?.SuppressDialogs ?? false, ExternalWindow: window,
            SelfManagedRollback: member.ScopeType == typeof(TransactRead));
        PeOperationOutcome outcome;
        object? value = null;
        try {
            var env = RunEnvelope.Execute(uiApp.Application, doc, opts, _ =>
                this._members.InvokeAsync(req.Member!, req.Input, doc, RevitDocumentBinder.Instance, req.OptIn, ct, scope, via).GetAwaiter().GetResult());
            value = env.Value;
            if (env.Succeeded) {
                if (value is ExecuteRevitScriptData script && script.Status != ScriptExecutionStatus.Succeeded) {
                    var (state, verdict, code, message) = MapScriptFailure(script, null, null);
                    var (inline, artifact) = Spill(runId, script);
                    var response = RunResponse.Failure(runId, state, req.Mode, new(code, message), envelope: env.Diagnostics).WithTelemetry(telemetry) with { Result = inline, ResultArtifact = artifact };
                    var detail = SerializeWire(new { status = script.Status.ToString(), script.Diagnostics, script.Failures });
                    outcome = new(verdict == OpVerdict.Rejected ? OpVerdict.Failed : verdict, EffectKnowledge.Unchanged,
                        SerializeWire(response), new(code, message, false, DetailJson: detail));
                } else outcome = MemberOk(runId, req.Mode, value, env.Diagnostics, null, telemetry);
            } else if (env is { Failure: { } error, ViolationCode: null }) {
                outcome = OutcomeFromException(runId, req.Mode, error, env.Diagnostics, telemetry);
            } else {
                var code = env.ViolationCode ?? PeErrorCodes.InternalError;
                var msg = env.ViolationMessage ?? "Run failed under envelope enforcement.";
                var resp = RunResponse.Failure(runId, RunOutcome.Failed, req.Mode, new(code, msg), envelope: env.Diagnostics).WithTelemetry(telemetry);
                outcome = new(OpVerdict.Failed, env.Diagnostics.Knowledge(), SerializeWire(resp), new(code, msg, Retryable: false));
            }
        } catch (Exception ex) { outcome = OutcomeFromException(runId, req.Mode, ex, telemetry: telemetry); }
        var after = changeRev is not null && doc is { IsValidObject: true } ? documents.CaptureBasis(doc) : null;
        if (window.RecoveryUncertain) scope?.MarkRollbackFailed();
        var touched = MemberEffects.Touch(member.ScopeType, scope?.Facts() ?? ScopeFacts.None, window);
        var knowledge = touched switch {
            Touched.Wrote => EffectKnowledge.Confirmed,
            Touched.Unknown or Touched.RestoreFailed => EffectKnowledge.Unknown,
            Touched.RolledBack or Touched.Restored => EffectKnowledge.Unchanged,
            Touched.None when outcome.Verdict == OpVerdict.Rejected => EffectKnowledge.Unchanged,
            _ => outcome.EffectKnowledge
        };
        var meta = BuildMeta(after, touched, (value as IEvidenced<IObserved>)?.Evidence);
        var finalVerdict = outcome.Verdict == OpVerdict.Rejected && touched is not Touched.None ? OpVerdict.Failed : outcome.Verdict;
        return new(finalVerdict, knowledge, outcome.ResultJson, outcome.Error, meta);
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

    private static PeOperationOutcome Fail(string runId, RunMode mode, RunOutcome outcome, OpVerdict verdict, string code, string msg, EffectKnowledge knowledge, bool retryable = false, RunEnvelopeDiagnostics? envelope = null, string? detail = null) =>
        new(verdict, knowledge, SerializeWire(RunResponse.Failure(runId, outcome, mode, new(code, msg, retryable, detail is null ? null : JToken.Parse(detail)), envelope: envelope)), new(code, msg, Retryable: retryable, DetailJson: detail));

    private static PeOperationOutcome OutcomeFromException(string runId, RunMode mode, Exception err, RunEnvelopeDiagnostics? envelope = null,
        RunTelemetry? telemetry = null, string? meta = null) {
        if (err is OperationCanceledException or BridgeOperationException { StatusCode: BridgeOperationExceptions.CancelledStatusCode }) {
            var cancelResp = RunResponse.Failure(runId, RunOutcome.Cancelled, mode, new(PeErrorCodes.Cancelled, err.Message), envelope: envelope).WithTelemetry(telemetry ?? RunTelemetry.Empty);
            return new(OpVerdict.Cancelled, envelope is null ? EffectKnowledge.Unchanged : cancelResp.Envelope.Knowledge(), SerializeWire(cancelResp), new(PeErrorCodes.Cancelled, err.Message, Retryable: false), meta);
        }
        if (err is BridgeOperationException b) {
            var client = b.StatusCode is >= 400 and < 500;
            var code = b.Issues.FirstOrDefault()?.Code switch {
                "stale-fence" or "doc.stale-fence" => PeErrorCodes.DocFenceMismatch,
                "not-found" or "document-closed" or "doc.not-found" or "doc.document-closed" => PeErrorCodes.DocumentNotFound,
                "ambiguous" or "doc.ambiguous" or "linked-read-only" or "doc.linked-read-only" => PeErrorCodes.InvalidRequest,
                { } raw => raw,
                _ => client ? PeErrorCodes.InvalidRequest : PeErrorCodes.InternalError
            };
            var detail = b.Issues.Count > 0 ? SerializeWire(b.Issues) : null;
            var outcome = client ? RunOutcome.Refused : RunOutcome.Failed;
            var verdict = client ? OpVerdict.Rejected : OpVerdict.Failed;
            var response = RunResponse.Failure(runId, outcome, mode, new(code, b.Message, false, detail is null ? null : JToken.Parse(detail)), envelope: envelope).WithTelemetry(telemetry ?? RunTelemetry.Empty);
            var knowledge = envelope is null ? EffectKnowledge.Unchanged : response.Envelope.Knowledge();
            return new(verdict, knowledge, SerializeWire(response), new(code, b.Message, Retryable: false, DetailJson: detail), meta);
        }
        var failResp = RunResponse.Failure(runId, RunOutcome.Failed, mode, new(PeErrorCodes.InternalError, err.Message), envelope: envelope).WithTelemetry(telemetry ?? RunTelemetry.Empty);
        var failKnowledge = envelope is null ? EffectKnowledge.Unknown : failResp.Envelope.Knowledge();
        return new(OpVerdict.Failed, failKnowledge, SerializeWire(failResp), new(PeErrorCodes.InternalError, err.Message, Retryable: false), meta);
    }

    private static string? BuildMeta(DocumentBasis? after, Touched? touched = null, IObserved? evidence = null) {
        var meta = new JObject();
        if (after is not null) meta["nativeEvidence"] = new JRaw(SerializeWire(new { documentKey = after.DocumentKeyId, revision = after.Revision, after = after.ToWire() }));
        if (touched is not null) meta["touched"] = new JRaw(SerializeWire(touched));
        if (evidence is not null) meta["evidence"] = new JRaw(SerializeWire(evidence));
        return meta.HasValues ? meta.ToString(Formatting.None) : null;
    }

    private static string SerializeWire(object? value) =>
        value is null ? "null"
#if NET8_0_OR_GREATER
        : value.GetType().IsCollectible ? CollectibleJson.Serialize(value, value.GetType(), CollectibleJson.Wire)
#endif
        : JsonConvert.SerializeObject(value, RevitDataJson.Wire);

    private static (long? ChangeRev, string? Source, string? Key, string? Via) ParseMeta(string? json) {
        if (string.IsNullOrWhiteSpace(json)) return default;
        try {
            if (JToken.Parse(json!) is not JObject o) return default;
            long? rev = o["changeRevision"] is JValue { Type: JTokenType.Integer } v && v.Value<long>() is var r && r >= 0 ? r : null;
            static string? Str(JToken? t) => t is JValue { Type: JTokenType.String, Value: string s } && !string.IsNullOrWhiteSpace(s) ? s : null;
            return (rev, Str(o["source"]), Str(o["key"]), Str(o["via"]));
        } catch (JsonException) { return default; }
    }
}
