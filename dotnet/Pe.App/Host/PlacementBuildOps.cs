using Autodesk.Revit.DB;
using Pe.Revit.Failures;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Operations;
using Pe.Revit.Placement;
using Pe.Revit.Tasks;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.RevitData.Placement;

namespace Pe.App.Host;

/// <summary>
///     Native bridge op for Placement builds (<c>placement.build</c>).
///     Thin adapter into the single Placement owner (<see cref="DuctPlacer.ExecuteBuild" /> + <see cref="PlacementBuildExecutor" />):
///     decodes the intent once, validates read-only/central posture and pre-mutation live target recheck before opening one Revit Transaction
///     configured with <see cref="PeToolsFailureHandling.RejectErrors" />, clear-after-rollback, and non-modal handling.
///     Any refusal rolls back the outer Transaction so zero residue and zero stray undo entries escape.
/// </summary>
internal static class PlacementBuildOps {
    [Op("placement.build", OpSubject.Document, OpTouches.Geometry, Internal = true,
        Does = "Execute placement Solve, Manual/Automatic Convert, or Keep on the live project document with pre-mutation live target recheck, Settled Decision #1 rollback/keep invariants, FE #3 lookalike preservation, and FE #4 terminal loop-back refusal inside one non-modal RejectErrors transaction. Called through the host build orchestrator via ActionJournal.",
        Title = "Build Placement",
        Finds = ["placement", "build", "convert", "keep", "duct", "draft", "rollback"],
        Actor = OpActor.Any,
        Cost = OpCost.Mutation,
        Thread = OpThread.Revit,
        Example = """{ "action": "convert", "mode": "manual", "level": "Level 1" }""")]
    private static PlacementBuildOutcome Build(
        PlacementBuildRequest request,
        ProjectDocument document,
        ModelWrite scope,
        CancellationToken cancellationToken
    ) => Execute(document.Value, request, cancellationToken);

    internal static PlacementBuildOutcome Execute(
        Document doc,
        PlacementBuildRequest request,
        CancellationToken cancellationToken = default
    ) {
        cancellationToken.ThrowIfCancellationRequested();
        if (request is null)
            throw BridgeOperationExceptions.BadRequest("placement.build requires a request body.");
        if (string.IsNullOrWhiteSpace(request.Level))
            throw BridgeOperationExceptions.BadRequest("placement.build requires level.");

        var docKey = PeDocumentIdentity.KeyOf(doc).Value;
        // The intent is decoded once here; read-only + live target recheck run before opening any Revit transaction
        // (zero mutation, zero undo entry). The plan is what the snapshot and the write read.
        if (DuctPlacer.PreflightBuild(doc, request, out var plan) is { } preflightRefusal)
            return preflightRefusal;

        EngineEdge.RequireReachableCentral(doc);

        var measureAfterRollback = DuctPlacer.CapturePostRollbackCheck(doc, plan!);
        // On the paths below no live recheck ran: the outcome says so instead of claiming level and system resolved.
        PlacementTargetRecheck NotPerformed(string reason) => new(
            Passed: false, DocumentKey: docKey, DocumentMatched: true, LevelResolved: false, SystemResolved: false,
            CheckedTerminals: [], Reason: "Live target recheck not performed: " + reason);
        var diagnostics = new List<(bool IsError, string Message)>();

        using var transaction = new Transaction(doc, $"Pe Placement {request.Action}");
        var options = transaction.GetFailureHandlingOptions();
        _ = options.SetFailuresPreprocessor(new DelegatingFailuresPreprocessor(a => PeToolsFailureHandling.RejectErrors(a, diagnostics)));
        _ = options.SetClearAfterRollback(true);
        _ = options.SetForcedModalHandling(false);
        transaction.SetFailureHandlingOptions(options);

        if (transaction.Start() != TransactionStatus.Started) {
            var (draftRetained, residueCount, liveGeneration) = measureAfterRollback();
            return PlacementBuildRules.RefusedOutcome(
                request.Action, request.Mode, docKey, generation: liveGeneration, checkedGeneration: null,
                NotPerformed("the transaction could not start."),
                PlacementFailureKind.TransactionFailed,
                "Revit could not start the placement build transaction.",
                blocker: null, draftRetained, residueCount,
                report: "REFUSED: Revit could not start the placement build transaction.");
        }

        PlacementBuildOutcome outcome;
        try {
            cancellationToken.ThrowIfCancellationRequested();
            var placer = new DuctPlacer(doc, request.Level);
            outcome = placer.ExecuteBuild(plan!);
        } catch (OperationCanceledException) {
            if (transaction.GetStatus() == TransactionStatus.Started)
                _ = transaction.RollBack();
            throw;
        } catch (Exception ex) {
            if (transaction.GetStatus() == TransactionStatus.Started)
                _ = transaction.RollBack();
            var (draftRetained, residueCount, liveGeneration) = measureAfterRollback();
            return PlacementBuildRules.RefusedOutcome(
                request.Action, request.Mode, docKey, generation: liveGeneration, checkedGeneration: null,
                NotPerformed("the build threw before an outcome was read."),
                PlacementBuildRules.ClassifyFailure(ex.Message),
                ex.Message, blocker: null, draftRetained, residueCount, ex.Message);
        }

        if (outcome.State == PlacementBuildState.Refused) {
            // Roll back the outer transaction so zero residue and zero stray undo entry escape,
            // and re-read live generation + draft retention AFTER rollback so no rolled-back generation escapes.
            if (transaction.GetStatus() == TransactionStatus.Started)
                _ = transaction.RollBack();
            var (draftRetained, residueCount, liveGeneration) = measureAfterRollback();
            return outcome with { Generation = liveGeneration, DraftRetained = draftRetained, ResidueCount = residueCount };
        }

        var commitStatus = transaction.Commit();
        if (commitStatus != TransactionStatus.Committed) {
            var (draftRetained, residueCount, liveGeneration) = measureAfterRollback();
            var errors = diagnostics.Where(d => d.IsError).Select(d => d.Message).ToArray();
            var reason = errors.Length > 0
                ? $"Placement build transaction did not commit: {string.Join("; ", errors)}"
                : $"Placement build transaction ended with status {commitStatus}.";
            return PlacementBuildRules.RefusedOutcome(
                request.Action, request.Mode, docKey, generation: liveGeneration, outcome.CheckedGeneration, outcome.TargetRecheck,
                PlacementFailureKind.TransactionFailed, reason, blocker: null, draftRetained, residueCount,
                report: string.IsNullOrEmpty(outcome.Report) ? reason : outcome.Report + Environment.NewLine + reason);
        }

        return outcome;
    }
}
