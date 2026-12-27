using Autodesk.Revit.DB;
using Pe.Revit.Failures;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Operations;
using Pe.Revit.Placement;
using Pe.Revit.Tasks;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.RevitData.Placement;

namespace Pe.App.Host;

internal static class PlacementBuildOps {
    [Op("placement.build", OpSubject.Document, OpTouches.Geometry, Internal = true,
        Does = "Execute placement Solve, Manual/Automatic Convert, or Keep on the live project document with pre-mutation live target recheck, Settled Decision #1 rollback/keep invariants, FE #3 lookalike preservation, and FE #4 terminal loop-back refusal inside one non-modal RejectErrors transaction. Called through the host build orchestrator via ActionJournal.",
        Title = "Build Placement",
        Finds = ["placement", "build", "convert", "keep", "duct", "draft", "rollback"],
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
        if (DuctPlacer.PreflightBuild(doc, request, out var plan) is { } preflightRefusal)
            return preflightRefusal;

        EngineEdge.RequireReachableCentral(doc);

        var measureAfterRollback = DuctPlacer.CapturePostRollbackCheck(doc, plan!);
        PlacementTargetRecheck NotPerformed(string reason) => new(
            Passed: false, DocumentKey: docKey, DocumentMatched: true, LevelResolved: false, SystemResolved: false,
            CheckedTerminals: [], Reason: "Live target recheck not performed: " + reason);
        DocumentTx started;
        try {
            started = DocumentSandbox.BeginCommit(doc, $"Pe Placement {request.Action}", DocumentTx.RejectErrors);
        } catch (Exception ex) when (ex is InvalidOperationException or Autodesk.Revit.Exceptions.ApplicationException) {
            var (draftRetained, residueCount, liveGeneration) = measureAfterRollback();
            var reason = $"Revit could not start the placement build transaction: {ex.Message}";
            return PlacementBuildRules.RefusedOutcome(
                request.Action, request.Mode, docKey, generation: liveGeneration, checkedGeneration: null,
                NotPerformed("the transaction could not start."),
                PlacementFailureKind.TransactionFailed, reason, blocker: null, draftRetained, residueCount, report: "REFUSED: " + reason);
        }

        using var transaction = started;
        PlacementBuildOutcome outcome;
        try {
            cancellationToken.ThrowIfCancellationRequested();
            var placer = new DuctPlacer(doc, request.Level);
            outcome = placer.ExecuteBuild(plan!);
        } catch (Exception ex) when (ex is not OperationCanceledException) {
            transaction.Dispose();
            var (draftRetained, residueCount, liveGeneration) = measureAfterRollback();
            return PlacementBuildRules.RefusedOutcome(
                request.Action, request.Mode, docKey, generation: liveGeneration, checkedGeneration: null,
                NotPerformed("the build threw before an outcome was read."),
                PlacementBuildRules.ClassifyFailure(ex.Message),
                ex.Message, blocker: null, draftRetained, residueCount, ex.Message);
        }

        if (outcome.State == PlacementBuildState.Refused) {
            transaction.Dispose();
            var (draftRetained, residueCount, liveGeneration) = measureAfterRollback();
            return outcome with { Generation = liveGeneration, DraftRetained = draftRetained, ResidueCount = residueCount };
        }

        try {
            _ = transaction.CommitOrThrow();
        } catch (InvalidOperationException ex) {
            var (draftRetained, residueCount, liveGeneration) = measureAfterRollback();
            var reason = $"Placement build transaction did not commit: {ex.Message}";
            return PlacementBuildRules.RefusedOutcome(
                request.Action, request.Mode, docKey, generation: liveGeneration, outcome.CheckedGeneration, outcome.TargetRecheck,
                PlacementFailureKind.TransactionFailed, reason, blocker: null, draftRetained, residueCount,
                report: string.IsNullOrEmpty(outcome.Report) ? reason : outcome.Report + Environment.NewLine + reason);
        }

        return outcome;
    }
}
