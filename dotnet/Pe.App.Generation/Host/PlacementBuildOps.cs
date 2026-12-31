using Autodesk.Revit.DB;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Failures;
using Pe.Revit.Operations;
using Pe.Revit.Placement;
using PeSdk.Public.Db;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.RevitData.Placement;

namespace Pe.App.Host;

internal static class PlacementBuildOps {
    internal static PlacementInspection Inspect(PlacementBuildRequest request, ProjectDocument document) =>
        new DuctPlacer(document.Value, request.Level).InspectDraft();

    internal static PlacementInspection Discard(PlacementBuildRequest request, ProjectDocument document, ModelWrite scope) {
        var doc = document.Value;
        var placer = new DuctPlacer(doc, request.Level);
        var proof = placer.InspectDraft();
        if (proof.DocumentKey != request.ExpectedDocumentKey || proof.Generation != request.ExpectedGeneration || proof.Digest != request.ExpectedDraftDigest)
            throw BridgeOperationExceptions.Conflict("The draft changed. Inspect it again before discarding.");
        using var tx = DocumentTx.Begin(doc, "Discard placement draft", DocumentTx.RejectErrors);
        _ = placer.Cleanup();
        _ = tx.CommitOrThrow();
        if (proof.Members.Any(m => doc.GetElement(m.UniqueId) != null) || DuctPlacer.CurrentDraft(doc) != null)
            throw new InvalidOperationException("The draft survived cleanup.");
        return proof;
    }

    internal static PlacementBuildOutcome Build(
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

        var docKey = doc.DocumentKeyId();
        if (DuctPlacer.PreflightBuild(doc, request, out var plan) is { } preflightRefusal)
            return preflightRefusal;

        EngineEdge.RequireReachableCentral(doc);

        var measureAfterRollback = DuctPlacer.CapturePostRollbackCheck(doc, plan!);
        PlacementTargetRecheck NotPerformed(string reason) => new(
            Passed: false, DocumentKey: docKey, DocumentMatched: true, LevelResolved: false, SystemResolved: false,
            CheckedTerminals: [], Reason: "Live target recheck not performed: " + reason);
        DocumentTxScope started;
        try {
            started = DocumentTx.Begin(doc, $"Pe Placement {request.Action}", DocumentTx.RejectErrors);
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

        if (outcome.PlacedElementIds.Count != outcome.PlacedUniqueIds.Count ||
            outcome.PlacedUniqueIds.Where((uid, i) => doc.GetElement(uid)?.Id.Value() != outcome.PlacedElementIds[i]).Any())
            throw new InvalidOperationException("Placement readback does not match the committed members.");
        return outcome;
    }
}
