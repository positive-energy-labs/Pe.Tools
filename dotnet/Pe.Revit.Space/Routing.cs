using System.Diagnostics;
using Pe.Space.Routing;

namespace Pe.Revit.Space;

/// <summary>Adapts shared session acquisition in <see cref="SpaceWorld" /> to <see cref="CorridorRouter" />.
/// Never decides clearance itself: every verdict is verified in <see cref="Pe.Space" /> against the exact
/// acquisition evidence and a fresh live source observation on the same turn.</summary>
public static class Routing {
    /// <param name="staging">When given, a route whose acquisition searched one complete region stages its replayable
    ///     snapshot there and carries the receipt on its evidence for the host to ingest.</param>
    public static RouteAnswer Route(Document document, RouteRequest request, CancellationToken cancellation = default, SpaceStaging? staging = null) {
        var clock = Stopwatch.StartNew();
        var router = new CorridorRouter(request);
        cancellation.ThrowIfCancellationRequested();
        var world = SpaceWorld.Prepare(document, router.Corridor);
        return Solve(world, router, ObserveNow, clock, cancellation, staging);

        IReadOnlyList<SourceObservation> ObserveNow() {
            var now = SpaceWorld.SceneSources(document);
            return now.EvidenceFor(now.Partitions, Filter.Default).Sources;
        }
    }

    /// <summary>Routes over a caller-provided <see cref="World" />, re-checking live source observations before
    /// certifying any path. Any reach gap, omission, or stale source leaves clearance UNKNOWN.</summary>
    public static RouteAnswer Route(World world, RouteRequest request, CancellationToken cancellation = default) =>
        Route(world, new CorridorRouter(request), cancellation);

    /// <summary>As <see cref="Route(World, RouteRequest, CancellationToken)" />, with <paramref name="self" /> the
    /// route's own placed members left out as obstacles after they are verified, and <paramref name="toTerminal" />
    /// the terminal it lands on at <paramref name="terminalOrigin" /> (its connector origin), an obstacle everywhere
    /// but behind its connector face on its confirmed final approach. In-process only:
    /// Placement's Clearance is the sole caller, and no wire request can carry either.</summary>
    // No Pe.Space type crosses this signature: Pe.App and Pe.Revit.Tests carry separate Pe.Space.dll loads, so a
    // Pe.Space parameter type here fails to bind from Placement (MissingMethodException). TerminalApproach is built here.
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
        CancellationToken cancellation,
        SpaceStaging? staging = null
    ) {
        var evidence = world.EvidenceFor(world.Partitions, Filter.Default);
        var sources = world.Partitions.Select(p => new RouteSource<Tri>(p.Source, p.Kind, p.Placement,
            p.DocumentKey, p.Prims, p.Tris)).ToArray();
        var acquisition = clock.Elapsed.TotalMilliseconds;
        var answer = router.Solve(evidence, sources, observeNow, cancellation);
        // Staged from the acquisition's own world, not the corridor-scoped answer evidence.
        if (staging is not null && SpaceSnapshot.From(world, evidence) is { } snapshot) {
            staging.Snapshot(snapshot);
            answer = answer with { Evidence = answer.Evidence with { Staging = staging.Complete() } };
        }
        return answer with { AcquisitionMs = acquisition, TotalMs = clock.Elapsed.TotalMilliseconds };
    }
}
