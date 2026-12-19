using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;
using Pe.Shared.HostContracts.Operations;
using ProjectDocument = Pe.Revit.Operations.ProjectDocument;

namespace Pe.Revit.Global.Services.Host;

internal static class SpaceSceneOps {
    [Op("revit.detail.space-scene", OpSubject.Region, OpTouches.Geometry, Does = "Capture immutable spatial evidence (host and linked source basis, searched boxes, focus readings, placed element metadata, and source-local geometry chunks) in host internal feet, including host insulation. No unused PSC1 picture is drawn or retained during capture; pictures are projected on demand by Pe.Space from the ingested observation. uniqueIds names host focus by UniqueId (joined with elementIds). linkedFocus names each linked subject by source document, host placement and UniqueId. Absent focus subjects are recorded as confirmed-absent focus readings. focusOnly captures focus without context (zero searched boxes). representation defaults to native (required for strict clearance, routing, and writes); prefer-direct defers eligible IFC link elements to private ephemeral staging reconciled outside Revit behind Pe.Space.Runner for approximate pictures only. Context is read per focus element's grown box or explicit bounds; overview records outline detail with no native mesh acquisition, meshes acquires native meshes with at least 5 ft of reach. Bounded slices (sliceMaxElements / sliceMaxMilliseconds) report resumable slice-budget or terminal slice-budget-exhausted in completeness and measure the full synchronous native callback hold through staging exit. Every retainable capture outside a transaction stages snapshot.json and chunks for host ingestion. No document mutation.", Title = "Capture Space Evidence", ArtifactMetadata = typeof(SceneMetadata), Finds = ["space", "3d", "mesh", "viewer", "context", "section"], Cost = OpCost.Expensive, Example = "{ \"uniqueIds\": [\"guid\"], \"focusOnly\": true, \"maxTriangles\": 1500000 }")]
    private static SceneArtifact Export(SceneRequest request, ProjectDocument document, CancellationToken cancellationToken) {
        if (request.Region is null && request.Bounds is null && request.ElementIds is not { Count: > 0 } && request.UniqueIds is not { Count: > 0 } && request.LinkedFocus is not { Count: > 0 })
            throw new ArgumentException("Choose a region, bounds, or explicit focus elements.");
        // Capture stages immutable evidence (snapshot.json + chunks/*.pesg) ONLY — no unused PSC1 picture is drawn or retained.
        using var staging = SpaceStaging.Begin();
        return Scene.Capture(document.Value, request, cancellationToken, staging).Artifact;
    }
}
