using Pe.Revit.Global.Lib.Mep;
using Pe.Revit.Operations;
using Pe.Revit.Placement;
using Pe.Revit.Rehearsal;
using Pe.Revit.Space;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.RevitData.Placement;
using Pe.Shared.RevitData.Rehearsal;
using Pe.Shared.RevitData.Space;

namespace Pe.App.Host;

internal static class RehearsalBridgeOps {
    [Op("rehearsal.native-run", OpSubject.Document, OpTouches.Geometry, Internal = true,
        Does = "Rehearse one alternative revision (duct-heal, duct-assign-fan or placement-commit) in a writable non-workshared document. Read systems and optional Space evidence before rollback. Select a saved alternative by id and revision. Created IDs describe only this run. Read a confirmed capture through space.query with alternative.rehearsal set to the run id.",
        Title = "Run Rehearsal",
        Finds = ["rehearsal", "preview", "trial", "rollback", "alternative", "ducts", "placement"],
        Actor = OpActor.Any,
        Cost = OpCost.Expensive,
        Thread = OpThread.Revit,
        Example = """{ "kind": "duct-heal", "alternative": { "id": "de85c76b-fe5a-45ba-a8d2-51f974c4a845", "revision": 0 }, "ductHeal": { "groups": [] } }""")]
    private static RehearsalOutcome Run(
        RehearsalRunRequest request,
        ProjectDocument document,
        TransactRead scope,
        CancellationToken cancellationToken
    ) => Execute(document.Value, request, scope, cancellationToken);

    internal static RehearsalOutcome Execute(
        Document doc,
        RehearsalRunRequest request,
        TransactRead? scope = null,
        CancellationToken cancellationToken = default
    ) {
        if (request is null)
            throw BridgeOperationExceptions.BadRequest("rehearsal.native-run requires a request body.");

        // Always compute canonical recipeSha256 natively; refuse any caller-supplied hash that disagrees.
        var (recipeSha, mismatch) = RehearsalIdentityRules.Verify(request);
        if (mismatch != null) {
            throw BridgeOperationExceptions.BadRequest(
                mismatch,
                [BridgeOperationExceptions.Issue(
                    "$.recipeSha256",
                    RehearsalIdentityRules.RecipeShaMismatchCode,
                    mismatch,
                    "Omit recipeSha256 or pass the canonical SHA-256 of the recipe payload.")]);
        }

        var spec = new RehearsalRunSpec($"Pe Rehearsal ({request.Kind})", recipeSha,
            request.Run, request.Alternative, request.OptionCount, scope, cancellationToken, request.SystemIds,
            request.RegionCapture is { } region ? ctx => CaptureRegionInsideGroup(ctx, region) : null);

        switch (request.Kind) {
            case RehearsalRecipeKind.DuctHeal: {
                if (request.DuctHeal is null)
                    throw BridgeOperationExceptions.BadRequest("duct-heal rehearsal requires the ductHeal payload.");
                var exec = DuctHealer.Rehearse(doc, request.DuctHeal, spec);
                return exec.Outcome with { DuctHeal = exec.Value };
            }

            case RehearsalRecipeKind.DuctAssignFan: {
                if (request.DuctAssignFan is null)
                    throw BridgeOperationExceptions.BadRequest("duct-assign-fan rehearsal requires the ductAssignFan payload.");
                var exec = DuctFanAssigner.Rehearse(doc, request.DuctAssignFan, spec);
                return exec.Outcome with { DuctAssignFan = exec.Value };
            }

            case RehearsalRecipeKind.PlacementCommit: {
                if (request.Placement is null || string.IsNullOrWhiteSpace(request.Placement.Level))
                    throw BridgeOperationExceptions.BadRequest("placement-commit rehearsal requires placement.level.");
                var placement = request.Placement;
                // One absence rule with the build (PlacementBuildRules.ValidateIntentPresence): null is no solve, blank refuses.
                if (PlacementBuildRules.ValidateIntentPresence(placement.IntentJson) is { } blankIntent)
                    throw BridgeOperationExceptions.BadRequest($"placement-commit rehearsal: {blankIntent}");
                // A recipe that converts the current draft records which draft it converted (generation and content,
                // read before the group opens); a build citing this run is pinned to exactly that draft.
                var rehearsedDraft = placement.IntentJson is null && placement.ConvertDraft
                    ? DuctPlacer.CurrentDraft(doc)
                    : null;
                var exec = RehearsalRunner.RunInPlace(doc, spec, ctx => {
                    var placer = new DuctPlacer(doc, placement.Level);
                    var parts = new List<string>();
                    if (placement.IntentJson is { } intentJson)
                        parts.Add(ctx.CommitStep("Pe Rehearsal Placement Solve", () => placer.Solve(intentJson)));
                    if (placement.ConvertDraft)
                        parts.Add(ctx.CommitStep("Pe Rehearsal Placement Commit", placer.Commit));
                    return string.Join(Environment.NewLine, parts);
                }, (ctx, _) => DuctHealer.CollectSystems(ctx));
                return exec.Outcome with { PlacementReport = exec.Value, PlacementDraft = rehearsedDraft };
            }

            default:
                throw BridgeOperationExceptions.BadRequest($"Unsupported rehearsal recipe kind '{request.Kind}'.");
        }
    }

    // Capture after inner commits, while the changed model is visible and before rollback.
    private static SpaceStagingReceipt? CaptureRegionInsideGroup(RehearsalStepContext ctx, SceneRequest requested) {
        var effective = requested;
        if (effective.Region is null
            && effective.Bounds is null
            && effective.ElementIds is not { Count: > 0 }
            && effective.UniqueIds is not { Count: > 0 }) {
            var created = ctx.CollectCreatedUniqueIds();
            if (created.Count == 0)
                return null;
            effective = effective with { UniqueIds = created };
        }

        using var staging = SpaceStaging.Begin();
        var captured = Scene.Capture(ctx.Document, effective, ctx.CancellationToken, staging);
        return captured.Artifact.Evidence.Staging;
    }
}
