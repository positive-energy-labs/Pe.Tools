using System.Runtime.ExceptionServices;
using Autodesk.Revit.DB;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Operations;
using Pe.Revit.Tasks;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Ducts;
using Pe.Shared.RevitData.Rehearsal;
using Pe.Shared.RevitData.Space;
using Serilog;

namespace Pe.Revit.Rehearsal;

/// <summary>Specification for one rehearsal run executed through <see cref="RehearsalRunner" />.</summary>
public sealed record RehearsalRunSpec(
    string Name,
    bool MutatesExistingElements = true,
    string? RunId = null,
    string? RecipeSha256 = null,
    RehearsalAlternativeRef? Alternative = null,
    int OptionCount = 1,
    bool RunsArbitraryScript = false,
    bool WorkerAvailable = false,
    IReadOnlyCollection<long>? TrackElementIds = null,
    OperationScope? Scope = null,
    CancellationToken CancellationToken = default
);

/// <summary>Structured reads collected inside a Stage B rehearsal group after inner commit(s) and before rollback.</summary>
public sealed record RehearsalReadings<TResult>(
    TResult Value,
    IReadOnlyList<DuctSystem>? Systems = null,
    SpaceStagingReceipt? Region = null
);

/// <summary>Result of one rehearsal run: the durable <see cref="Outcome" /> plus the caller's typed <see cref="Value" /> when confirmed.</summary>
public sealed record RehearsalExecution<TResult>(
    RehearsalOutcome Outcome,
    TResult? Value
);

/// <summary>
///     Context passed to recipe steps and post-commit readers inside the open Stage B <see cref="TransactionGroup" />.
///     Provides cooperative cancellation checkpoints and inner-commit transaction helpers; Stage A (SubTransaction +
///     Regenerate as a rehearsal) has no API here.
/// </summary>
public sealed class RehearsalStepContext {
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

    /// <summary>Commits one inner sandbox-prefixed transaction inside the rehearsal's Stage B TransactionGroup.</summary>
    public T CommitStep<T>(string stepName, Func<T> work) {
        this.ThrowIfCancellationRequested();
        using var sandbox = DocumentSandbox.BeginCommit(this.Document, DocumentSandbox.TransactionNamePrefix + stepName);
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
///     The ONE native rehearsal owner in the Revit libraries (J9 / ADR 0075).
///     Runs J1 Stage B only (TransactionGroup + inner Commit + RollBack) after the pure portable
///     <see cref="RehearsalLegalityGate" /> admits the run, checks cooperative cancellation between steps and before
///     reads, verifies restoration after rollback (uncertain restoration is always an incident), and records each
///     rolled-back <see cref="RehearsalEpoch" /> while preserving conservative cache invalidation.
/// </summary>
public static class RehearsalRunner {
    /// <summary>Reads document worksharing, read-only, and modifiability facts before opening any transaction.</summary>
    public static RehearsalFacts ObserveFacts(
        Document document,
        bool mutatesExistingElements,
        int optionCount = 1,
        bool runsArbitraryScript = false,
        bool workerAvailable = false
    ) {
        var worksharing = !document.IsWorkshared
            ? RehearsalWorksharingKind.None
            : document.IsModelInCloud
                ? RehearsalWorksharingKind.Cloud
                : RehearsalWorksharingKind.FileCentral;
        return new RehearsalFacts(
            Worksharing: worksharing,
            MutatesExistingElements: mutatesExistingElements,
            OptionCount: optionCount,
            RunsArbitraryScript: runsArbitraryScript,
            WorkerAvailable: workerAvailable,
            IsReadOnly: document.IsReadOnly,
            IsDocumentModifiable: document.IsModifiable);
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
        if (executeSteps is null) throw new ArgumentNullException(nameof(executeSteps));

        var runId = string.IsNullOrWhiteSpace(spec.RunId) ? Guid.NewGuid().ToString("D") : spec.RunId!;
        var recipeSha = string.IsNullOrWhiteSpace(spec.RecipeSha256)
            ? RehearsalIdentityRules.ComputeSha256(spec.Name)
            : spec.RecipeSha256!;

        var documentKey = PeDocumentIdentity.KeyOf(document).Value;
        var basisBefore = PeDocumentIdentity.Observe(document);
        var fenceWire = basisBefore.ToWire().Fence;
        var identity = new RehearsalRunIdentity(runId, recipeSha, spec.Alternative, documentKey, fenceWire, basisBefore.Revision);

        var facts = ObserveFacts(
            document,
            spec.MutatesExistingElements,
            spec.OptionCount,
            spec.RunsArbitraryScript,
            spec.WorkerAvailable);
        var route = RehearsalLegalityGate.Decide(facts);
        if (route.Kind != RehearsalRouteKind.InPlace) {
            var refused = new RehearsalOutcome(
                Run: identity.Run,
                RecipeSha256: identity.RecipeSha256,
                Alternative: identity.Alternative,
                DocumentKey: identity.DocumentKey,
                OpeningFence: identity.OpeningFence,
                Method: route.Method,
                State: RehearsalState.Refused,
                Route: route,
                Restoration: RehearsalRestorationEvaluator.Unopened(basisBefore.Revision),
                Systems: [],
                Region: null,
                CreatedUniqueIds: [],
                Epoch: null,
                Reason: route.Detail);
            return new RehearsalExecution<TResult>(refused, default);
        }

        if (spec.CancellationToken.IsCancellationRequested) {
            var cancelledBeforeOpen = new RehearsalOutcome(
                Run: identity.Run,
                RecipeSha256: identity.RecipeSha256,
                Alternative: identity.Alternative,
                DocumentKey: identity.DocumentKey,
                OpeningFence: identity.OpeningFence,
                Method: RehearsalMethod.InPlace,
                State: RehearsalState.Cancelled,
                Route: route,
                Restoration: RehearsalRestorationEvaluator.Unopened(basisBefore.Revision),
                Systems: [],
                Region: null,
                CreatedUniqueIds: [],
                Epoch: null,
                Reason: "Rehearsal was cancelled before opening a transaction.");
            return new RehearsalExecution<TResult>(cancelledBeforeOpen, default);
        }

        // Attach OperationMonitor so DocumentChanged deltas during the rehearsal are captured for restoration proof.
        OperationMonitor.Attach(document.Application);

        var wasModifiedBefore = document.IsModified;
        var beforeVersions = SnapshotElementVersions(document, spec.TrackElementIds);
        var ownedBefore = facts.Worksharing == RehearsalWorksharingKind.FileCentral
            ? SnapshotOwnership(document)
            : null;

        RehearsalExecution<TResult> Body() =>
            ExecuteInStageBGroup(document, spec, identity, route, basisBefore, wasModifiedBefore, beforeVersions, ownedBefore, executeSteps, readAfterCommit);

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
        Dictionary<long, (bool Exists, Guid? VersionGuid)> beforeVersions,
        OwnershipSnapshot? ownedBefore,
        Func<RehearsalStepContext, TResult> executeSteps,
        Func<RehearsalStepContext, TResult, RehearsalReadings<TResult>>? readAfterCommit
    ) {
        using var monitorWindow = OperationMonitor.Watch(scope: spec.Scope, idsOf: document, within: spec.Scope);
        var mark = OperationMonitor.Mark();
        using var group = new TransactionGroup(document, DocumentSandbox.TransactionNamePrefix + $"Pe Rehearsal ({spec.Name})");

        var startStatus = group.Start();
        if (startStatus != TransactionStatus.Started) {
            spec.Scope?.MarkRollbackFailed();
            var (startState, startRestoration, startReason) = RehearsalRestorationEvaluator.Evaluate(
                basisBefore.Revision,
                PeDocumentIdentity.Observe(document).Revision,
                opaque: false,
                rollbackSucceeded: false,
                isModifiableAfter: document.IsModifiable,
                residue: [new RehearsalResidue(0, null, "group-start-failed", $"Rehearsal TransactionGroup.Start() returned {startStatus}.")],
                wasCancelled: false,
                restorationVerified: false,
                detail: $"Rehearsal TransactionGroup could not start ({startStatus}).");
            var incident = new RehearsalOutcome(
                identity.Run, identity.RecipeSha256, identity.Alternative, identity.DocumentKey, identity.OpeningFence,
                RehearsalMethod.InPlace, startState, route, startRestoration, [], null, [], null, startReason);
            return new RehearsalExecution<TResult>(incident, default);
        }

        TResult? value = default;
        IReadOnlyList<DuctSystem> systems = [];
        SpaceStagingReceipt? region = null;
        IReadOnlyList<string> createdUniqueIds = [];
        var wasCancelled = false;
        string? detail = null;
        Exception? executionError = null;
        var rolledBackOk = false;
        string? rollbackFailureDetail = null;

        try {
            var context = new RehearsalStepContext(document, spec.CancellationToken, monitorWindow);
            context.ThrowIfCancellationRequested();
            var stepResult = executeSteps(context);
            context.ThrowIfCancellationRequested();
            createdUniqueIds = context.CollectCreatedUniqueIds();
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
            // Discard any partial reading state on cancellation.
            value = default;
            systems = [];
            region = null;
        } catch (Exception ex) {
            executionError = ex;
            value = default;
            systems = [];
            region = null;
        } finally {
            // Stage B: TransactionGroup.RollBack() ALWAYS runs so rehearsal never commits to the user's document.
            try {
                var status = group.RollBack();
                rolledBackOk = status == TransactionStatus.RolledBack;
                if (!rolledBackOk)
                    rollbackFailureDetail = $"Rehearsal TransactionGroup.RollBack() returned {status}.";
            } catch (Exception rbEx) {
                rollbackFailureDetail = $"Rehearsal TransactionGroup.RollBack() threw {rbEx.GetType().Name}: {rbEx.Message}";
                Log.Error(rbEx, "Rehearsal {RunId} ({Name}) rollback threw", identity.Run, spec.Name);
            }

            if (rolledBackOk)
                OperationMonitor.RolledBack(document, mark);
            else
                spec.Scope?.MarkRollbackFailed();
        }

        var residue = new List<RehearsalResidue>();
        if (!rolledBackOk && rollbackFailureDetail is not null)
            residue.Add(new RehearsalResidue(0, null, "rollback-failed", rollbackFailureDetail));

        var restorationVerified = true;
        string? verifyError = null;
        long revisionAfter = basisBefore.Revision;
        bool opaque = true;
        bool isModifiableAfter = false;
        RehearsalEpoch? epoch = null;

        try {
            isModifiableAfter = document.IsModifiable;
            VerifyRestoration(document, wasModifiedBefore, beforeVersions, ownedBefore, monitorWindow, residue);
            var basisAfter = PeDocumentIdentity.Observe(document);
            revisionAfter = basisAfter.Revision;
            var interval = PeDocumentIdentity.ChangesSince(document, basisBefore);
            opaque = DocumentIntervalPolicy.CheckInterval(interval, basisBefore, basisAfter).IsOpaque;
            // Record the rehearsal epoch while keeping conservative cache invalidation (MAP / J1 arms 3 & 4).
            epoch = RehearsalIdentityRules.CreateEpoch(identity, revisionAfter, opaque, DateTime.UtcNow);
            RehearsalEpochLog.Record(epoch);
        } catch (Exception ex) {
            restorationVerified = false;
            verifyError = $"Post-rollback restoration check threw {ex.GetType().Name}: {ex.Message}";
            Log.Error(ex, "Rehearsal {RunId} ({Name}) restoration check failed", identity.Run, spec.Name);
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
            evalDetail);

        // Uncertain restoration is ALWAYS an incident (never hidden behind an exception or a partial reading).
        if (state == RehearsalState.Incident) {
            var incidentOutcome = new RehearsalOutcome(
                identity.Run, identity.RecipeSha256, identity.Alternative, identity.DocumentKey, identity.OpeningFence,
                RehearsalMethod.InPlace, RehearsalState.Incident, route, restoration, [], null, createdUniqueIds, epoch, reason);
            return new RehearsalExecution<TResult>(incidentOutcome, default);
        }

        if (executionError is not null)
            ExceptionDispatchInfo.Capture(executionError).Throw();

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
            Epoch: epoch,
            Reason: reason);

        return new RehearsalExecution<TResult>(outcome, state == RehearsalState.Confirmed ? value : default);
    }

    private static void VerifyRestoration(
        Document document,
        bool wasModifiedBefore,
        Dictionary<long, (bool Exists, Guid? VersionGuid)> beforeVersions,
        OwnershipSnapshot? ownedBefore,
        OperationMonitor.Window monitorWindow,
        List<RehearsalResidue> residue
    ) {
        var added = new HashSet<long>();
        var deleted = new HashSet<long>();
        foreach (var change in monitorWindow.Changes) {
            if (change.Ids is null) continue;
            foreach (var id in change.Ids.Added) _ = added.Add(id);
            foreach (var id in change.Ids.Deleted) _ = deleted.Add(id);
        }

        foreach (var id in added.OrderBy(x => x)) {
            if (document.GetElement(id.ToElementId()) is { } leftover)
                residue.Add(new RehearsalResidue(id, leftover.UniqueId, "still-present",
                    $"Element {id} created during rehearsal still exists after rollback."));
        }

        foreach (var id in deleted.Except(added).OrderBy(x => x)) {
            if (document.GetElement(id.ToElementId()) is null)
                residue.Add(new RehearsalResidue(id, null, "still-missing",
                    $"Element {id} deleted during rehearsal is still missing after rollback."));
        }

        foreach (var kv in beforeVersions.OrderBy(p => p.Key)) {
            var current = document.GetElement(kv.Key.ToElementId());
            if (kv.Value.Exists && current is null) {
                residue.Add(new RehearsalResidue(kv.Key, null, "still-missing",
                    $"Tracked element {kv.Key} disappeared after rehearsal rollback."));
            } else if (!kv.Value.Exists && current is not null) {
                residue.Add(new RehearsalResidue(kv.Key, current.UniqueId, "still-present",
                    $"Tracked element {kv.Key} did not exist before rehearsal but exists after rollback."));
            } else if (kv.Value.Exists && current is not null && kv.Value.VersionGuid != current.VersionGuid) {
                residue.Add(new RehearsalResidue(kv.Key, current.UniqueId, "modified-after-rollback",
                    $"Tracked element {kv.Key} VersionGuid changed across rehearsal rollback ({kv.Value.VersionGuid} -> {current.VersionGuid})."));
            }
        }

        if (!wasModifiedBefore && document.IsModified)
            residue.Add(new RehearsalResidue(0, null, "document-dirty-after-rollback",
                "Document started clean (IsModified=false) but remained modified after rehearsal rollback."));

        if (ownedBefore is not null) {
            var ownedAfter = SnapshotOwnership(document);
            foreach (var borrowedId in ownedAfter.Elements.Except(ownedBefore.Elements).OrderBy(x => x)) {
                var el = document.GetElement(borrowedId.ToElementId());
                residue.Add(new RehearsalResidue(borrowedId, el?.UniqueId, "borrowed-after-rollback",
                    $"Element {borrowedId} became owned by the current user on a workshared document after rehearsal rollback."));
            }
            foreach (var wsId in ownedAfter.Worksets.Except(ownedBefore.Worksets).OrderBy(x => x)) {
                residue.Add(new RehearsalResidue(wsId, null, "workset-borrowed-after-rollback",
                    $"Workset {wsId} became editable/owned by the current user after rehearsal rollback."));
            }
        }
    }

    private static Dictionary<long, (bool Exists, Guid? VersionGuid)> SnapshotElementVersions(
        Document document,
        IReadOnlyCollection<long>? ids
    ) {
        var map = new Dictionary<long, (bool Exists, Guid? VersionGuid)>();
        if (ids is null) return map;
        foreach (var id in ids) {
            if (map.ContainsKey(id)) continue;
            var el = document.GetElement(id.ToElementId());
            map[id] = el is null ? (false, null) : (true, el.VersionGuid);
        }
        return map;
    }

    private static OwnershipSnapshot SnapshotOwnership(Document document) {
        var census = Ownership.Take(document);
        var ownedElements = new HashSet<long>(census.Owned.Select(id => id.Value()));
        var user = document.Application.Username;
        var ownedWorksets = new HashSet<int>(census.Worksets
            .Where(ws => ws.IsEditable || string.Equals(ws.Owner, user, StringComparison.OrdinalIgnoreCase))
            .Select(ws => ws.Id.IntegerValue));
        return new OwnershipSnapshot(ownedElements, ownedWorksets);
    }

    private sealed record OwnershipSnapshot(HashSet<long> Elements, HashSet<int> Worksets);
}
