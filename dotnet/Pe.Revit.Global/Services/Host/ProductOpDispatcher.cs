using Autodesk.Revit.UI;
using Newtonsoft.Json;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Global.Services.Document;
using Pe.Revit.Operations;
using Pe.Revit.Public.Identity;
using Pe.Revit.Public.Operations;
using Pe.Revit.Public.Ui;
using Pe.Revit.Public.Wire;
using Pe.Shared.HostContracts.Bridge;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Families;
using Pe.Shared.RevitData.Serialization;
using System.Globalization;
using System.Text.Json.Nodes;
using DbDocument = Autodesk.Revit.DB.Document;

namespace Pe.Revit.Global.Services.Host;

public static class ProductOpDispatcher {
    internal static readonly BridgeRequestEvidence RequestEvidence = new();

    internal static bool AllowsFind(OpEffect effect) => HostOperationDefinition.AllowsFindEffect(effect);

    [Op("op.cancel", OpSubject.None, OpTouches.Metadata,
        Does = "Signal cooperative cancellation to one in-flight bridge request, named by the requestId it was sent under. The operation stops at its next checkpoint and answers with a cancelled outcome; work already committed inside Revit is not undone, and an operation that never checks its token cannot be interrupted.",
        Title = "Cancel Bridge Request",
        Finds = ["cancel", "stop", "abort", "request", "timeout"],
        Tier = OpTier.Expert)]
    private static Task<OpCancelData> CancelAsync(OpCancelRequest request, SessionWrite scope, CancellationToken cancellationToken) =>
        throw new NotSupportedException("op.cancel is routed by Pe.Host to the SDK cancellation endpoint.");

    public static void BindOperation(PeOperationCatalog catalog, Op op, RevitTaskQueue queue, IUiDocumentTracker documents) {
        var descriptor = new PeOperationDescriptor(
            op.Key,
            MapEffectClass(op.Definition.Effect),
            op.Definition.Metadata?.Description ?? op.Definition.DisplayName,
            RequiresFence: false,
            ExecutionMode: PeOperationExecutionMode.OffApiThread);
        catalog.ReplaceAsync(new ProductOpHandler(descriptor, op, queue, documents));
    }

    public static async Task<(bool Forward, string Verdict, string? Code, string? Detail, string? ResultJson)> RunFindAsync(
        RevitTaskQueue queue,
        IUiDocumentTracker documents,
        Op op,
        Guid requestId,
        string body,
        string? expectedOpenId,
        Func<bool> isCurrent,
        Action? onAdmit,
        CancellationToken ct) {
        var id = requestId.ToString("D");
        if (!AllowsFind(op.Definition.Effect))
            return (false, "refused", "OperationUnavailable", "This operation requires the Host.", null);

        var normalizedBody = NormalizeBody(body);
        try {
            var pending = queue.InvokeAsync((uiApp, token) => {
                if (!isCurrent())
                    return Task.FromResult((false, "refused", (string?)"StalePage", (string?)"The One Find page changed.", (string?)null));
                (documents as UiDocumentTracker)?.SyncWithUiApplication(uiApp);
                var doc = uiApp.ActiveUIDocument?.Document;
                var openId = doc is null ? null : documents.TryGet(doc)?.Fence.OpenSequence.ToString(CultureInfo.InvariantCulture);
                if (openId != expectedOpenId || (doc is not null && openId is null))
                    return Task.FromResult((false, "refused", (string?)"stale-fence", (string?)"The active Revit document changed. Reopen One Find.", (string?)null));
                return ExecuteFindAttemptAsync(op, doc, id, normalizedBody, token);
            }, timeout: null, cancellationToken: ct);
            if (!pending.IsCompleted) onAdmit?.Invoke();
            var inner = await pending.ConfigureAwait(false);
            return await inner.ConfigureAwait(false);
        } catch (OperationCanceledException) {
            return (false, "cancelled", PeErrorCodes.Cancelled, "The One Find request was cancelled.", null);
        } catch (TimeoutException ex) {
            return (false, "timed_out", PeErrorCodes.Timeout, ex.Message, null);
        } catch (Exception ex) {
            return (false, "failed", ex.GetType().Name, ex.Message, null);
        }
    }

    private static async Task<(bool Forward, string Verdict, string? Code, string? Detail, string? ResultJson)> ExecuteFindAttemptAsync(
        Op op, DbDocument? document, string id, string body, CancellationToken ct) {
        const string door = "pe-tools/find";
        try {
            ct.ThrowIfCancellationRequested();
            var target = Wrap(op.Definition.Needs, document);
            using var scope = RevitReceiptTransport.EnterRequest(id);
            var run = await OpRunner.RunAsync(op, body, target, ct, door).ConfigureAwait(false);
            var outcome = OutcomeFromRun(op, run, after: null);
            var verdict = outcome.Verdict switch {
                OpVerdict.Committed => "ok",
                OpVerdict.Cancelled => "cancelled",
                OpVerdict.Rejected => "refused",
                _ => "failed"
            };
            return (true, verdict, outcome.Error?.Code, outcome.Error?.Message, outcome.ResultJson);
        } catch (Exception error) {
            var outcome = OutcomeFromError(error);
            var verdict = outcome.Verdict switch {
                OpVerdict.Cancelled => "cancelled",
                OpVerdict.Rejected => "refused",
                _ => "failed"
            };
            return (false, verdict, outcome.Error?.Code, outcome.Error?.Message, null);
        }
    }

    internal static Task<PeOperationOutcome> ExecuteSdkAsync(
        Op op,
        IPeOperationContext context,
        RevitTaskQueue queue,
        IUiDocumentTracker documents) =>
        ExecuteSdkCoreAsync(op, context, queue, documents);

    private static async Task<PeOperationOutcome> ExecuteSdkCoreAsync(
        Op op,
        IPeOperationContext context,
        RevitTaskQueue queue,
        IUiDocumentTracker documents) {
        var body = NormalizeBody(context.InputJson);
        var meta = OpInvocationMetadata.Parse(context.MetadataJson);
        var evidenceStarted = false;
        try {
            context.CancellationToken.ThrowIfCancellationRequested();
            OpCallGate.Require(op.Definition, meta.Via, body);
            RequestEvidence.Begin(context.RequestId);
            evidenceStarted = true;

            var needsDocument = op.Definition.Needs != OpNeeds.Nothing || op.Key == "document.temporary.release";
            if (op.Thread == OpThread.Revit || needsDocument || context.ExpectedFence is not null || meta.Key is not null) {
                var dispatch = await queue.InvokeAsync((uiApp, staToken) => {
                    using var linked = CancellationTokenSource.CreateLinkedTokenSource(staToken, context.CancellationToken);
                    linked.Token.ThrowIfCancellationRequested();
                    (documents as UiDocumentTracker)?.SyncWithUiApplication(uiApp);

                    object? wrappedTarget = null;
                    DbDocument? resolvedDoc = null;
                    if (needsDocument || context.ExpectedFence is not null || meta.Key is not null) {
                        var targetKey = meta.Key ?? context.ExpectedFence?.DocumentKeyId;
                        var resolution = documents.ResolveActTarget(uiApp, targetKey, context.ExpectedFence);
                        if (!resolution.Resolved || resolution.Document is null) {
                            var refusalError = resolution.Error
                                ?? new PeError(PeErrorCodes.DocFenceMismatch, "The selected document no longer has the requested execution fence.", false);
                            return StaDispatchResult.Immediate(PeOperationOutcome.Rejected(refusalError));
                        }

                        resolvedDoc = resolution.Document;
                        if (meta.ChangeRevision is not null || meta.Source is not null) {
                            var basis = documents.CaptureBasis(resolvedDoc);
                            if (basis is null
                                || (meta.ChangeRevision is { } expectedRev && basis.Revision != expectedRev)
                                || (meta.Source is { } expectedSrc && !string.Equals(DocumentIdentityExtensions.SourceKeyOf(basis), expectedSrc, StringComparison.Ordinal))) {
                                return StaDispatchResult.Immediate(PeOperationOutcome.Rejected(new PeError(
                                    PeErrorCodes.DocFenceMismatch,
                                    "The reviewed document changed. Read and plan again.",
                                    false)));
                            }
                        }

                        if (op.Key == "document.temporary.release") {
                            var release = JsonConvert.DeserializeObject<TemporaryDocumentReleaseRequest>(body, RevitDataJson.Wire);
                            var resolvedKey = resolution.TrackedDocument?.Key.Id ?? resolvedDoc.DocumentKeyId();
                            var resolvedFence = resolution.TrackedDocument?.Fence.ToWireFence();
                            if (release?.ExpectedFence is null
                                || release.ExpectedFence.Key != resolvedKey
                                || (resolvedFence is not null && release.ExpectedFence.Fence != resolvedFence)) {
                                return StaDispatchResult.Immediate(PeOperationOutcome.Rejected(new PeError(
                                    PeErrorCodes.DocFenceMismatch,
                                    "Temporary release fence does not match the targeted document.",
                                    false)));
                            }
                        }

                        wrappedTarget = Wrap(op.Definition.Needs, resolvedDoc);
                    }

                    using var scope = RevitReceiptTransport.EnterRequest(context.RequestId);
                    var runTask = OpRunner.RunAsync(op, body, wrappedTarget, linked.Token, meta.Via);
                    DocumentBasis? after = null;
                    if (meta.ChangeRevision is not null && resolvedDoc is not null && runTask.IsCompleted)
                        after = documents.CaptureBasis(resolvedDoc);
                    return StaDispatchResult.Deferred(runTask, after);
                }, timeout: null, cancellationToken: context.CancellationToken).ConfigureAwait(false);

                if (dispatch.ImmediateOutcome is { } immediate)
                    return immediate;

                var run = await dispatch.RunTask!.ConfigureAwait(false);
                return OutcomeFromRun(op, run, dispatch.AfterBasis);
            }

            using (RevitReceiptTransport.EnterRequest(context.RequestId)) {
                var offThreadRun = await OpRunner.RunAsync(op, body, null, context.CancellationToken, meta.Via).ConfigureAwait(false);
                return OutcomeFromRun(op, offThreadRun, after: null);
            }
        } catch (RevitTaskCancelledException ex) {
            return PeOperationOutcome.Cancelled(
                ex.CancelledBeforeDispatch ? EffectKnowledge.Unchanged : EffectKnowledge.Unknown,
                ex.Message);
        } catch (RevitTaskTimeoutException ex) {
            return PeOperationOutcome.Failed(
                new PeError(PeErrorCodes.Timeout, ex.Message, Retryable: ex.CancelledBeforeDispatch),
                ex.CancelledBeforeDispatch ? EffectKnowledge.Unchanged : EffectKnowledge.Unknown);
        } catch (OperationCanceledException ex) {
            return PeOperationOutcome.Cancelled(EffectKnowledge.Unchanged, ex.Message);
        } catch (Exception ex) {
            return OutcomeFromError(ex);
        } finally {
            if (evidenceStarted) RequestEvidence.Forget(context.RequestId);
        }
    }

    internal static object? Wrap(OpNeeds needs, DbDocument? document) {
        if (needs == OpNeeds.Nothing)
            return null;
        OpDocumentGate.Require(needs, document != null, document?.IsFamilyDocument == true);
        return needs switch {
            OpNeeds.Document => new RevitDocument(document!),
            OpNeeds.ProjectDocument => new ProjectDocument(document!),
            OpNeeds.FamilyDocument => new FamilyDocument(document!),
            _ => null
        };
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

    internal static DocumentOpenFence? ProjectFence(OpenFence? fence) => fence?.ToWireFence();

    internal static PeOperationOutcome OutcomeFromRun(Op op, OpRun run, DocumentBasis? after) {
        var touchedJson = JsonConvert.SerializeObject(run.Touched, RevitDataJson.Wire);
        var nativeEvidence = after is not null ? ReviewedStepBasis.ToJsonObject(after) : null;
        var metadataJson = BuildMetadataJson(touchedJson, run.EvidenceJson, nativeEvidence);

        if (run.Error is { } error)
            return OutcomeFromError(error, run.Touched, metadataJson);

        try {
            var resultJson = JsonConvert.SerializeObject(run.Response, RevitDataJson.Wire);
            if (run.Response is ExecuteRevitScriptData { Status: ScriptExecutionStatus.Cancelled }) {
                return new PeOperationOutcome(
                    OpVerdict.Cancelled,
                    EffectKnowledge.Unknown,
                    resultJson,
                    new PeError(PeErrorCodes.Cancelled, "Script execution was cancelled.", false),
                    metadataJson);
            }

            var knowledge = MapKnowledge(op.Definition.Effect, run.Touched, succeeded: true);
            return PeOperationOutcome.Committed(resultJson, knowledge, metadataJson);
        } catch (Exception serializationError) {
            return OutcomeFromError(serializationError, run.Touched, metadataJson);
        }
    }

    private static PeOperationOutcome OutcomeFromError(Exception error, Touched? touched = null, string? metadataJson = null) {
        var resolvedTouched = touched ?? new Touched.None();
        metadataJson ??= BuildMetadataJson(JsonConvert.SerializeObject(resolvedTouched, RevitDataJson.Wire), null, null);
        var knowledge = MapKnowledge(OpEffect.Read, resolvedTouched, succeeded: false);

        if (error is OperationCanceledException or BridgeOperationException { StatusCode: BridgeOperationExceptions.CancelledStatusCode }) {
            return PeOperationOutcome.Cancelled(knowledge, error.Message, metadataJson);
        }

        if (error is BridgeOperationException bridge) {
            var code = bridge.Issues.FirstOrDefault()?.Code;
            var mappedCode = MapBridgeErrorCode(code, bridge.StatusCode);
            var detailJson = bridge.Issues.Count > 0
                ? JsonConvert.SerializeObject(bridge.Issues, RevitDataJson.Wire)
                : null;
            var peError = new PeError(mappedCode, bridge.Message, Retryable: false, DetailJson: detailJson);
            if (bridge.StatusCode is >= 400 and < 500 && resolvedTouched is Touched.None)
                return PeOperationOutcome.Rejected(peError, metadataJson);
            return PeOperationOutcome.Failed(peError, knowledge, metadataJson);
        }

        return PeOperationOutcome.Failed(
            new PeError(PeErrorCodes.InternalError, error.Message, Retryable: false),
            knowledge,
            metadataJson);
    }

    private static string MapBridgeErrorCode(string? issueCode, int statusCode) {
        if (string.IsNullOrWhiteSpace(issueCode))
            return statusCode is >= 400 and < 500 ? PeErrorCodes.InvalidRequest : PeErrorCodes.InternalError;
        var trimmed = issueCode!.StartsWith("doc.", StringComparison.Ordinal) ? issueCode.Substring(4) : issueCode;
        return trimmed switch {
            "stale-fence" => PeErrorCodes.DocFenceMismatch,
            "not-found" or "document-closed" => PeErrorCodes.DocumentNotFound,
            "ambiguous" or "linked-read-only" => PeErrorCodes.InvalidRequest,
            _ => issueCode
        };
    }

    private static string? BuildMetadataJson(string? touchedJson, string? evidenceJson, JsonObject? nativeEvidence) {
        var obj = new JsonObject();
        if (!string.IsNullOrWhiteSpace(touchedJson))
            obj["touched"] = JsonNode.Parse(touchedJson!);
        if (!string.IsNullOrWhiteSpace(evidenceJson))
            obj["evidence"] = JsonNode.Parse(evidenceJson!);
        if (nativeEvidence is not null)
            obj["nativeEvidence"] = nativeEvidence;
        return obj.Count > 0 ? obj.ToJsonString() : null;
    }

    private static EffectClass MapEffectClass(OpEffect effect) => effect switch {
        OpEffect.ModelWrite => EffectClass.DocumentMutating,
        OpEffect.SessionWrite or OpEffect.Navigate or OpEffect.Handoff => EffectClass.SessionMutating,
        _ => EffectClass.ReadOnly
    };

    private static EffectKnowledge MapKnowledge(OpEffect effect, Touched touched, bool succeeded) => touched switch {
        Touched.Wrote => EffectKnowledge.Confirmed,
        Touched.Unknown or Touched.RestoreFailed => EffectKnowledge.Unknown,
        Touched.RolledBack or Touched.Restored => EffectKnowledge.Unchanged,
        _ => succeeded
            ? (effect == OpEffect.Read ? EffectKnowledge.None : EffectKnowledge.Confirmed)
            : EffectKnowledge.Unchanged
    };

    private static string NormalizeBody(string? raw) =>
        string.IsNullOrWhiteSpace(raw) || raw!.Trim() == "null" ? "{}" : raw;

    private readonly struct StaDispatchResult {
        public PeOperationOutcome? ImmediateOutcome { get; }
        public Task<OpRun>? RunTask { get; }
        public DocumentBasis? AfterBasis { get; }

        private StaDispatchResult(PeOperationOutcome? immediateOutcome, Task<OpRun>? runTask, DocumentBasis? afterBasis) {
            this.ImmediateOutcome = immediateOutcome;
            this.RunTask = runTask;
            this.AfterBasis = afterBasis;
        }

        public static StaDispatchResult Immediate(PeOperationOutcome outcome) => new(outcome, null, null);
        public static StaDispatchResult Deferred(Task<OpRun> runTask, DocumentBasis? afterBasis) => new(null, runTask, afterBasis);
    }

    private sealed class ProductOpHandler(
        PeOperationDescriptor descriptor,
        Op op,
        RevitTaskQueue queue,
        IUiDocumentTracker documents) : IPeAsyncOperationHandler {
        public PeOperationDescriptor Descriptor { get; } = descriptor;

        public Task<PeOperationOutcome> ExecuteAsync(IPeOperationContext context) =>
            ExecuteSdkAsync(op, context, queue, documents);
    }
}
