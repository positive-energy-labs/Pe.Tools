using System.Diagnostics;
using Pe.Space.Routing;

namespace Pe.Revit.Space;

/// <summary>Adapts shared session acquisition in <see cref="SpaceWorld" /> to <see cref="CorridorRouter" />.
/// Never decides clearance itself: every verdict is verified in <see cref="Pe.Space" /> against the exact
/// acquisition evidence and a fresh live source observation on the same turn.</summary>
public static class Routing {
    public static RouteAnswer Route(Document document, RouteRequest request, CancellationToken cancellation = default) {
        var clock = Stopwatch.StartNew();
        var router = new CorridorRouter(request);
        cancellation.ThrowIfCancellationRequested();
        var world = SpaceWorld.Prepare(document, router.Corridor);
        return Solve(world, router, ObserveNow, clock, cancellation);

        IReadOnlyList<SourceObservation> ObserveNow() {
            var now = SpaceWorld.SceneSources(document);
            return now.EvidenceFor(now.Partitions, Filter.Default).Sources;
        }
    }

    /// <summary>Routes over a caller-provided <see cref="World" />, re-checking live source observations before
    /// certifying any path. Any reach gap, omission, or stale source leaves clearance UNKNOWN.</summary>
    public static RouteAnswer Route(World world, RouteRequest request, CancellationToken cancellation = default) {
        var clock = Stopwatch.StartNew();
        var router = new CorridorRouter(request);
        cancellation.ThrowIfCancellationRequested();
        return Solve(world, router, ObserveNow, clock, cancellation);

        IReadOnlyList<SourceObservation> ObserveNow() {
            var now = SpaceWorld.SceneSources(world.HostDocument);
            return now.EvidenceFor(now.Partitions, Filter.Default).Sources;
        }
    }

    private static RouteAnswer Solve(
        World world,
        CorridorRouter router,
        Func<IReadOnlyList<SourceObservation>> observeNow,
        Stopwatch clock,
        CancellationToken cancellation
    ) {
        var evidence = world.EvidenceFor(world.Partitions, Filter.Default);
        var sources = world.Partitions.Select(p => new RouteSource<Tri>(p.Source, p.Kind, p.Placement,
            p.DocumentKey, p.Prims, p.Tris)).ToArray();
        var acquisition = clock.Elapsed.TotalMilliseconds;
        var answer = router.Solve(evidence, sources, observeNow, cancellation);
        return answer with { AcquisitionMs = acquisition, TotalMs = clock.Elapsed.TotalMilliseconds };
    }
}
