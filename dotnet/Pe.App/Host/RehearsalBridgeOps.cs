using Autodesk.Revit.DB.Mechanical;
using Pe.Revit.Global.Lib.Mep;
using Pe.Revit.Operations;
using Pe.Revit.Placement;
using Pe.Revit.Rehearsal;
using Pe.Revit.Space;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.RevitData.Ducts;
using Pe.Shared.RevitData.Placement;
using Pe.Shared.RevitData.Rehearsal;
using Pe.Shared.RevitData.Space;

namespace Pe.App.Host;

/// <summary>
///     Native bridge entrypoint for typed rehearsals (<c>rehearsal.native-run</c>). The host owns this key: its one
///     caller is the host's <c>rehearsal.run</c>, which binds, keeps and re-spells every run (ts host-answers table).
///     Delegates every rehearsal to the single owner (<see cref="RehearsalRunner" />, J1 Stage B),
///     verifies/computes the canonical recipe SHA-256 natively, captures named system readings and optional
///     evidence-only Space staging inside the group before rollback, and returns <see cref="RehearsalOutcome" />
///     with measured restoration proof.
/// </summary>
internal static class RehearsalBridgeOps {
    [Op("rehearsal.native-run", OpSubject.Document, OpTouches.Geometry,
        Does = "Run a typed rehearsal recipe (duct-heal, duct-assign-fan, or placement-commit) through the single native rehearsal owner (Stage B: TransactionGroup + inner Commit + RollBack) when the portable legality gate admits it, collect named mechanical system readings and an optional evidence-only Space capture inside the group, roll back, and return restoration proof. Workshared documents (file-central or cloud), multi-option exploration and arbitrary scripts are refused before any transaction opens. Never commits.",
        Title = "Run Rehearsal",
        Finds = ["rehearsal", "preview", "trial", "rollback", "alternative", "ducts", "placement"],
        Actor = OpActor.Any,
        Cost = OpCost.Expensive,
        Thread = OpThread.Revit,
        Example = """{ "kind": "duct-heal", "ductHeal": { "groups": [] } }""")]
    private static RehearsalOutcome Run(
        RehearsalRunRequest request,
        ProjectDocument document,
        TransactRead scope,
        CancellationToken cancellationToken
    ) => Execute(document.Value, request, scope, cancellationToken);

    internal static RehearsalOutcome Execute(
        Document doc,
        RehearsalRunRequest request,
        OperationScope? scope = null,
        CancellationToken cancellationToken = default
    ) {
        if (request is null)
            throw BridgeOperationExceptions.BadRequest("rehearsal.native-run requires a request body.");

        // Always compute canonical recipeSha256 natively; refuse any caller-supplied hash that disagrees.
        if (!RehearsalIdentityRules.VerifyOrComputeRecipeSha256(request, out var recipeSha, out var mismatch)) {
            throw BridgeOperationExceptions.BadRequest(
                mismatch!,
                [BridgeOperationExceptions.Issue(
                    "$.recipeSha256",
                    RehearsalIdentityRules.RecipeShaMismatchCode,
                    mismatch!,
                    "Omit recipeSha256 or pass the canonical SHA-256 of the recipe payload.")]);
        }

        if (request.Kind == RehearsalRecipeKind.Script) {
            // Arbitrary scripts are never admitted for in-place rollback (MAP risk tier / ADR 0075 / J1 arm 5).
            var scriptSpec = new RehearsalRunSpec(
                Name: "rehearsal.run:script",
                RecipeKind: RehearsalRecipeKind.Script,
                RecipeSha256: recipeSha,
                RunId: request.Run,
                Alternative: request.Alternative,
                OptionCount: request.OptionCount,
                Scope: scope,
                CancellationToken: cancellationToken);
            return RehearsalRunner.RunInPlace<object?>(doc, scriptSpec, static _ => null).Outcome;
        }

        switch (request.Kind) {
            case RehearsalRecipeKind.DuctHeal: {
                if (request.DuctHeal is null)
                    throw BridgeOperationExceptions.BadRequest("duct-heal rehearsal requires the ductHeal payload.");
                var spec = new RehearsalRunSpec(
                    Name: "rehearsal.run:duct-heal",
                    RecipeKind: RehearsalRecipeKind.DuctHeal,
                    RecipeSha256: recipeSha,
                    RunId: request.Run,
                    Alternative: request.Alternative,
                    OptionCount: request.OptionCount,
                    TrackElementIds: DuctHealer.TargetElementIds(request.DuctHeal),
                    Scope: scope,
                    CancellationToken: cancellationToken);
                var exec = DuctHealer.Rehearse(
                    doc,
                    request.DuctHeal,
                    spec,
                    captureRegion: request.RegionCapture is null ? null : (ctx, _) => CaptureRegionInsideGroup(doc, ctx, request.RegionCapture),
                    extraSystemIds: request.SystemIds);
                return exec.Outcome with { DuctHeal = exec.Value };
            }

            case RehearsalRecipeKind.DuctAssignFan: {
                if (request.DuctAssignFan is null)
                    throw BridgeOperationExceptions.BadRequest("duct-assign-fan rehearsal requires the ductAssignFan payload.");
                var spec = new RehearsalRunSpec(
                    Name: "rehearsal.run:duct-assign-fan",
                    RecipeKind: RehearsalRecipeKind.DuctAssignFan,
                    RecipeSha256: recipeSha,
                    RunId: request.Run,
                    Alternative: request.Alternative,
                    OptionCount: request.OptionCount,
                    TrackElementIds: [request.DuctAssignFan.SystemId, request.DuctAssignFan.UnitId],
                    Scope: scope,
                    CancellationToken: cancellationToken);
                var exec = DuctFanAssigner.Rehearse(
                    doc,
                    request.DuctAssignFan,
                    spec,
                    captureRegion: request.RegionCapture is null ? null : (ctx, _) => CaptureRegionInsideGroup(doc, ctx, request.RegionCapture),
                    extraSystemIds: request.SystemIds);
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
                var spec = new RehearsalRunSpec(
                    Name: "rehearsal.run:placement-commit",
                    RecipeKind: RehearsalRecipeKind.PlacementCommit,
                    RecipeSha256: recipeSha,
                    RunId: request.Run,
                    Alternative: request.Alternative,
                    OptionCount: request.OptionCount,
                    TrackElementIds: [doc.ProjectInformation.Id.Value()],
                    Scope: scope,
                    CancellationToken: cancellationToken);
                var exec = RehearsalRunner.RunInPlace(
                    doc,
                    spec,
                    executeSteps: ctx => {
                        ctx.ThrowIfCancellationRequested();
                        var placer = new DuctPlacer(doc, placement.Level);
                        var parts = new List<string>();
                        // DraftUnit.Run requires an open inner transaction (doc.IsModifiable == true); CommitStep
                        // commits each step inside the Stage B TransactionGroup with RejectErrors + non-modal handling.
                        if (placement.IntentJson is { } intentJson) {
                            parts.Add(ctx.CommitStep("Pe Rehearsal Placement Solve", () => placer.Solve(intentJson)));
                            ctx.ThrowIfCancellationRequested();
                        }
                        if (placement.ConvertDraft) {
                            parts.Add(ctx.CommitStep("Pe Rehearsal Placement Commit", placer.Commit));
                            ctx.ThrowIfCancellationRequested();
                        }
                        return string.Join(Environment.NewLine, parts);
                    },
                    readAfterCommit: (ctx, report) => {
                        ctx.ThrowIfCancellationRequested();
                        var systems = CollectTouchedSystems(doc, ctx, request.SystemIds);
                        var region = request.RegionCapture is null
                            ? null
                            : CaptureRegionInsideGroup(doc, ctx, request.RegionCapture);
                        return new RehearsalReadings<string>(report, systems, region);
                    });
                return exec.Outcome with { PlacementReport = exec.Value, PlacementDraft = rehearsedDraft };
            }

            default:
                throw BridgeOperationExceptions.BadRequest($"Unsupported rehearsal recipe kind '{request.Kind}'.");
        }
    }

    private static IReadOnlyList<DuctSystem> CollectTouchedSystems(
        Document doc,
        RehearsalStepContext ctx,
        IReadOnlyList<long>? extraSystemIds
    ) {
        var byId = new Dictionary<long, DuctSystem>();
        foreach (var id in ctx.CollectTouchedElementIds()) {
            var element = doc.GetElement(id.ToElementId());
            if (element is MechanicalSystem ms) {
                byId[ms.Id.Value()] = DuctSnapshots.RevitSystem(ms);
                continue;
            }
            if (element is null) continue;
            if (element is MEPCurve curve && curve.MEPSystem is MechanicalSystem curveSys && !byId.ContainsKey(curveSys.Id.Value()))
                byId[curveSys.Id.Value()] = DuctSnapshots.RevitSystem(curveSys);
            foreach (var connector in DuctSnapshots.HvacConnectors(element)) {
                if (connector.MEPSystem is MechanicalSystem sys && !byId.ContainsKey(sys.Id.Value()))
                    byId[sys.Id.Value()] = DuctSnapshots.RevitSystem(sys);
            }
        }
        if (extraSystemIds is not null) {
            foreach (var id in extraSystemIds) {
                if (byId.ContainsKey(id)) continue;
                if (doc.GetElement(id.ToElementId()) is MechanicalSystem ms)
                    byId[id] = DuctSnapshots.RevitSystem(ms);
            }
        }
        return byId.Values.OrderBy(s => s.Name, StringComparer.Ordinal).ThenBy(s => s.Id).ToList();
    }

    /// <summary>
    ///     Reuses the existing evidence-only Space capture (<see cref="Scene.Capture" /> + <see cref="SpaceStaging" />)
    ///     INSIDE the Stage B TransactionGroup after inner commits and before rollback.
    ///     Because inner transactions committed, <c>doc.IsModifiable</c> is false so <see cref="Scene.Capture" /> stages
    ///     <c>snapshot.json</c> and chunks; the host stamps the ingested observation <c>origin: rehearsal</c>.
    /// </summary>
    private static SpaceStagingReceipt? CaptureRegionInsideGroup(
        Document doc,
        RehearsalStepContext ctx,
        SceneRequest requested
    ) {
        ctx.ThrowIfCancellationRequested();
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
        var captured = Scene.Capture(doc, effective, ctx.CancellationToken, staging);
        ctx.ThrowIfCancellationRequested();
        return captured.Artifact.Evidence.Staging;
    }
}
