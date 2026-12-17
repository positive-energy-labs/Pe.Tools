using Autodesk.Revit.DB.Mechanical;
using Pe.Revit.Global.Lib.Mep;
using Pe.Revit.Operations;
using Pe.Revit.Placement;
using Pe.Revit.Rehearsal;
using Pe.Revit.Space;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.RevitData.Ducts;
using Pe.Shared.RevitData.Rehearsal;
using Pe.Shared.RevitData.Space;

namespace Pe.App.Host;

/// <summary>
///     Native bridge entrypoint for typed rehearsals (<c>rehearsal.run</c>).
///     Delegates every rehearsal to the single owner (<see cref="RehearsalRunner" />, J1 Stage B),
///     captures named system readings and optional evidence-only Space staging inside the group before rollback,
///     and returns <see cref="RehearsalOutcome" /> with restoration proof.
/// </summary>
internal static class RehearsalBridgeOps {
    [Op("rehearsal.run", OpSubject.Document, OpTouches.Geometry,
        Does = "Run a typed rehearsal recipe (duct-heal, duct-assign-fan, or placement-commit) through the single native rehearsal owner (Stage B: TransactionGroup + inner Commit + RollBack) when the portable legality gate admits it, collect named mechanical system readings and an optional evidence-only Space capture inside the group, roll back, and return restoration proof. Workshared existing-element edits, cloud worksharing, multi-option exploration and arbitrary scripts route to DetachedWorker or are refused before any transaction opens. Never commits.",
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
            throw BridgeOperationExceptions.BadRequest("rehearsal.run requires a request body.");

        var recipeSha = string.IsNullOrWhiteSpace(request.RecipeSha256)
            ? RehearsalIdentityRules.ComputeRecipeSha256(request)
            : request.RecipeSha256!;

        if (request.Kind == RehearsalRecipeKind.Script) {
            // Arbitrary scripts are never admitted for in-place rollback (MAP risk tier / ADR 0075 / J1 arm 5).
            var scriptSpec = new RehearsalRunSpec(
                Name: "rehearsal.run:script",
                MutatesExistingElements: true,
                RunId: request.Run,
                RecipeSha256: recipeSha,
                Alternative: request.Alternative,
                OptionCount: request.OptionCount,
                RunsArbitraryScript: true,
                WorkerAvailable: request.WorkerAvailable,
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
                    MutatesExistingElements: true,
                    RunId: request.Run,
                    RecipeSha256: recipeSha,
                    Alternative: request.Alternative,
                    OptionCount: request.OptionCount,
                    RunsArbitraryScript: false,
                    WorkerAvailable: request.WorkerAvailable,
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
                    MutatesExistingElements: true,
                    RunId: request.Run,
                    RecipeSha256: recipeSha,
                    Alternative: request.Alternative,
                    OptionCount: request.OptionCount,
                    RunsArbitraryScript: false,
                    WorkerAvailable: request.WorkerAvailable,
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
                var spec = new RehearsalRunSpec(
                    Name: "rehearsal.run:placement-commit",
                    MutatesExistingElements: true,
                    RunId: request.Run,
                    RecipeSha256: recipeSha,
                    Alternative: request.Alternative,
                    OptionCount: request.OptionCount,
                    RunsArbitraryScript: false,
                    WorkerAvailable: request.WorkerAvailable,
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
                        if (!string.IsNullOrWhiteSpace(placement.IntentJson)) {
                            parts.Add(placer.Solve(placement.IntentJson!));
                            ctx.ThrowIfCancellationRequested();
                        }
                        if (placement.ConvertDraft) {
                            parts.Add(placer.Commit());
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
                return exec.Outcome with { PlacementReport = exec.Value };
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
