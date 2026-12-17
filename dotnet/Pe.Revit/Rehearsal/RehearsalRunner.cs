using System.Runtime.ExceptionServices;
using Autodesk.Revit.DB;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Failures;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Operations;
using Pe.Revit.Tasks;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Ducts;
using Pe.Shared.RevitData.Rehearsal;
using Pe.Shared.RevitData.Space;
using Serilog;

namespace Pe.Revit.Rehearsal;

/// <summary>
///     Internal specification for one rehearsal run executed through <see cref="RehearsalRunner" />.
///     Gate facts are derived solely from the document and the closed <see cref="RecipeKind" /> — never caller-asserted.
///     <see cref="RecipeSha256" /> must be the canonical SHA-256 of the real recipe payload.
/// </summary>
internal sealed record RehearsalRunSpec(
    string Name,
    RehearsalRecipeKind RecipeKind,
    string RecipeSha256,
    string? RunId = null,
    RehearsalAlternativeRef? Alternative = null,
    int OptionCount = 1,
    IReadOnlyCollection<long>? TrackElementIds = null,
    OperationScope? Scope = null,
    CancellationToken CancellationToken = default
);

/// <summary>Structured reads collected inside a Stage B rehearsal group after inner commit(s) and before rollback.</summary>
internal sealed record RehearsalReadings<TResult>(
    TResult Value,
    IReadOnlyList<DuctSystem>? Systems = null,
    SpaceStagingReceipt? Region = null
);

/// <summary>Result of one rehearsal run: the durable <see cref="Outcome" /> plus the caller's typed <see cref="Value" /> when confirmed.</summary>
internal sealed record RehearsalExecution<TResult>(
    RehearsalOutcome Outcome,
    TResult? Value
);

/// <summary>
///     Context passed to recipe steps and post-commit readers inside the open Stage B <see cref="TransactionGroup" />.
///     Provides cooperative cancellation checkpoints and inner-commit transaction helpers (configured with
///     <see cref="PeToolsFailureHandling.RejectErrors" /> and non-modal handling). Stage A has no API here.
/// </summary>
internal sealed class RehearsalStepContext {
    private readonly OperationMonitor.Window _window;

    internal RehearsalStepContext(Document document, CancellationToken cancellationToken, OperationMonitor.Window window) {
        this.Document = document;
        this.CancellationToken = cancellationToken;
        this._window = window;
    }

    public Document Document { get; }
    public CancellationToken CancellationToken { get; }

    /// <summary>Cooperative cancellation checkpoint between recipe steps and before reads.</summary>
    public void ThrowIfCancellationRequested() => this.CancellationToken.ThrowIfCancellationRequested();

    /// <summary>Commits one inner sandbox-prefixed transaction inside the rehearsal's Stage B TransactionGroup.</summary>
    public void CommitStep(string stepName, Action work) =>
        _ = this.CommitStep(stepName, () => { work(); return true; });

    /// <summary>
    ///     Commits one inner sandbox-prefixed transaction inside the rehearsal's Stage B TransactionGroup,
    ///     using the same failure preprocessing (<see cref="PeToolsFailureHandling.RejectErrors" />, clear after
    ///     rollback, no forced modal dialogs) used by duct writers.
    /// </summary>
    public T CommitStep<T>(string stepName, Func<T> work) {
        this.ThrowIfCancellationRequested();
        var diagnostics = new List<(bool IsError, string Message)>();
        using var sandbox = DocumentSandbox.BeginCommit(this.Document, DocumentSandbox.TransactionNamePrefix + stepName);
        var options = sandbox.Transaction.GetFailureHandlingOptions();
        _ = options.SetFailuresPreprocessor(new DelegatingFailuresPreprocessor(a => PeToolsFailureHandling.RejectErrors(a, diagnostics)));
        _ = options.SetClearAfterRollback(true);
        _ = options.SetForcedModalHandling(false);
        sandbox.Transaction.SetFailureHandlingOptions(options);
        var result = work();
        sandbox.Complete();
        this.ThrowIfCancellationRequested();
        return result;
    }

    /// <summary>Sorted distinct UniqueIds of elements added during this rehearsal that currently exist before rollback.</summary>
    public IReadOnlyList<string> CollectCreatedUniqueIds() {
        var ids = new SortedSet<string>(StringComparer.Ordinal);
        foreach (var change in this._window.Changes) {
            if (change.Ids is null) continue;
            foreach (var id in change.Ids.Added) {
                if (this.Document.GetElement(id.ToElementId()) is { } element && !string.IsNullOrEmpty(element.UniqueId))
                    _ = ids.Add(element.UniqueId);
            }
        }
        return ids.ToArray();
    }

    /// <summary>Sorted distinct ElementIds of the same elements <see cref="CollectCreatedUniqueIds" /> names.</summary>
    public IReadOnlyList<long> CollectCreatedElementIds() {
        var ids = new SortedSet<long>();
        foreach (var change in this._window.Changes) {
            if (change.Ids is null) continue;
            foreach (var id in change.Ids.Added) {
                if (this.Document.GetElement(id.ToElementId()) is { } element && !string.IsNullOrEmpty(element.UniqueId))
                    _ = ids.Add(id);
            }
        }
        return ids.ToArray();
    }

    /// <summary>Sorted distinct ElementIds added or modified during this rehearsal that currently exist before rollback.</summary>
    public IReadOnlyList<long> CollectTouchedElementIds() {
        var ids = new SortedSet<long>();
        foreach (var change in this._window.Changes) {
            if (change.Ids is null) continue;
            foreach (var id in change.Ids.Added) {
                if (this.Document.GetElement(id.ToElementId()) is not null)
                    _ = ids.Add(id);
            }
            foreach (var id in change.Ids.Modified) {
                if (this.Document.GetElement(id.ToElementId()) is not null)
                    _ = ids.Add(id);
            }
        }
        return ids.ToArray();
    }
}

/// <summary>
///     The ONE native rehearsal owner in the Revit libraries (J9 / ADR 0075), kept <c>internal</c> so arbitrary
///     scripts or Pods cannot bypass the closed recipe vocabulary.
///     Runs J1 Stage B only (TransactionGroup + inner Commit + RollBack) after the single portable
///     <see cref="RehearsalLegalityGate" /> admits the run from document + closed recipe kind, checks cooperative
///     cancellation between steps and before reads, verifies restoration using <see cref="ElementVersionDigests" />
///     geometry row digests for every modified existing element and parameter digests for tracked targets
///     (uncertain restoration is always an incident), and emits
///     a data-only <see cref="RehearsalEpoch" /> while preserving conservative cache invalidation per MAP
///     ("Preserve conservative rollback invalidation until proven safe to narrow"; J1 arms 3–4).
/// </summary>
internal static class RehearsalRunner {
    /// <summary>
    ///     Reads document facts and builds <see cref="RehearsalFacts" /> through the single portable
    ///     <see cref="RehearsalLegalityGate.FactsForRecipe" /> function (native side has no detached worker).
    /// </summary>
    public static RehearsalFacts ObserveFacts(
        Document document,
        RehearsalRecipeKind recipeKind,
        int optionCount = 1
    ) {
        var worksharing = !document.IsWorkshared
            ? RehearsalWorksharingKind.None
            : document.IsModelInCloud
                ? RehearsalWorksharingKind.Cloud
                : RehearsalWorksharingKind.FileCentral;
        return RehearsalLegalityGate.FactsForRecipe(
            recipeKind: recipeKind,
            worksharing: worksharing,
            optionCount: optionCount,
            workerAvailable: false,
            isReadOnly: document.IsReadOnly,
            isDocumentModifiable: document.IsModifiable);
    }

    /// <summary>
    ///     Executes a typed rehearsal recipe in place (Stage B) when admitted by <see cref="RehearsalLegalityGate" />.
    ///     Never opens a transaction when refused or cancelled before start.
    /// </summary>
    public static RehearsalExecution<TResult> RunInPlace<TResult>(
        Document document,
        RehearsalRunSpec spec,
        Func<RehearsalStepContext, TResult> executeSteps,
        Func<RehearsalStepContext, TResult, RehearsalReadings<TResult>>? readAfterCommit = null
    ) {
        if (document is null) throw new ArgumentNullException(nameof(document));
        if (spec is null) throw new ArgumentNullException(nameof(spec));
        if (string.IsNullOrWhiteSpace(spec.RecipeSha256))
            throw new ArgumentException("RehearsalRunSpec.RecipeSha256 must be the canonical recipe hash.", nameof(spec));
        if (executeSteps is null) throw new ArgumentNullException(nameof(executeSteps));

        var runId = string.IsNullOrWhiteSpace(spec.RunId) ? Guid.NewGuid().ToString("D") : spec.RunId!;
        var documentKey = PeDocumentIdentity.KeyOf(document).Value;
        var basisBefore = PeDocumentIdentity.Observe(document);
        var fenceWire = basisBefore.ToWire().Fence;
        var identity = new RehearsalRunIdentity(runId, spec.RecipeSha256, spec.Alternative, documentKey, fenceWire, basisBefore.Revision);

        var facts = ObserveFacts(document, spec.RecipeKind, spec.OptionCount);
        var route = RehearsalLegalityGate.Decide(facts);
        if (route.Kind != RehearsalRouteKind.InPlace) {
            // Nothing ran and no group opened: Method is null and Restoration says not-opened (Confirmed = false).
            var refused = new RehearsalOutcome(
                Run: identity.Run,
                RecipeSha256: identity.RecipeSha256,
                Alternative: identity.Alternative,
                DocumentKey: identity.DocumentKey,
                OpeningFence: identity.OpeningFence,
                Method: null,
                State: RehearsalState.Refused,
                Route: route,
                Restoration: RehearsalRestorationEvaluator.Unopened(basisBefore.Revision),
                Systems: [],
                Region: null,
                CreatedUniqueIds: [],
                CreatedElementIds: [],
                Epoch: null,
                Reason: route.Detail);
            return new RehearsalExecution<TResult>(refused, default);
        }

        if (spec.CancellationToken.IsCancellationRequested) {
            // Cancelled before opening any transaction: Method is null and Restoration says not-opened.
            var cancelledBeforeOpen = new RehearsalOutcome(
                Run: identity.Run,
                RecipeSha256: identity.RecipeSha256,
                Alternative: identity.Alternative,
                DocumentKey: identity.DocumentKey,
                OpeningFence: identity.OpeningFence,
                Method: null,
                State: RehearsalState.Cancelled,
                Route: route,
                Restoration: RehearsalRestorationEvaluator.Unopened(basisBefore.Revision),
                Systems: [],
                Region: null,
                CreatedUniqueIds: [],
                CreatedElementIds: [],
                Epoch: null,
                Reason: "Rehearsal was cancelled before opening a transaction.");
            return new RehearsalExecution<TResult>(cancelledBeforeOpen, default);
        }

        // Attach OperationMonitor so DocumentChanged deltas during the rehearsal are captured for restoration proof.
        OperationMonitor.Attach(document.Application);

        var wasModifiedBefore = document.IsModified;
        // Pre-group element geometry row digests (ElementVersionRow via ElementVersionRowReader: identity, version, category, bounding box) for every element in the
        // document, plus parameter digests for tracked targets, so modified existing elements are genuinely measured
        // after rollback even on a dirty document where VersionGuid does not tick on a second unsaved edit.
        var beforeRows = ElementVersionRowReader.CollectAllRows(document);
        var beforeParamDigests = SnapshotParameterDigests(document, spec.TrackElementIds);

        RehearsalExecution<TResult> Body() =>
            ExecuteInStageBGroup(document, spec, identity, route, basisBefore, wasModifiedBefore, beforeRows, beforeParamDigests, executeSteps, readAfterCommit);

        return spec.Scope is not null
            ? spec.Scope.DiscardingInternal(document, Body)
            : Body();
    }

    private static RehearsalExecution<TResult> ExecuteInStageBGroup<TResult>(
        Document document,
        RehearsalRunSpec spec,
        RehearsalRunIdentity identity,
        RehearsalRoute route,
        DocumentBasis basisBefore,
        bool wasModifiedBefore,
        Dictionary<long, ElementVersionRow?> beforeRows,
        Dictionary<long, string?> beforeParamDigests,
        Func<RehearsalStepContext, TResult> executeSteps,
        Func<RehearsalStepContext, TResult, RehearsalReadings<TResult>>? readAfterCommit
    ) {
        using var monitorWindow = OperationMonitor.Watch(scope: spec.Scope, idsOf: document, within: spec.Scope);
        var mark = OperationMonitor.Mark();
        TransactionGroup? group = null;

        try {
            group = new TransactionGroup(document, DocumentSandbox.TransactionNamePrefix + $"Pe Rehearsal ({spec.Name})");
            var startStatus = group.Start();
            if (startStatus != TransactionStatus.Started) {
                spec.Scope?.MarkRollbackFailed();
                SafeDisposeGroup(group, out _);
                group = null;
                var (startState, startRestoration, startReason) = RehearsalRestorationEvaluator.Evaluate(
                    basisBefore.Revision,
                    PeDocumentIdentity.Observe(document).Revision,
                    opaque: false,
                    rollbackSucceeded: false,
                    isModifiableAfter: document.IsModifiable,
                    residue: [new RehearsalResidue(0, null, "group-start-failed", $"Rehearsal TransactionGroup.Start() returned {startStatus}.")],
                    wasCancelled: false,
                    restorationVerified: false,
                    detail: $"Rehearsal TransactionGroup could not start ({startStatus}).",
                    checksPerformed: ["group-start"]);
                var incident = new RehearsalOutcome(
                    identity.Run, identity.RecipeSha256, identity.Alternative, identity.DocumentKey, identity.OpeningFence,
                    RehearsalMethod.InPlace, startState, route, startRestoration, [], null, [], [], null, startReason);
                return new RehearsalExecution<TResult>(incident, default);
            }
        } catch (Exception ex) {
            spec.Scope?.MarkRollbackFailed();
            SafeDisposeGroup(group, out _);
            var (startState, startRestoration, startReason) = RehearsalRestorationEvaluator.Evaluate(
                basisBefore.Revision,
                PeDocumentIdentity.Observe(document).Revision,
                opaque: false,
                rollbackSucceeded: false,
                isModifiableAfter: document.IsModifiable,
                residue: [new RehearsalResidue(0, null, "group-start-failed", $"Rehearsal TransactionGroup.Start() threw {ex.GetType().Name}: {ex.Message}")],
                wasCancelled: false,
                restorationVerified: false,
                detail: $"Rehearsal TransactionGroup could not start ({ex.Message}).",
                checksPerformed: ["group-start"]);
            var incident = new RehearsalOutcome(
                identity.Run, identity.RecipeSha256, identity.Alternative, identity.DocumentKey, identity.OpeningFence,
                RehearsalMethod.InPlace, startState, route, startRestoration, [], null, [], [], null, startReason);
            return new RehearsalExecution<TResult>(incident, default);
        }

        TResult? value = default;
        IReadOnlyList<DuctSystem> systems = [];
        SpaceStagingReceipt? region = null;
        IReadOnlyList<string> createdUniqueIds = [];
        IReadOnlyList<long> createdElementIds = [];
        var wasCancelled = false;
        string? detail = null;
        Exception? executionError = null;
        var rolledBackOk = false;
        string? rollbackFailureDetail = null;

        var context = new RehearsalStepContext(document, spec.CancellationToken, monitorWindow);
        try {
            context.ThrowIfCancellationRequested();
            var stepResult = executeSteps(context);
            context.ThrowIfCancellationRequested();
            if (readAfterCommit is not null) {
                var readings = readAfterCommit(context, stepResult);
                context.ThrowIfCancellationRequested();
                value = readings.Value;
                systems = readings.Systems ?? [];
                region = readings.Region;
            } else {
                value = stepResult;
            }
        } catch (OperationCanceledException) when (spec.CancellationToken.IsCancellationRequested) {
            wasCancelled = true;
            detail = "Rehearsal was cancelled cooperatively at a checkpoint and rolled back.";
            value = default;
            systems = [];
            region = null;
        } catch (Exception ex) {
            executionError = ex;
            value = default;
            systems = [];
            region = null;
        } finally {
            // The created set, read while the trial's elements still exist, on every path: a step that
            // created elements and then threw or was cancelled still reports them, so the host spells
            // them as trial elements wherever they surface (residue, reason, report). Guarded so a
            // failed read can never stop the rollback below.
            try {
                createdUniqueIds = context.CollectCreatedUniqueIds();
                createdElementIds = context.CollectCreatedElementIds();
            } catch (Exception collectEx) {
                // The log is served to Pea verbatim (logs.tail): the redacted text, type and stack, never the raw message.
                Log.Error("Rehearsal {RunId} ({Name}) could not read its created elements: {Failure}", identity.Run, spec.Name,
                    RehearsalText.ForLog(collectEx, createdUniqueIds, createdElementIds));
            }

            // Stage B: TransactionGroup.RollBack() ALWAYS runs so rehearsal never commits to the user's document.
            // Dispose is guarded in try/catch so a faulted open group cannot throw out of Dispose and lose the incident.
            try {
                var status = group.RollBack();
                rolledBackOk = status == TransactionStatus.RolledBack;
                if (!rolledBackOk)
                    rollbackFailureDetail = $"Rehearsal TransactionGroup.RollBack() returned {status}.";
            } catch (Exception rbEx) {
                // The detail rides the outcome, which the host spells as it comes in; the log is redacted here.
                rollbackFailureDetail = $"Rehearsal TransactionGroup.RollBack() threw {rbEx.GetType().Name}: {rbEx.Message}";
                Log.Error("Rehearsal {RunId} ({Name}) rollback threw: {Failure}", identity.Run, spec.Name,
                    RehearsalText.ForLog(rbEx, createdUniqueIds, createdElementIds));
            }

            if (rolledBackOk)
                OperationMonitor.RolledBack(document, mark);
            else
                spec.Scope?.MarkRollbackFailed();

            if (!SafeDisposeGroup(group, out var disposeError, createdUniqueIds, createdElementIds)) {
                rolledBackOk = false;
                spec.Scope?.MarkRollbackFailed();
                rollbackFailureDetail = rollbackFailureDetail is null ? disposeError : $"{rollbackFailureDetail}; {disposeError}";
            }
        }

        var residue = new List<RehearsalResidue>();
        if (!rolledBackOk && rollbackFailureDetail is not null)
            residue.Add(new RehearsalResidue(0, null, "rollback-failed", rollbackFailureDetail));

        var checksPerformed = new List<string> {
            "rollback-status",
            "document-not-modifiable",
            "added-absent",
            "deleted-present",
            "modified-element-geometry"
        };
        if (beforeParamDigests.Count > 0) checksPerformed.Add("tracked-parameter-digests");
        if (!wasModifiedBefore) checksPerformed.Add("clean-document-unmodified");

        var restorationVerified = true;
        string? verifyError = null;
        long revisionAfter = basisBefore.Revision;
        bool opaque = true;
        bool isModifiableAfter = false;
        RehearsalEpoch? epoch = null;

        try {
            isModifiableAfter = document.IsModifiable;
            VerifyRestoration(document, wasModifiedBefore, beforeRows, beforeParamDigests, spec.TrackElementIds, monitorWindow, residue);
            var basisAfter = PeDocumentIdentity.Observe(document);
            revisionAfter = basisAfter.Revision;
            var interval = PeDocumentIdentity.ChangesSince(document, basisBefore);
            opaque = DocumentIntervalPolicy.CheckInterval(interval, basisBefore, basisAfter).IsOpaque;
            // MAP: "Preserve conservative rollback invalidation until proven safe to narrow" (J1 arms 3 & 4).
            // Emit the epoch as data on the outcome only; SpaceWorld, RegionDeltas, and DocShadow continue
            // treating rolled-back TransactionGroup intervals as opaque and invalidate conservatively.
            epoch = RehearsalIdentityRules.CreateEpoch(identity, revisionAfter, opaque, DateTime.UtcNow);
        } catch (Exception ex) {
            restorationVerified = false;
            verifyError = $"Post-rollback restoration check threw {ex.GetType().Name}: {ex.Message}";
            Log.Error("Rehearsal {RunId} ({Name}) restoration check failed: {Failure}", identity.Run, spec.Name,
                RehearsalText.ForLog(ex, createdUniqueIds, createdElementIds));
        }

        var evalDetail = rollbackFailureDetail ?? verifyError ?? detail;
        var (state, restoration, reason) = RehearsalRestorationEvaluator.Evaluate(
            basisBefore.Revision,
            revisionAfter,
            opaque,
            rolledBackOk,
            isModifiableAfter,
            residue,
            wasCancelled,
            restorationVerified,
            evalDetail,
            checksPerformed);

        if (executionError is not null)
            Log.Error("Rehearsal {RunId} ({Name}) step failed: {Failure}", identity.Run, spec.Name,
                RehearsalText.ForLog(executionError, createdUniqueIds, createdElementIds));

        // Uncertain restoration is ALWAYS an incident (never hidden behind an exception or a partial reading).
        if (state == RehearsalState.Incident) {
            // The step's failure is the incident's cause, kept on the outcome. It rides with the created set,
            // so the host spells any created element it names as it comes in (never redacted here: the
            // host's trial spelling says which element, a redaction could not).
            var cause = executionError is null
                ? reason
                : $"{reason} The step had failed first: {executionError.GetType().Name}: {executionError.Message}";
            var incidentOutcome = new RehearsalOutcome(
                identity.Run, identity.RecipeSha256, identity.Alternative, identity.DocumentKey, identity.OpeningFence,
                RehearsalMethod.InPlace, RehearsalState.Incident, route, restoration, [], null, createdUniqueIds, createdElementIds, epoch, cause);
            return new RehearsalExecution<TResult>(incidentOutcome, default);
        }

        if (executionError is not null) {
            // A failed step's message may name an element the trial created; after rollback that id names
            // nothing, and Revit may reuse it. No outcome carries this path's created set to the host, so the
            // message is redacted here, as the same exception type: the wire's verdict and code never depend
            // on what the text said (RehearsalText.Redacted).
            var redacted = RehearsalText.Redacted(executionError, createdUniqueIds, createdElementIds);
            if (ReferenceEquals(redacted, executionError))
                ExceptionDispatchInfo.Capture(executionError).Throw();
            throw redacted;
        }

        var outcome = new RehearsalOutcome(
            Run: identity.Run,
            RecipeSha256: identity.RecipeSha256,
            Alternative: identity.Alternative,
            DocumentKey: identity.DocumentKey,
            OpeningFence: identity.OpeningFence,
            Method: RehearsalMethod.InPlace,
            State: state,
            Route: route,
            Restoration: restoration,
            Systems: state == RehearsalState.Confirmed ? systems : [],
            Region: state == RehearsalState.Confirmed ? region : null,
            CreatedUniqueIds: createdUniqueIds,
            CreatedElementIds: createdElementIds,
            Epoch: epoch,
            Reason: reason);

        return new RehearsalExecution<TResult>(outcome, state == RehearsalState.Confirmed ? value : default);
    }

    private static void VerifyRestoration(
        Document document,
        bool wasModifiedBefore,
        Dictionary<long, ElementVersionRow?> beforeRows,
        Dictionary<long, string?> beforeParamDigests,
        IReadOnlyCollection<long>? trackedIds,
        OperationMonitor.Window monitorWindow,
        List<RehearsalResidue> residue
    ) {
        var added = new HashSet<long>();
        var modified = new HashSet<long>();
        var deleted = new HashSet<long>();
        foreach (var change in monitorWindow.Changes) {
            if (change.Ids is null) continue;
            foreach (var id in change.Ids.Added) _ = added.Add(id);
            foreach (var id in change.Ids.Modified) _ = modified.Add(id);
            foreach (var id in change.Ids.Deleted) _ = deleted.Add(id);
        }

        foreach (var id in added.OrderBy(x => x)) {
            if (document.GetElement(id.ToElementId()) is { } leftover)
                residue.Add(new RehearsalResidue(id, leftover.UniqueId, "still-present",
                    $"Element {leftover.UniqueId} created during rehearsal still exists after rollback."));
        }

        foreach (var id in deleted.Except(added).OrderBy(x => x)) {
            if (document.GetElement(id.ToElementId()) is null)
                residue.Add(new RehearsalResidue(id, null, "still-missing",
                    $"Element {id} deleted during rehearsal is still missing after rollback."));
        }

        // Check geometry row digests via ElementVersionDigests (parameter digests only for tracked targets) for every modified existing element + every tracked element.
        var existingToVerify = new HashSet<long>(modified.Except(added));
        if (trackedIds is not null) {
            foreach (var id in trackedIds) {
                if (beforeRows.ContainsKey(id))
                    _ = existingToVerify.Add(id);
            }
        }

        var afterRows = new Dictionary<long, ElementVersionRow?>(existingToVerify.Count);
        foreach (var id in existingToVerify)
            afterRows[id] = ElementVersionRowReader.TryReadRow(document, id);

        var afterParamDigests = SnapshotParameterDigests(document, beforeParamDigests.Keys);
        var digestResidue = RehearsalRestorationEvaluator.CompareModifiedDigests(
            existingToVerify, beforeRows, afterRows, beforeParamDigests, afterParamDigests);
        residue.AddRange(digestResidue);

        if (!wasModifiedBefore && document.IsModified)
            residue.Add(new RehearsalResidue(0, null, "document-dirty-after-rollback",
                "Document started clean (IsModified=false) but remained modified after rehearsal rollback."));
    }

    private static Dictionary<long, string?> SnapshotParameterDigests(
        Document document,
        IEnumerable<long>? ids
    ) {
        var map = new Dictionary<long, string?>();
        if (ids is null) return map;
        foreach (var id in ids) {
            if (map.ContainsKey(id)) continue;
            if (document.GetElement(id.ToElementId()) is not null)
                map[id] = ElementVersionRowReader.TryReadParameterDigest(document, id);
        }
        return map;
    }

    private static bool SafeDisposeGroup(TransactionGroup? group, out string? error,
        IReadOnlyCollection<string>? createdUniqueIds = null, IReadOnlyCollection<long>? createdElementIds = null) {
        error = null;
        if (group is null) return true;
        try {
            group.Dispose();
            return true;
        } catch (Exception ex) {
            error = $"Rehearsal TransactionGroup.Dispose() threw {ex.GetType().Name}: {ex.Message}";
            Log.Error("Rehearsal TransactionGroup.Dispose() threw: {Failure}",
                RehearsalText.ForLog(ex, createdUniqueIds ?? [], createdElementIds ?? []));
            return false;
        }
    }
}
