using System.Diagnostics;
using Pe.Space.Routing;

namespace Pe.Revit.Space;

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

    public static RouteAnswer Route(World world, RouteRequest request, CancellationToken cancellation = default) =>
        Route(world, new CorridorRouter(request), cancellation);

    internal static RouteAnswer Route(World world, RouteRequest request, IReadOnlyList<SubjectExclusion> self,
        SubjectExclusion? toTerminal = null, double[]? terminalOrigin = null, CancellationToken cancellation = default) {
        if (toTerminal is null && terminalOrigin is not null)
            throw new ArgumentException("Terminal origin requires a mating terminal subject.", nameof(terminalOrigin));
        TerminalApproach? approach = toTerminal is { } t
            ? new(t, terminalOrigin ?? throw new ArgumentNullException(nameof(terminalOrigin)))
            : null;
        return Route(world, new CorridorRouter(request, self, approach), cancellation);
    }

    private static RouteAnswer Route(World world, CorridorRouter router, CancellationToken cancellation) {
        var clock = Stopwatch.StartNew();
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
