using Pe.Revit.Loader.Documents;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;
using Pe.Space;
using Pe.Space.Routing;

namespace Pe.Revit.Placement;

/// <summary>One path's verdict from Pe.Space, in report words.</summary>
internal sealed record Checked(PathDto Path, RouteVerdict Verdict, string? Reason, string? Blocker);

/// <summary>
///     The one door from Placement to Pe.Space. <see cref="CorridorRouter" /> alone decides clearance for search and
///     for every drafted, dragged or converted polyline; Placement supplies exact centrelines, ports and the route's
///     own members, and keeps only native joint truth. One shared world per operation: every request uses the same
///     corridor. Acquisition may run inside an open unit, where its evidence still carries the pre-transaction
///     revision, so it is never staged or published to the host store (no SpaceStaging here).
/// </summary>
internal sealed class Clearance {
    internal const double Lead = 0.25;
    // Exception to "verify to the port" (RoutePort.Connection): Space reads a terminal's faces as packed floats, so
    // flush contact there can never be witnessed. Runs are verified to a stand-off just outside the terminal's
    // clearance halo; the last stand-off inches are the native joint DraftWriter proves from connectors.
    internal const double StandOff = 0.01;

    private readonly Document _doc;
    private readonly World _world;
    private readonly double[] _corridor;
    private readonly double _clearance, _cell;
    private readonly double[][] _keepOuts;
    private readonly IReadOnlyList<string> _keepOutNames;

    internal Clearance(Document doc, IEnumerable<double[]> points, double size, double clearanceFt, double cellFt,
        IReadOnlyList<double[]> keepOutsXy, IReadOnlyList<string> keepOutNames) {
        _doc = doc;
        _clearance = clearanceFt;
        _cell = cellFt;
        _corridor = CorridorRouter.Around(points.ToList(), size, clearanceFt, cellFt);
        _keepOuts = keepOutsXy.Select(k => new[] { k[0], k[1], _corridor[2], k[2], k[3], _corridor[5] }).ToArray();
        _keepOutNames = keepOutNames;
        _world = SpaceWorld.Prepare(doc, new Aabb(_corridor[0], _corridor[1], _corridor[2], _corridor[3], _corridor[4], _corridor[5]));
    }

    /// <summary>One world around a whole draft: every chain point, its terminals and the solve's own constraints.</summary>
    internal static Clearance For(Document doc, SolveDto s, IEnumerable<double[][]> chains) {
        var points = chains.SelectMany(c => c).Concat(s.Paths.Where(p => p.Conn != null).Select(p => p.Conn)).ToList();
        if (points.Count == 0) throw new PlacementRefusedException("Nothing to check: the draft has no members.");
        var size = s.Paths.Select(Size).Select(x => Math.Max(x.W, x.H)).DefaultIfEmpty(1).Max();
        return new(doc, points, size, s.ClearanceIn / 12, s.GridFt > 0 ? s.GridFt : 0.5, s.KeepOut, s.KeepOutNames);
    }

    internal RouteRequest Request(RoutePort from, RoutePort to, double widthFt, double heightFt, double[][]? planned = null,
        double[][]? check = null) =>
        new(_corridor, from, to, widthFt, heightFt, _clearance, _cell, check == null ? 3 : 1,
            [.._keepOuts, ..planned ?? []], CheckPolyline: check);

    internal RouteAnswer Route(RouteRequest request) => Routing.Route(_world, request);

    // The only caller that may name the route's own members as self: an in-process seam, never a wire field.
    private RouteAnswer Route(RouteRequest request, IReadOnlyList<SubjectExclusion> self) => Routing.Route(_world, request, self);

    internal static double[] Axis(double[] a, double[] b) {
        var d = new[] { b[0] - a[0], b[1] - a[1], b[2] - a[2] };
        var i = Enumerable.Range(0, 3).OrderByDescending(k => Math.Abs(d[k])).First();
        var axis = new double[3];
        axis[i] = Math.Sign(d[i]);
        return axis;
    }

    internal static RoutePort Free(double[] point, double[] direction) => new(point, direction, Lead);

    /// <summary>The terminal's connector axis and the verified stand-off on it, or null for a skewed connector.</summary>
    internal (double[] Axis, double[] StandOff)? Terminal(Connector c) {
        var z = c.CoordinateSystem.BasisZ;
        var basis = new[] { z.X, z.Y, z.Z };
        var i = Enumerable.Range(0, 3).OrderByDescending(k => Math.Abs(basis[k])).First();
        if (Math.Abs(basis[i]) < 1 - 1e-9) return null;
        var axis = new double[3];
        axis[i] = Math.Sign(basis[i]);
        var o = c.Origin;
        var d = _clearance + StandOff;
        return (axis, [o.X + axis[0] * d, o.Y + axis[1] * d, o.Z + axis[2] * d]);
    }

    /// <summary>A branch port on the outward face of the planned trunk run that holds <paramref name="centre" />,
    /// with the trunk's whole envelope as keep-outs (trunk boxes first: the port's ConnectionKeepOut indexes them).
    /// Callers append sibling branches after these. Null when no straight trunk run holds the point.</summary>
    internal (RoutePort Port, double[][] Planned)? Tap(IReadOnlyList<(double[] Box, bool Bend)> trunk,
        double[] centre, double[] u) {
        var k = trunk.Select((b, i) => (b, i)).Where(x => !x.b.Bend && Inside(x.b.Box, centre))
            .Select(x => (int?)x.i).FirstOrDefault();
        if (k is not { } run) return null;
        var axis = Array.FindIndex(u, v => v != 0);
        var point = centre.ToArray();
        point[axis] = u[axis] > 0 ? trunk[run].Box[axis + 3] : trunk[run].Box[axis];
        // Planned bodies follow the intent's keep-outs in every request (see Request).
        return (new RoutePort(point, u, Lead, ConnectionKeepOut: _keepOuts.Length + run), trunk.Select(b => b.Box).ToArray());
    }

    private static bool Inside(double[] b, double[] p) =>
        p[0] >= b[0] && p[0] <= b[3] && p[1] >= b[1] && p[1] <= b[4] && p[2] >= b[2] && p[2] <= b[5];

    internal static (double W, double H) Size(PathDto p) =>
        p.Shape == "rect" ? (p.WidthIn / 12, p.HeightIn / 12) : (p.DiaIn / 12, p.DiaIn / 12);

    /// <summary>
    ///     Rechecks whole drafted, dragged or converted chains (exact live centrelines, never the solved points):
    ///     the trunk with free ends, each branch from its trunk face to the terminal stand-off with the trunk's
    ///     envelope planned around it. <paramref name="self" /> are the route's own placed members. Sibling
    ///     branches are planned bodies, never self: each checked branch's envelope joins the keep-outs of every
    ///     branch after it, so two branches of one route can never both read CLEAR through each other.
    /// </summary>
    internal IReadOnlyList<Checked> Check(SolveDto s, IReadOnlyDictionary<string, double[][]> live,
        IReadOnlyList<SubjectExclusion> self) {
        var results = new List<Checked>();
        IReadOnlyList<(double[] Box, bool Bend)>? trunkBodies = null;
        var siblings = new List<double[]>();
        foreach (var path in s.Paths.OrderBy(p => p.Kind != "trunk")) {
            if (!live.TryGetValue(path.Key, out var points) || points.Length < 2) {
                results.Add(new(path, RouteVerdict.Unknown, "No live draft members for this path.", null));
                continue;
            }
            var (w, h) = Size(path);
            var from = Free(points[0], Axis(points[0], points[1]));
            var to = Free(points[^1], Axis(points[^1], points[^2]));
            double[][]? planned = null;
            if (path.Kind == "branch") {
                // Trunk boxes stay first so the tap's ConnectionKeepOut index still names the tapped run.
                var tap = trunkBodies == null ? null : Tap(trunkBodies, points[0], Axis(points[0], points[1]));
                if (tap is { } t) {
                    from = t.Port;
                    points = [from.Point, ..points.Skip(1)];
                }
                planned = [..tap?.Planned ?? [], ..siblings];
            }
            if (path.TerminalId != 0) {
                var connector = DraftIdentity.Target(_doc, path);
                if (Terminal(connector) is not { } end) {
                    results.Add(new(path, RouteVerdict.Unknown, "Terminal connector is not axis-aligned.", null));
                    continue;
                }
                // The stand-off stands in for the live end only while that end still sits on the terminal's outward
                // axis between the connector and the stand-off (an occupied or connect=false draft stops short of
                // it); anything else, such as an end dragged through the terminal, is unchecked geometry.
                if (!MeetsTerminal(points[^1], connector.Origin, end.Axis)) {
                    results.Add(new(path, RouteVerdict.Unknown, "dragged end no longer meets its terminal", null));
                    continue;
                }
                to = Free(end.StandOff, end.Axis);
                points = [..points.Take(points.Length - 1), end.StandOff];
            }
            var request = Request(from, to, w, h, planned, points);
            var answer = Route(request, self);
            var option = answer.Certified.Concat(answer.Advisory).FirstOrDefault();
            results.Add(option == null
                ? new(path, RouteVerdict.Unknown, answer.Refusal ?? "No verdict.", null)
                : new(path, option.Verdict, option.Reason, Blocker(option)));
            if (path.Kind == "trunk" && Orthogonal(live[path.Key]))
                trunkBodies = new CorridorRouter(request).Envelope(live[path.Key]);
            else if (path.Kind == "branch" && Orthogonal(points))
                siblings.AddRange(new CorridorRouter(request).Envelope(points).Select(b => b.Box));
        }
        return results;
    }

    // Exact on-axis test: the live end lies on the outward axis from the connector, no farther out than the stand-off
    // (or the fixed near-connect setback, whichever is longer; Draft.Setback is used by verbs at any clearance).
    private bool MeetsTerminal(double[] liveEnd, XYZ origin, double[] axis) {
        double[] delta = [liveEnd[0] - origin.X, liveEnd[1] - origin.Y, liveEnd[2] - origin.Z];
        var along = delta[0] * axis[0] + delta[1] * axis[1] + delta[2] * axis[2];
        var perp = Math.Sqrt(Enumerable.Range(0, 3).Sum(i => Math.Pow(delta[i] - along * axis[i], 2)));
        var reach = Math.Max(_clearance + StandOff, Draft.Setback);
        return perp <= 1e-6 && along >= -1e-6 && along <= reach + 1e-6;
    }

    /// <summary>Every real elbow must lie inside the bend envelope Space reserved and checked for its chain.</summary>
    internal string? ElbowOutsideEnvelope(SolveDto s, IReadOnlyDictionary<string, double[][]> live, IEnumerable<Element> fittings) {
        var cover = new List<Aabb>();
        foreach (var path in s.Paths) {
            if (!live.TryGetValue(path.Key, out var points) || !Orthogonal(points)) return $"{path.Key} is not orthogonal.";
            var (w, h) = Size(path);
            var router = new CorridorRouter(Request(Free(points[0], Axis(points[0], points[1])),
                Free(points[^1], Axis(points[^1], points[^2])), w, h));
            cover.AddRange(router.Envelope(points).Select(b => new Aabb(b.Box[0], b.Box[1], b.Box[2], b.Box[3], b.Box[4], b.Box[5])));
        }
        foreach (var fitting in fittings) {
            if ((fitting as FamilyInstance)?.MEPModel is not MechanicalFitting { PartType: PartType.Elbow }) continue;
            var bb = fitting.get_BoundingBox(null);
            if (bb == null) return $"elbow {fitting.Id.Value()} has no bounds.";
            const double tol = 1e-6;
            var box = new Aabb(bb.Min.X + tol, bb.Min.Y + tol, bb.Min.Z + tol, bb.Max.X - tol, bb.Max.Y - tol, bb.Max.Z - tol);
            if (!Covered(box, cover, 0)) return $"elbow {fitting.Id.Value()} extends past the reserved bend envelope.";
        }
        return null;
    }

    internal static bool Orthogonal(double[][] points) => points.Length >= 2 && points.Zip(points.Skip(1), (a, b) =>
        new[] { b[0] - a[0], b[1] - a[1], b[2] - a[2] }.Count(d => d != 0) == 1).All(x => x);

    // Exact union cover: subtract each covering box in turn and require every remainder to be covered by the rest.
    private static bool Covered(Aabb b, IReadOnlyList<Aabb> cover, int from) {
        if (b.MinX >= b.MaxX || b.MinY >= b.MaxY || b.MinZ >= b.MaxZ) return true;
        for (var i = from; i < cover.Count; i++) {
            var c = cover[i];
            if (b.MaxX <= c.MinX || b.MinX >= c.MaxX || b.MaxY <= c.MinY || b.MinY >= c.MaxY || b.MaxZ <= c.MinZ || b.MinZ >= c.MaxZ)
                continue;
            return Outside(b, c).All(piece => Covered(piece, cover, i + 1));
        }
        return false;
    }

    private static IEnumerable<Aabb> Outside(Aabb b, Aabb c) {
        if (b.MinX < c.MinX) { yield return b with { MaxX = c.MinX }; b = b with { MinX = c.MinX }; }
        if (b.MaxX > c.MaxX) { yield return b with { MinX = c.MaxX }; b = b with { MaxX = c.MaxX }; }
        if (b.MinY < c.MinY) { yield return b with { MaxY = c.MinY }; b = b with { MinY = c.MinY }; }
        if (b.MaxY > c.MaxY) { yield return b with { MinY = c.MaxY }; b = b with { MaxY = c.MaxY }; }
        if (b.MinZ < c.MinZ) { yield return b with { MaxZ = c.MinZ }; b = b with { MinZ = c.MinZ }; }
        if (b.MaxZ > c.MaxZ) yield return b with { MinZ = c.MaxZ };
    }

    /// <summary>The route's own placed members, recomputed from the live marker (conversion re-ids everything).</summary>
    internal static IReadOnlyList<SubjectExclusion> Self(Document doc) {
        var key = PeDocumentIdentity.KeyOf(doc).Value;
        var host = new Pe.Shared.RevitData.Space.Placement(key, null);
        return TK.MarkerElements(doc).Select(e => new SubjectExclusion(key, host, e.UniqueId)).ToArray();
    }

    internal string? Blocker(RouteOption option) {
        if (option.KeepOutIndex is { } k)
            return k < _keepOuts.Length
                ? $"keepOut '{(k < _keepOutNames.Count ? _keepOutNames[k] : $"keepOut{k}")}'"
                : "a planned body of this route (its trunk or an earlier branch)";
        if (option.Obstacle is not { } o) return null;
        if (o.Placement.LinkUniqueId != null) return $"link {o.Placement.LinkUniqueId} element {o.SubjectUniqueId}";
        var e = _doc.GetElement(o.SubjectUniqueId);
        return e == null ? $"element {o.SubjectUniqueId}" : $"{e.Category?.Name ?? "element"} {e.Id.Value()} '{e.Name}'";
    }
}
