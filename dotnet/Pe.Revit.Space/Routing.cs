using System.Diagnostics;

namespace Pe.Revit.Space;

/// <summary>Capture every placement in the corridor on this API turn. A previous path is
/// input geometry only. No source, clearance or search state survives from an earlier call.</summary>
public static class Routing {
    public static RouteAnswer Route(Document document, RouteRequest request, CancellationToken cancellation = default) {
        var clock = Stopwatch.StartNew();
        var router = new CorridorRouter(request);
        cancellation.ThrowIfCancellationRequested();
        var world = SpaceWorld.Prepare(document, router.Corridor);
        var evidence = world.EvidenceFor(world.Partitions, Filter.Default);
        var sources = world.Partitions.Select(p => new RouteSource<Tri>(p.Source, p.Kind, p.Placement,
            p.DocumentKey, p.Prims, p.Tris)).ToArray();
        var acquisition = clock.Elapsed.TotalMilliseconds;
        var answer = router.Solve(evidence, sources, ObserveNow, cancellation);
        return answer with { AcquisitionMs = acquisition, TotalMs = clock.Elapsed.TotalMilliseconds };

        IReadOnlyList<SourceObservation> ObserveNow() {
            var now = SpaceWorld.SceneSources(document);
            return now.EvidenceFor(now.Partitions, Filter.Default).Sources;
        }
    }
}
