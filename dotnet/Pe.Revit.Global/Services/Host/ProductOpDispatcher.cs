using Autodesk.Revit.UI;
using Newtonsoft.Json;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Json;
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
using DbDocument = Autodesk.Revit.DB.Document;

namespace Pe.Revit.Global.Services.Host;

public static class ProductOpDispatcher {
    [Op("op.cancel", OpSubject.None, OpTouches.Metadata,
        Does = "Signal cooperative cancellation to one in-flight bridge request, named by the requestId it was sent under. The operation stops at its next checkpoint and answers with a cancelled outcome; work already committed inside Revit is not undone, and an operation that never checks its token cannot be interrupted.",
        Title = "Cancel Bridge Request",
        Finds = ["cancel", "stop", "abort", "request", "timeout"],
        Tier = OpTier.Expert)]
    private static Task<OpCancelData> CancelAsync(OpCancelRequest request, SessionWrite scope, CancellationToken cancellationToken) =>
        throw new NotSupportedException("op.cancel is routed by Pe.Host to the SDK cancellation endpoint.");

    public static void BindOperation(PeOperationCatalog catalog, Op op, RevitTaskQueue queue, IUiDocumentTracker documents) =>
        catalog.ReplaceAsync(new ProductOpHandler(
            new PeOperationDescriptor(op.Key, MapEffectClass(op),
                op.Definition.Metadata?.Description ?? op.Definition.DisplayName,
                RequiresFence: RequiresFenceFor(op), ExecutionMode: PeOperationExecutionMode.OffApiThread),
            op, queue, documents));

    internal static bool RequiresFenceFor(Op op) {
        if (op.Key is "scripting.execute" or "document.temporary.release") return true;
        return op.Definition.Needs != OpNeeds.Nothing
            && op.Definition.Effect is OpEffect.ModelWrite or OpEffect.SessionWrite or OpEffect.Navigate or OpEffect.Handoff;
    }

    public static async Task<(bool Forward, string Verdict, string? Code, string? Detail, string? ResultJson)> RunFindAsync(
        RevitTaskQueue queue, IUiDocumentTracker documents, Op op, Guid requestId, string body,
        string? expectedOpenId, Func<bool> isCurrent, Action? onAdmit, CancellationToken ct) {
        if (!op.Definition.AllowsFind)
            return (false, "refused", "OperationUnavailable", "This operation requires the Host.", null);
        var id = requestId.ToString("D");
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
                return ExecuteFindAsync(op, doc, id, normalizedBody, token);
            }, timeout: null, cancellationToken: ct);
            if (!pending.IsCompleted) onAdmit?.Invoke();
            return await (await pending.ConfigureAwait(false)).ConfigureAwait(false);
        } catch (OperationCanceledException) {
            return (false, "cancelled", PeErrorCodes.Cancelled, "The One Find request was cancelled.", null);
        } catch (TimeoutException ex) {
            return (false, "timed_out", PeErrorCodes.Timeout, ex.Message, null);
        } catch (Exception ex) {
            return (false, "failed", ex.GetType().Name, ex.Message, null);
        }
    }

    private static async Task<(bool, string, string?, string?, string?)> ExecuteFindAsync(
        Op op, DbDocument? document, string id, string body, CancellationToken ct) {
        try {
            ct.ThrowIfCancellationRequested();
            using var scope = RevitReceiptTransport.EnterRequest(id);
            var run = await OpRunner.RunAsync(op, body, Wrap(op.Definition.Needs, document), ct, "pe-tools/find").ConfigureAwait(false);
            var outcome = OutcomeFromRun(op, run, after: null);
            return (true, FindVerdict(outcome.Verdict), outcome.Error?.Code, outcome.Error?.Message, outcome.ResultJson);
        } catch (Exception error) {
            var outcome = OutcomeFromError(error);
            return (false, FindVerdict(outcome.Verdict), outcome.Error?.Code, outcome.Error?.Message, null);
        }
    }

    internal static async Task<PeOperationOutcome> ExecuteSdkAsync(
        Op op, IPeOperationContext context, RevitTaskQueue queue, IUiDocumentTracker documents) {
        var body = NormalizeBody(context.InputJson);
        var meta = OpInvocationMetadata.Parse(context.MetadataJson);
        try {
            context.CancellationToken.ThrowIfCancellationRequested();
            OpCallGate.Require(op.Definition, meta.Via, body);
            var requiresFence = RequiresFenceFor(op);
            if (requiresFence && context.ExpectedFence is null)
                return PeOperationOutcome.Rejected(new PeError(
                    PeErrorCodes.FenceRequired,
                    $"Mutating operation '{op.Key}' requires an expectedFence.",
                    Retryable: false));
            if (context.ExpectedFence is not null && meta.Key is not null
                && !string.Equals(meta.Key, context.ExpectedFence.DocumentKeyId, StringComparison.Ordinal))
                return PeOperationOutcome.Rejected(new PeError(
                    PeErrorCodes.DocFenceMismatch,
                    $"Metadata key '{meta.Key}' does not match expectedFence document '{context.ExpectedFence.DocumentKeyId}'.",
                    Retryable: false));
            var needsDoc = op.Definition.Needs != OpNeeds.Nothing || op.Key == "document.temporary.release";
            if (op.Thread == OpThread.Revit || needsDoc || requiresFence || context.ExpectedFence is not null || meta.Key is not null) {
                var (immediate, runTask, after) = await queue.InvokeAsync<(PeOperationOutcome?, Task<OpRun>?, DocumentBasis?)>((uiApp, staToken) => {
                    using var linked = CancellationTokenSource.CreateLinkedTokenSource(staToken, context.CancellationToken);
                    linked.Token.ThrowIfCancellationRequested();
                    (documents as UiDocumentTracker)?.SyncWithUiApplication(uiApp);

                    DbDocument? resolvedDoc = null;
                    object? wrappedTarget = null;
                    if (needsDoc || requiresFence || context.ExpectedFence is not null || meta.Key is not null) {
                        var (doc, refusal) = ResolveDocTarget(uiApp, documents, op.Key, body, meta, context.ExpectedFence, requiresFence);
                        if (refusal is not null) return (refusal, null, null);
                        resolvedDoc = doc;
                        wrappedTarget = Wrap(op.Definition.Needs, resolvedDoc);
                    }

                    using var scope = RevitReceiptTransport.EnterRequest(context.RequestId);
                    var task = OpRunner.RunAsync(op, body, wrappedTarget, linked.Token, meta.Via);
                    var basisAfter = meta.ChangeRevision is not null && resolvedDoc is not null && task.IsCompleted
                        ? documents.CaptureBasis(resolvedDoc) : null;
                    return (null, task, basisAfter);
                }, timeout: null, cancellationToken: context.CancellationToken).ConfigureAwait(false);
                return immediate ?? OutcomeFromRun(op, await runTask!.ConfigureAwait(false), after);
            }

            using (RevitReceiptTransport.EnterRequest(context.RequestId))
                return OutcomeFromRun(op, await OpRunner.RunAsync(op, body, null, context.CancellationToken, meta.Via).ConfigureAwait(false), after: null);
        } catch (RevitTaskCancelledException ex) {
            return PeOperationOutcome.Cancelled(ex.CancelledBeforeDispatch ? EffectKnowledge.Unchanged : EffectKnowledge.Unknown, ex.Message);
        } catch (RevitTaskTimeoutException ex) {
            return PeOperationOutcome.Failed(new PeError(PeErrorCodes.Timeout, ex.Message, Retryable: ex.CancelledBeforeDispatch),
                ex.CancelledBeforeDispatch ? EffectKnowledge.Unchanged : EffectKnowledge.Unknown);
        } catch (OperationCanceledException ex) {
            return PeOperationOutcome.Cancelled(EffectKnowledge.Unchanged, ex.Message);
        } catch (Exception ex) {
            return OutcomeFromError(ex);
        }
    }

    private static (DbDocument? Doc, PeOperationOutcome? Refusal) ResolveDocTarget(
        UIApplication uiApp, IUiDocumentTracker documents, string opKey, string body, OpInvocationMetadata meta, OpenFence? expectedFence, bool requiresFence) {
        if (requiresFence && expectedFence is null)
            return (null, PeOperationOutcome.Rejected(new PeError(
                PeErrorCodes.FenceRequired,
                $"Mutating operation '{opKey}' requires an expectedFence.",
                Retryable: false)));
        if (expectedFence is not null && meta.Key is not null
            && !string.Equals(meta.Key, expectedFence.DocumentKeyId, StringComparison.Ordinal))
            return (null, PeOperationOutcome.Rejected(new PeError(
                PeErrorCodes.DocFenceMismatch,
                $"Metadata key '{meta.Key}' does not match expectedFence document '{expectedFence.DocumentKeyId}'.",
                Retryable: false)));
        var resolution = documents.ResolveActTarget(uiApp, expectedFence?.DocumentKeyId ?? meta.Key, expectedFence);
        if (!resolution.Resolved || resolution.Document is null)
            return (null, PeOperationOutcome.Rejected(resolution.Error
                ?? new PeError(PeErrorCodes.DocFenceMismatch, "The selected document no longer has the requested execution fence.", false)));

        var doc = resolution.Document;
        if (meta.ChangeRevision is not null || meta.Source is not null) {
            var basis = documents.CaptureBasis(doc);
            if (basis is null
                || (meta.ChangeRevision is { } rev && basis.Revision != rev)
                || (meta.Source is { } src && !string.Equals(DocumentIdentityExtensions.SourceKeyOf(basis), src, StringComparison.Ordinal)))
                return (null, PeOperationOutcome.Rejected(new PeError(PeErrorCodes.DocFenceMismatch, "The reviewed document changed. Read and plan again.", false)));
        }

        if (opKey == "document.temporary.release") {
            var release = JsonConvert.DeserializeObject<TemporaryDocumentReleaseRequest>(body, RevitDataJson.Wire);
            var key = resolution.TrackedDocument?.Key.Id ?? doc.DocumentKeyId();
            var fence = resolution.TrackedDocument?.Fence.ToWireFence();
            if (release?.ExpectedFence is null || release.ExpectedFence.Key != key || (fence is not null && release.ExpectedFence.Fence != fence))
                return (null, PeOperationOutcome.Rejected(new PeError(PeErrorCodes.DocFenceMismatch, "Temporary release fence does not match the targeted document.", false)));
        }
        return (doc, null);
    }

    internal static object? Wrap(OpNeeds needs, DbDocument? document) {
        if (needs == OpNeeds.Nothing) return null;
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

    internal static string SerializeWire(object? value) {
        if (value is null) return "null";
#if NET8_0_OR_GREATER
        if (value.GetType().IsCollectible)
            return CollectibleJson.Serialize(value, value.GetType(), CollectibleJson.Wire);
#endif
        return JsonConvert.SerializeObject(value, RevitDataJson.Wire);
    }

    internal static PeOperationOutcome OutcomeFromRun(Op op, OpRun run, DocumentBasis? after) {
        var metadataJson = BuildMetadataJson(SerializeWire(run.Touched), run.EvidenceJson, after is not null ? ReviewedStepBasis.ToJson(after) : null);
        if (run.Error is { } error) return OutcomeFromError(error, run.Touched, metadataJson);
        try {
            var resultJson = SerializeWire(run.Response);
            if (run.Response is ExecuteRevitScriptData script && script.Status != ScriptExecutionStatus.Succeeded)
                return OutcomeFromScriptNonSuccess(op, script, resultJson, run.Touched, metadataJson);
            return PeOperationOutcome.Committed(resultJson, MapKnowledge(op.Definition.Effect, run.Touched, succeeded: true), metadataJson);
        } catch (Exception ex) {
            return OutcomeFromError(ex, run.Touched, metadataJson);
        }
    }

    private static PeOperationOutcome OutcomeFromScriptNonSuccess(
        Op op, ExecuteRevitScriptData script, string resultJson, Touched touched, string? metadataJson) {
        var knowledge = MapKnowledge(op.Definition.Effect, touched, succeeded: false);
        var message = ScriptStatusMessage(script);
        var detailJson = SerializeWire(new {
            status = script.Status.ToString(),
            diagnostics = script.Diagnostics,
            failures = script.Failures
        });
        if (script.Status == ScriptExecutionStatus.Cancelled) {
            return new PeOperationOutcome(
                OpVerdict.Cancelled,
                knowledge,
                resultJson,
                new PeError(PeErrorCodes.Cancelled, message, Retryable: false, DetailJson: detailJson),
                metadataJson);
        }
        var code = script.Status switch {
            ScriptExecutionStatus.TimedOut => PeErrorCodes.Timeout,
            ScriptExecutionStatus.CompilationFailed => "SCRIPT_COMPILATION_FAILED",
            ScriptExecutionStatus.ReferenceResolutionFailed => "SCRIPT_REFERENCE_RESOLUTION_FAILED",
            ScriptExecutionStatus.Rejected => "SCRIPT_REJECTED",
            _ => "SCRIPT_RUNTIME_FAILED"
        };
        return new PeOperationOutcome(
            OpVerdict.Failed,
            knowledge,
            resultJson,
            new PeError(code, message, Retryable: false, DetailJson: detailJson),
            metadataJson);
    }

    private static string ScriptStatusMessage(ExecuteRevitScriptData script) {
        var firstError = script.Diagnostics
            .FirstOrDefault(d => d.Severity == ScriptDiagnosticSeverity.Error)?.Message;
        if (!string.IsNullOrWhiteSpace(firstError)) return firstError!;
        var firstDiag = script.Diagnostics.FirstOrDefault()?.Message;
        if (!string.IsNullOrWhiteSpace(firstDiag)) return firstDiag!;
        return script.Status switch {
            ScriptExecutionStatus.Cancelled => "Script execution was cancelled.",
            ScriptExecutionStatus.TimedOut => "Script execution timed out.",
            ScriptExecutionStatus.CompilationFailed => "Script compilation failed.",
            ScriptExecutionStatus.ReferenceResolutionFailed => "Script reference resolution failed.",
            ScriptExecutionStatus.Rejected => "Script execution was rejected.",
            _ => "Script execution failed."
        };
    }

    private static PeOperationOutcome OutcomeFromError(Exception error, Touched? touched = null, string? metadataJson = null) {
        var resolvedTouched = touched ?? new Touched.None();
        metadataJson ??= BuildMetadataJson(SerializeWire(resolvedTouched), null, null);
        var knowledge = MapKnowledge(OpEffect.Read, resolvedTouched, succeeded: false);
        if (error is OperationCanceledException or BridgeOperationException { StatusCode: BridgeOperationExceptions.CancelledStatusCode })
            return PeOperationOutcome.Cancelled(knowledge, error.Message, metadataJson);
        if (error is BridgeOperationException bridge) {
            var rawCode = bridge.Issues.FirstOrDefault()?.Code;
            var mappedCode = string.IsNullOrWhiteSpace(rawCode)
                ? (bridge.StatusCode is >= 400 and < 500 ? PeErrorCodes.InvalidRequest : PeErrorCodes.InternalError)
                : (rawCode!.StartsWith("doc.", StringComparison.Ordinal) ? rawCode.Substring(4) : rawCode) switch {
                    "stale-fence" => PeErrorCodes.DocFenceMismatch,
                    "not-found" or "document-closed" => PeErrorCodes.DocumentNotFound,
                    "ambiguous" or "linked-read-only" => PeErrorCodes.InvalidRequest,
                    _ => rawCode
                };
            var peError = new PeError(mappedCode, bridge.Message, Retryable: false, DetailJson: bridge.Issues.Count > 0 ? SerializeWire(bridge.Issues) : null);
            return bridge.StatusCode is >= 400 and < 500 && resolvedTouched is Touched.None
                ? PeOperationOutcome.Rejected(peError, metadataJson)
                : PeOperationOutcome.Failed(peError, knowledge, metadataJson);
        }
        return PeOperationOutcome.Failed(new PeError(PeErrorCodes.InternalError, error.Message, Retryable: false), knowledge, metadataJson);
    }

    private static string? BuildMetadataJson(string? touchedJson, string? evidenceJson, string? nativeEvidenceJson) {
        var parts = new List<string>(3);
        if (!string.IsNullOrWhiteSpace(touchedJson)) parts.Add($"\"touched\":{touchedJson}");
        if (!string.IsNullOrWhiteSpace(evidenceJson)) parts.Add($"\"evidence\":{evidenceJson}");
        if (!string.IsNullOrWhiteSpace(nativeEvidenceJson)) parts.Add($"\"nativeEvidence\":{nativeEvidenceJson}");
        return parts.Count > 0 ? "{" + string.Join(",", parts) + "}" : null;
    }

    private static string FindVerdict(OpVerdict v) => v switch { OpVerdict.Committed => "ok", OpVerdict.Cancelled => "cancelled", OpVerdict.Rejected => "refused", _ => "failed" };
    internal static EffectClass MapEffectClass(Op op) => op.Definition.Effect switch {
        OpEffect.ModelWrite => op.Definition.Needs == OpNeeds.Nothing ? EffectClass.ExternalSideEffect : EffectClass.DocumentMutating,
        OpEffect.SessionWrite or OpEffect.Navigate or OpEffect.Handoff => EffectClass.SessionMutating,
        _ => EffectClass.ReadOnly
    };
    private static EffectKnowledge MapKnowledge(OpEffect e, Touched t, bool succeeded) => t switch {
        Touched.Wrote => EffectKnowledge.Confirmed,
        Touched.Unknown or Touched.RestoreFailed => EffectKnowledge.Unknown,
        Touched.RolledBack or Touched.Restored => EffectKnowledge.Unchanged,
        _ => succeeded ? (e == OpEffect.Read ? EffectKnowledge.None : EffectKnowledge.Confirmed) : EffectKnowledge.Unchanged
    };
    private static string NormalizeBody(string? raw) => string.IsNullOrWhiteSpace(raw) || raw!.Trim() == "null" ? "{}" : raw;

    private sealed class ProductOpHandler(PeOperationDescriptor descriptor, Op op, RevitTaskQueue queue, IUiDocumentTracker documents) : IPeAsyncOperationHandler {
        public PeOperationDescriptor Descriptor { get; } = descriptor;
        public Task<PeOperationOutcome> ExecuteAsync(IPeOperationContext context) => ExecuteSdkAsync(op, context, queue, documents);
    }
}
