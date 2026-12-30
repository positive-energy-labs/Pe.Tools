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
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Serialization;
using PeSdk.Public.Identity;
using PeSdk.Public.Operations;
using PeSdk.Public.Ui;
using PeSdk.Public.Wire;
using DbDocument = Autodesk.Revit.DB.Document;

namespace Pe.Revit.Scripting.Run;

public sealed class PeRunDispatcher : IPeAsyncOperationHandler {
    private readonly RevitScriptExecutionService _scriptService;
    private readonly CsMemberDispatcher _memberDispatcher;
    private readonly RevitTaskQueue _queue;
    private readonly IUiDocumentTracker _documents;
    private readonly Func<string, IDisposable>? _enterRequestScope;

    public PeRunDispatcher(
        RevitScriptExecutionService scriptService,
        CsMemberRegistry memberRegistry,
        RevitTaskQueue queue,
        IUiDocumentTracker documents,
        Func<string, IDisposable>? enterRequestScope = null
    ) {
        this._scriptService = scriptService ?? throw new ArgumentNullException(nameof(scriptService));
        this._memberDispatcher = new CsMemberDispatcher(memberRegistry ?? throw new ArgumentNullException(nameof(memberRegistry)));
        this._queue = queue ?? throw new ArgumentNullException(nameof(queue));
        this._documents = documents ?? throw new ArgumentNullException(nameof(documents));
        this._enterRequestScope = enterRequestScope;
        this.Descriptor = new PeOperationDescriptor(
            RunWireLimits.OperationKey,
            EffectClass.DocumentMutating,
            "Execute a C# script source or canonical C# library member under the uniform Run envelope.",
            RequiresFence: false,
            ExecutionMode: PeOperationExecutionMode.OffApiThread
        );
    }

    public PeOperationDescriptor Descriptor { get; }
    public CsMemberRegistry MemberRegistry => this._memberDispatcher.Registry;

    public static PeRunDispatcher Bind(
        PeOperationCatalog catalog,
        RevitScriptExecutionService scriptService,
        CsMemberRegistry memberRegistry,
        RevitTaskQueue queue,
        IUiDocumentTracker documents,
        Func<string, IDisposable>? enterRequestScope = null
    ) {
        if (catalog is null) throw new ArgumentNullException(nameof(catalog));
        var dispatcher = new PeRunDispatcher(scriptService, memberRegistry, queue, documents, enterRequestScope);
        catalog.ReplaceAsync(dispatcher);
        return dispatcher;
    }

    public async Task<PeOperationOutcome> ExecuteAsync(IPeOperationContext context) {
        var runId = string.IsNullOrWhiteSpace(context.RequestId) ? Guid.NewGuid().ToString("N") : context.RequestId;
        var meta = RunInvocationMetadata.Parse(context.MetadataJson);
        RunRequest request;
        try {
            context.CancellationToken.ThrowIfCancellationRequested();
            request = ParseRequest(context.InputJson);
            request.ThrowIfInvalid();
        } catch (OperationCanceledException ex) {
            return BuildCancelledOutcome(runId, RunMode.Read, EffectKnowledge.Unchanged, ex.Message);
        } catch (Exception ex) {
            return OutcomeFromException(runId, RunMode.Read, ex);
        }

        try {
            if (context.ExpectedFence is not null && meta.Key is not null
                && !string.Equals(meta.Key, context.ExpectedFence.DocumentKeyId, StringComparison.Ordinal)) {
                return RejectFence(runId, request.Mode, PeErrorCodes.DocFenceMismatch,
                    $"Metadata key '{meta.Key}' does not match expectedFence document '{context.ExpectedFence.DocumentKeyId}'.");
            }

            CsMemberBinding? memberBinding = null;
            if (request.IsMemberRun) {
                if (!this._memberDispatcher.TryResolve(request.Member!, out memberBinding))
                    return RejectError(runId, request.Mode, "MEMBER_NOT_FOUND", $"C# member '{request.Member}' is not registered.");
                if (memberBinding.Descriptor.ExperimentalDiagnosticId is { } expId
                    && (request.OptIn is null || !request.OptIn.Any(id => string.Equals(id, expId, StringComparison.Ordinal)))) {
                    return RejectError(runId, request.Mode, "EXPERIMENTAL_OPT_IN_REQUIRED",
                        $"C# member '{request.Member}' requires experimental opt-in '{expId}'.");
                }
            }

            var requiresFence = request.Mode != RunMode.Read
                || (memberBinding?.Descriptor.RequiresFence == true);
            if (requiresFence && context.ExpectedFence is null)
                return RejectFence(runId, request.Mode, PeErrorCodes.FenceRequired,
                    $"Run in mode '{request.Mode.ToString().ToLowerInvariant()}' requires an expectedFence.");

            var needsDocTarget = requiresFence
                || context.ExpectedFence is not null
                || meta.Key is not null
                || (memberBinding is not null && memberBinding.Descriptor.DocumentKind != CsMemberDocumentKind.None);

            var needsRevitThread = request.IsSourceRun
                || needsDocTarget
                || (memberBinding?.Descriptor.RequiresRevitThread == true);

            if (!needsRevitThread && memberBinding is not null) {
                using var reqScope = this._enterRequestScope?.Invoke(runId);
                var raw = await this._memberDispatcher.InvokeAsync(
                    request.Member!,
                    request.Input,
                    rawDocument: null,
                    RevitDocumentBinder.Instance,
                    request.OptIn,
                    context.CancellationToken
                ).ConfigureAwait(false);
                var envelope = new RunEnvelopeDiagnostics(
                    request.Mode,
                    OuterTransactionGroupOpened: false,
                    OuterTransactionGroupSkipped: true,
                    SkipReason: "no-document",
                    Assimilated: null,
                    RolledBack: null,
                    RecoveryUncertain: false,
                    PostRollbackRestored: null,
                    PostRollbackChecks: [],
                    PostRollbackResidue: [],
                    ReadModeMutationBlocked: false,
                    IrreversibleGuardAttached: false,
                    BlockedIrreversibleEvents: []
                );
                return BuildMemberSuccessOutcome(runId, request.Mode, raw, envelope, after: null);
            }

            var staOutcome = await this._queue.InvokeAsync<PeOperationOutcome>((uiApp, staToken) => {
                using var linked = CancellationTokenSource.CreateLinkedTokenSource(staToken, context.CancellationToken);
                linked.Token.ThrowIfCancellationRequested();
                (this._documents as UiDocumentTracker)?.SyncWithUiApplication(uiApp);

                DbDocument? resolvedDoc = null;
                if (needsDocTarget) {
                    var (doc, refusal) = ResolveDocTarget(uiApp, this._documents, meta, context.ExpectedFence, requiresFence, runId, request.Mode);
                    if (refusal is not null)
                        return refusal;
                    resolvedDoc = doc;
                } else if (request.IsSourceRun) {
                    resolvedDoc = uiApp.ActiveUIDocument?.Document;
                }

                using var reqScope = this._enterRequestScope?.Invoke(runId);
                if (request.IsSourceRun)
                    return this.ExecuteSourceOnSta(runId, request, resolvedDoc, meta, linked.Token);

                return this.ExecuteMemberOnSta(runId, request, uiApp, resolvedDoc, meta, linked.Token);
            }, timeout: null, cancellationToken: context.CancellationToken).ConfigureAwait(false);

            return staOutcome;
        } catch (RevitTaskCancelledException ex) {
            return BuildCancelledOutcome(runId, request.Mode,
                ex.CancelledBeforeDispatch ? EffectKnowledge.Unchanged : EffectKnowledge.Unknown,
                ex.Message);
        } catch (RevitTaskTimeoutException ex) {
            return BuildFailedOutcome(runId, request.Mode, RunOutcome.TimedOut, PeErrorCodes.Timeout, ex.Message,
                retryable: ex.CancelledBeforeDispatch,
                knowledge: ex.CancelledBeforeDispatch ? EffectKnowledge.Unchanged : EffectKnowledge.Unknown);
        } catch (OperationCanceledException ex) {
            return BuildCancelledOutcome(runId, request.Mode, EffectKnowledge.Unchanged, ex.Message);
        } catch (Exception ex) {
            return OutcomeFromException(runId, request.Mode, ex);
        }
    }

    private PeOperationOutcome ExecuteSourceOnSta(
        string runId,
        RunRequest request,
        DbDocument? document,
        RunInvocationMetadata meta,
        CancellationToken cancellationToken
    ) {
        var seconds = request.Workspace is { TimeoutSeconds: > 0 } ws
            ? Math.Min(ws.TimeoutSeconds, 3600)
            : 600;
        using var timeout = new CancellationTokenSource();
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(timeout.Token, cancellationToken);
        var cancellation = new ScriptCancellationScope(
            linked.Token,
            () => timeout.IsCancellationRequested,
            seconds,
            () => timeout.CancelAfter(TimeSpan.FromSeconds(seconds))
        );

        var executed = this._scriptService.ExecuteUnderEnvelope(document, request, runId, cancellation);
        var script = executed.Data;
        var basisAfter = meta.ChangeRevision is not null && document is { IsValidObject: true }
            ? this._documents.CaptureBasis(document)
            : null;
        var metadataJson = BuildMetadataJson(basisAfter);

        if (script.Status == ScriptExecutionStatus.Succeeded && executed.ViolationCode is null) {
            var (inlineResult, artifact) = MaterializeValue(runId, script.Data);
            var response = RunResponse.Ok(
                runId,
                request.Mode,
                result: inlineResult,
                resultArtifact: artifact,
                output: script.Output,
                envelope: executed.Envelope,
                changes: script.Changes,
                diagnostics: script.Diagnostics,
                failures: script.Failures,
                artifacts: script.Artifacts
            );
            var knowledge = request.Mode == RunMode.Commit
                ? EffectKnowledge.Confirmed
                : EffectKnowledge.Unchanged;
            return PeOperationOutcome.Committed(SerializeWire(response), knowledge, metadataJson);
        }

        var (outcome, opVerdict, code, message) = MapScriptFailure(script, executed.ViolationCode, executed.ViolationMessage);
        var failureResponse = RunResponse.Failure(
            runId,
            outcome,
            request.Mode,
            new RunError(code, message),
            output: script.Output,
            envelope: executed.Envelope,
            changes: script.Changes,
            diagnostics: script.Diagnostics,
            failures: script.Failures,
            artifacts: script.Artifacts
        );
        var failureKnowledge = executed.Envelope?.RecoveryUncertain == true
            ? EffectKnowledge.Unknown
            : request.Mode == RunMode.Commit
                ? EffectKnowledge.Unknown
                : EffectKnowledge.Unchanged;
        return new PeOperationOutcome(
            opVerdict,
            failureKnowledge,
            SerializeWire(failureResponse),
            new PeError(code, message, Retryable: false),
            metadataJson
        );
    }

    private PeOperationOutcome ExecuteMemberOnSta(
        string runId,
        RunRequest request,
        UIApplication uiApp,
        DbDocument? document,
        RunInvocationMetadata meta,
        CancellationToken cancellationToken
    ) {
        var envelopeOptions = new RunEnvelopeOptions(
            Mode: request.Mode,
            AllowIrreversible: request.AllowIrreversible,
            GroupName: $"Pe Run {request.Member}",
            SuppressDialogs: request.Workspace?.SuppressDialogs ?? false
        );

        var envelopeResult = RunEnvelope.Execute(
            uiApp.Application,
            document,
            envelopeOptions,
            _ => this._memberDispatcher
                .InvokeAsync(
                    request.Member!,
                    request.Input,
                    document,
                    RevitDocumentBinder.Instance,
                    request.OptIn,
                    cancellationToken
                )
                .GetAwaiter()
                .GetResult()
        );

        var basisAfter = meta.ChangeRevision is not null && document is { IsValidObject: true }
            ? this._documents.CaptureBasis(document)
            : null;

        if (!envelopeResult.Succeeded) {
            var code = envelopeResult.ViolationCode ?? PeErrorCodes.InternalError;
            var message = envelopeResult.ViolationMessage ?? "Run failed under envelope enforcement.";
            var failureResponse = RunResponse.Failure(
                runId,
                RunOutcome.Failed,
                request.Mode,
                new RunError(code, message),
                envelope: envelopeResult.Diagnostics
            );
            var knowledge = envelopeResult.Diagnostics.RecoveryUncertain
                ? EffectKnowledge.Unknown
                : EffectKnowledge.Unchanged;
            return new PeOperationOutcome(
                OpVerdict.Failed,
                knowledge,
                SerializeWire(failureResponse),
                new PeError(code, message, Retryable: false),
                BuildMetadataJson(basisAfter)
            );
        }

        return BuildMemberSuccessOutcome(runId, request.Mode, envelopeResult.Value, envelopeResult.Diagnostics, basisAfter);
    }

    private static PeOperationOutcome BuildMemberSuccessOutcome(
        string runId,
        RunMode mode,
        object? value,
        RunEnvelopeDiagnostics envelope,
        DocumentBasis? after
    ) {
        var (inlineResult, artifact) = MaterializeValue(runId, value);
        var response = RunResponse.Ok(
            runId,
            mode,
            result: inlineResult,
            resultArtifact: artifact,
            envelope: envelope
        );
        var knowledge = mode == RunMode.Commit
            ? EffectKnowledge.Confirmed
            : mode == RunMode.Preview
                ? EffectKnowledge.Unchanged
                : EffectKnowledge.None;
        return PeOperationOutcome.Committed(SerializeWire(response), knowledge, BuildMetadataJson(after));
    }

    private static (JToken? InlineResult, RunArtifactHandle? Artifact) MaterializeValue(string runId, object? value) {
        if (value is null)
            return (null, null);
        var json = SerializeWire(value);
        return RunResultSpill.Materialize(json, () => AllocateSpillArtifactPath(runId));
    }

    private static string AllocateSpillArtifactPath(string runId) {
        var safeId = new string(runId.Select(ch => Path.GetInvalidFileNameChars().Contains(ch) ? '-' : ch).ToArray());
        if (string.IsNullOrWhiteSpace(safeId)) safeId = Guid.NewGuid().ToString("N");
        var root = Path.Combine(ProductRuntimeLayout.Current.State.PodlessRunsPath, safeId);
        return Path.Combine(root, "result.json");
    }

    private static (DbDocument? Doc, PeOperationOutcome? Refusal) ResolveDocTarget(
        UIApplication uiApp,
        IUiDocumentTracker documents,
        RunInvocationMetadata meta,
        OpenFence? expectedFence,
        bool requiresFence,
        string runId,
        RunMode mode
    ) {
        if (requiresFence && expectedFence is null)
            return (null, RejectFence(runId, mode, PeErrorCodes.FenceRequired,
                $"Run in mode '{mode.ToString().ToLowerInvariant()}' requires an expectedFence."));

        if (expectedFence is not null && meta.Key is not null
            && !string.Equals(meta.Key, expectedFence.DocumentKeyId, StringComparison.Ordinal))
            return (null, RejectFence(runId, mode, PeErrorCodes.DocFenceMismatch,
                $"Metadata key '{meta.Key}' does not match expectedFence document '{expectedFence.DocumentKeyId}'."));

        var resolution = documents.ResolveActTarget(uiApp, expectedFence?.DocumentKeyId ?? meta.Key, expectedFence);
        if (!resolution.Resolved || resolution.Document is null) {
            var err = resolution.Error
                ?? new PeError(PeErrorCodes.DocFenceMismatch, "The selected document no longer has the requested execution fence.", false);
            return (null, RejectFence(runId, mode, err.Code, err.Message));
        }

        var doc = resolution.Document;
        if (meta.ChangeRevision is not null || meta.Source is not null) {
            var basis = documents.CaptureBasis(doc);
            if (basis is null
                || (meta.ChangeRevision is { } rev && basis.Revision != rev)
                || (meta.Source is { } src && !string.Equals(DocumentIdentityExtensions.SourceKeyOf(basis), src, StringComparison.Ordinal))) {
                return (null, RejectFence(runId, mode, PeErrorCodes.DocFenceMismatch,
                    "The reviewed document changed. Read and plan again."));
            }
        }
        return (doc, null);
    }

    private static RunRequest ParseRequest(string? inputJson) {
        var normalized = string.IsNullOrWhiteSpace(inputJson) || inputJson!.Trim() == "null" ? "{}" : inputJson;
        try {
            return JsonConvert.DeserializeObject<RunRequest>(normalized, RevitDataJson.Wire)
                ?? throw BridgeOperationExceptions.BadRequest("Run request payload cannot be null.");
        } catch (JsonException ex) {
            throw BridgeOperationExceptions.BadRequest($"Invalid pe.run request JSON: {ex.Message}");
        }
    }

    private static (RunOutcome Outcome, OpVerdict Verdict, string Code, string Message) MapScriptFailure(
        ExecuteRevitScriptData script,
        string? violationCode,
        string? violationMessage
    ) {
        if (!string.IsNullOrWhiteSpace(violationCode)) {
            var isRefusal = violationCode is RunEnvelopePolicy.PreviewWorksharedAttachedCode or RunEnvelopePolicy.PreviewRefusedCode;
            return (
                isRefusal ? RunOutcome.Refused : RunOutcome.Failed,
                isRefusal ? OpVerdict.Rejected : OpVerdict.Failed,
                violationCode!,
                violationMessage ?? violationCode!
            );
        }

        var message = ScriptFailureText.Of(script);
        return script.Status switch {
            ScriptExecutionStatus.Cancelled => (RunOutcome.Cancelled, OpVerdict.Cancelled, PeErrorCodes.Cancelled, message),
            ScriptExecutionStatus.TimedOut => (RunOutcome.TimedOut, OpVerdict.Failed, PeErrorCodes.Timeout, message),
            ScriptExecutionStatus.CompilationFailed => (RunOutcome.Failed, OpVerdict.Failed, "SCRIPT_COMPILATION_FAILED", message),
            ScriptExecutionStatus.ReferenceResolutionFailed => (RunOutcome.Failed, OpVerdict.Failed, "SCRIPT_REFERENCE_RESOLUTION_FAILED", message),
            ScriptExecutionStatus.Rejected => (RunOutcome.Refused, OpVerdict.Rejected, "SCRIPT_REJECTED", message),
            _ => (RunOutcome.Failed, OpVerdict.Failed, "SCRIPT_RUNTIME_FAILED", message)
        };
    }

    private static PeOperationOutcome RejectFence(string runId, RunMode mode, string code, string message) =>
        RejectError(runId, mode, code, message);

    private static PeOperationOutcome RejectError(string runId, RunMode mode, string code, string message) {
        var response = RunResponse.Failure(runId, RunOutcome.Refused, mode, new RunError(code, message));
        return new PeOperationOutcome(
            OpVerdict.Rejected,
            EffectKnowledge.Unchanged,
            SerializeWire(response),
            new PeError(code, message, Retryable: false)
        );
    }

    private static PeOperationOutcome BuildCancelledOutcome(string runId, RunMode mode, EffectKnowledge knowledge, string message) {
        var response = RunResponse.Failure(runId, RunOutcome.Cancelled, mode, new RunError(PeErrorCodes.Cancelled, message));
        return new PeOperationOutcome(
            OpVerdict.Cancelled,
            knowledge,
            SerializeWire(response),
            new PeError(PeErrorCodes.Cancelled, message, Retryable: false)
        );
    }

    private static PeOperationOutcome BuildFailedOutcome(
        string runId,
        RunMode mode,
        RunOutcome outcome,
        string code,
        string message,
        bool retryable,
        EffectKnowledge knowledge
    ) {
        var response = RunResponse.Failure(runId, outcome, mode, new RunError(code, message, retryable));
        return new PeOperationOutcome(
            OpVerdict.Failed,
            knowledge,
            SerializeWire(response),
            new PeError(code, message, Retryable: retryable)
        );
    }

    private static PeOperationOutcome OutcomeFromException(string runId, RunMode mode, Exception error) {
        if (error is OperationCanceledException or BridgeOperationException { StatusCode: BridgeOperationExceptions.CancelledStatusCode })
            return BuildCancelledOutcome(runId, mode, EffectKnowledge.Unchanged, error.Message);

        if (error is BridgeOperationException bridge) {
            var code = bridge.Issues.FirstOrDefault()?.Code
                ?? (bridge.StatusCode is >= 400 and < 500 ? PeErrorCodes.InvalidRequest : PeErrorCodes.InternalError);
            var isClientError = bridge.StatusCode is >= 400 and < 500;
            var outcome = isClientError ? RunOutcome.Refused : RunOutcome.Failed;
            var verdict = isClientError ? OpVerdict.Rejected : OpVerdict.Failed;
            var response = RunResponse.Failure(runId, outcome, mode, new RunError(code, bridge.Message));
            return new PeOperationOutcome(
                verdict,
                EffectKnowledge.Unchanged,
                SerializeWire(response),
                new PeError(code, bridge.Message, Retryable: false)
            );
        }

        return BuildFailedOutcome(runId, mode, RunOutcome.Failed, PeErrorCodes.InternalError, error.Message,
            retryable: false, knowledge: EffectKnowledge.Unknown);
    }

    private static string? BuildMetadataJson(DocumentBasis? after) {
        if (after is null)
            return null;
        var nativeEvidence = SerializeWire(new {
            documentKey = after.DocumentKeyId,
            revision = after.Revision,
            after = after.ToWire()
        });
        return $"{{\"nativeEvidence\":{nativeEvidence}}}";
    }

    private static string SerializeWire(object? value) {
        if (value is null) return "null";
#if NET8_0_OR_GREATER
        if (value.GetType().IsCollectible)
            return CollectibleJson.Serialize(value, value.GetType(), CollectibleJson.Wire);
#endif
        return JsonConvert.SerializeObject(value, RevitDataJson.Wire);
    }

    private sealed record RunInvocationMetadata(
        string? Via,
        long? ChangeRevision,
        string? Source,
        string? Key
    ) {
        internal static readonly RunInvocationMetadata Empty = new(null, null, null, null);

        internal static RunInvocationMetadata Parse(string? metadataJson) {
            if (string.IsNullOrWhiteSpace(metadataJson)) return Empty;
            try {
                if (JToken.Parse(metadataJson!) is not JObject obj) return Empty;
                var via = ReadString(obj["via"]);
                long? changeRevision = obj["changeRevision"] is JValue { Type: JTokenType.Integer } revVal
                    && revVal.Value<long>() is var r && r >= 0
                    ? r
                    : null;
                return new RunInvocationMetadata(via, changeRevision, ReadString(obj["source"]), ReadString(obj["key"]));
            } catch (JsonException) {
                return Empty;
            }
        }

        private static string? ReadString(JToken? node) =>
            node is JValue { Type: JTokenType.String, Value: string s } && !string.IsNullOrWhiteSpace(s) ? s : null;
    }
}
