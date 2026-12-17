using Pe.Revit.Loader.Documents;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;
using Pe.Space;
using Pe.Space.Routing;

namespace Pe.Revit.Placement;

/// <summary>One path's verdict from Pe.Space, in report words.</summary>
internal sealed record Checked(PathDto Path, RouteVerdict Verdict, string? Reason, string? Blocker, bool IsTerminalLoop = false);

/// <summary>One converted fitting's verdict when it extends past verified runs.</summary>
internal sealed record FittingRefusal(string Message, RouteVerdict Verdict, string? Blocker, bool IsTerminalLoop = false);

/// <summary>
///     The one door from Placement to Pe.Space. <see cref="CorridorRouter" /> alone decides clearance for search and
///     for every drafted, dragged or converted polyline; Placement supplies exact centrelines, ports and the route's
///     own members, and keeps only native joint truth. One shared world per operation: every request uses the same
///     corridor. Acquisition may run inside an open unit, where its evidence still carries the pre-transaction
///     revision, so it is never staged or published to the host store (no SpaceStaging here).
/// </summary>
internal sealed class Clearance {
    internal const double Lead = 0.25;

    private readonly Document _doc;
    private readonly World _world;
    private readonly double[] _corridor;
    private readonly double _clearance, _cell;
    private readonly double[][] _keepOuts;
    private readonly IReadOnlyList<string> _keepOutNames;
    // Every run and bend body Check verified CLEAR, exactly as Space reserved it: the cover a fitting may sit in.
    private readonly List<Aabb> _verified = [];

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

    // The only caller that may name subjects as self or as a landing terminal: an in-process seam, never a wire field.
    // Self is the route's own recorded members; a terminal leg also names its mating terminal, never as self.
    internal RouteAnswer Route(RouteRequest request, IReadOnlyList<SubjectExclusion> self,
        (SubjectExclusion Subject, double[] Origin)? toTerminal = null) =>
        Routing.Route(_world, request, self, toTerminal?.Subject, toTerminal?.Origin);

    internal static double[] Axis(double[] a, double[] b) {
        var d = new[] { b[0] - a[0], b[1] - a[1], b[2] - a[2] };
        var i = Enumerable.Range(0, 3).OrderByDescending(k => Math.Abs(d[k])).First();
        var axis = new double[3];
        axis[i] = Math.Sign(d[i]);
        return axis;
    }

    internal static RoutePort Free(double[] point, double[] direction) => new(point, direction, Lead);

    /// <summary>The terminal connector's outward axis, or null for a skewed connector.</summary>
    internal static double[]? TerminalAxis(Connector c) {
        var z = c.CoordinateSystem.BasisZ;
        var basis = new[] { z.X, z.Y, z.Z };
        var i = Enumerable.Range(0, 3).OrderByDescending(k => Math.Abs(basis[k])).First();
        if (Math.Abs(basis[i]) < 1 - 1e-9) return null;
        var axis = new double[3];
        axis[i] = Math.Sign(basis[i]);
        return axis;
    }

    /// <summary>
    ///     A terminal leg's only contact exemption: its own mating terminal, on its final approach alone. Exception to
    ///     "verify to the port" (RoutePort.Connection): Space reads a terminal's faces as packed floats, so flush
    ///     contact can never be witnessed and a Connection port would always read UNKNOWN. The leg is therefore swept
    ///     all the way to its live end, and Space exempts this terminal only on the last straight run, arriving along
    ///     the connector axis from outside, and only behind the connector face itself (the real connector origin, not
    ///     the live end: a near-connect leg stops short of it). Every earlier run and bend of the leg,
    ///     every other leg and every fitting still read it as an obstacle, verified like any other body (a terminal
    ///     Space cannot verify as a closed solid leaves the leg UNKNOWN, as it already did for every sibling leg).
    /// </summary>
    internal static (SubjectExclusion Subject, double[] Origin) Mating(Document doc, Connector terminal) =>
        (Subject(doc, terminal.Owner), [terminal.Origin.X, terminal.Origin.Y, terminal.Origin.Z]);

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
    ///     the trunk with free ends, each branch from its trunk face to its live end at the terminal (the connector
    ///     itself for a connected leg) with the trunk's envelope planned around it. <paramref name="self" /> are the route's own placed members. Sibling
    ///     branches are planned bodies, never self: each checked branch's envelope joins the keep-outs of every
    ///     branch after it, so two branches of one route can never both read CLEAR through each other.
    /// </summary>
    internal IReadOnlyList<Checked> Check(SolveDto s, IReadOnlyDictionary<string, double[][]> live,
        IReadOnlyList<SubjectExclusion> self) {
        var results = new List<Checked>();
        var routeTerminals = RouteTerminals(_doc, s);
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
            (SubjectExclusion Subject, double[] Origin)? mating = null;
            if (path.TerminalId != 0) {
                var connector = DraftIdentity.Target(_doc, path);
                if (TerminalAxis(connector) is not { } axis) {
                    results.Add(new(path, RouteVerdict.Unknown, "Terminal connector is not axis-aligned.", null));
                    continue;
                }
                // The live end is checked where it is. It must still meet its terminal: at the connector for a
                // connected leg, on the outward axis within the near-connect setback otherwise. An end dragged
                // through or off the terminal would hide inside the one exempt body, so it is unchecked geometry.
                if (!MeetsTerminal(points[^1], connector.Origin, axis, path.Connect && !path.Occupied, out var behindFace)) {
                    var reason = behindFace
                        ? "dragged end no longer meets its terminal (behind connector face — terminal loop-back)"
                        : "dragged end no longer meets its terminal";
                    results.Add(new(path, RouteVerdict.Unknown, reason, null, IsTerminalLoop: behindFace));
                    continue;
                }
                to = Free(points[^1], axis);
                mating = Mating(_doc, connector);
            }
            var request = Request(from, to, w, h, planned, points);
            var answer = Route(request, self, mating);
            var option = answer.Certified.Concat(answer.Advisory).FirstOrDefault();
            var terminalLoop = option is { Verdict: not RouteVerdict.Clear } && (
                (option.Obstacle is { } obs && routeTerminals.Contains(obs))
                || (mating != null && WrongDirectionTowardTerminal(points, to.Direction)));
            results.Add(option == null
                ? new(path, RouteVerdict.Unknown, answer.Refusal ?? "No verdict.", null)
                : new(path, option.Verdict, option.Reason, Blocker(option), IsTerminalLoop: terminalLoop));
            if (option is { Verdict: RouteVerdict.Clear } && Orthogonal(points))
                _verified.AddRange(Verified(new CorridorRouter(request).Envelope(points), mating != null)
                    .Select(b => new Aabb(b[0], b[1], b[2], b[3], b[4], b[5])));
            if (path.Kind == "trunk" && Orthogonal(live[path.Key]))
                trunkBodies = new CorridorRouter(request).Envelope(live[path.Key]);
            else if (path.Kind == "branch" && Orthogonal(points))
                siblings.AddRange(new CorridorRouter(request).Envelope(points).Select(b => b.Box));
        }
        return results;
    }

    // The bodies a CLEAR check verified against every obstacle. A terminal leg's final straight run was verified with
    // its terminal exempt, so it is no cover: a fitting reaching into it must clear that terminal on its own (Body).
    private static IEnumerable<double[]> Verified(IReadOnlyList<(double[] Box, bool Bend)> envelope, bool landsOnTerminal) {
        var last = landsOnTerminal ? envelope.Select((b, i) => (b, i)).Last(x => !x.b.Bend).i : -1;
        return envelope.Where((_, i) => i != last).Select(b => b.Box);
    }

    // Exact on-axis test: a connected leg ends at the connector itself; a near-connect leg (occupied terminal or
    // connect=false) ends on the outward axis no farther out than Draft.Setback. Never behind the terminal face.
    private static bool MeetsTerminal(double[] liveEnd, XYZ origin, double[] axis, bool connected, out bool behindFace) {
        double[] delta = [liveEnd[0] - origin.X, liveEnd[1] - origin.Y, liveEnd[2] - origin.Z];
        var along = delta[0] * axis[0] + delta[1] * axis[1] + delta[2] * axis[2];
        var perp = Math.Sqrt(Enumerable.Range(0, 3).Sum(i => Math.Pow(delta[i] - along * axis[i], 2)));
        behindFace = along < -1e-6;
        return perp <= 1e-6 && along >= -1e-6 && along <= (connected ? 0 : Draft.Setback) + 1e-6;
    }

    // A valid final approach arrives from outside toward the connector face (dot < 0); approaching from behind or
    // sideways along the face violates FE #4.
    private static bool WrongDirectionTowardTerminal(double[][] points, double[] terminalOutward) {
        if (points.Length < 2) return false;
        var a = points[^2];
        var b = points[^1];
        double dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
        if (dx * dx + dy * dy + dz * dz < 1e-12) return false;
        var dot = dx * terminalOutward[0] + dy * terminalOutward[1] + dz * terminalOutward[2];
        return dot >= -1e-9;
    }

    internal static HashSet<SubjectExclusion> RouteTerminals(Document doc, SolveDto s) {
        var set = new HashSet<SubjectExclusion>();
        foreach (var path in s.Paths) {
            if (path.TerminalId == 0) continue;
            if (doc.GetElement(path.TerminalId.ToElementId()) is { } elem)
                _ = set.Add(Subject(doc, elem));
        }
        return set;
    }

    /// <summary>
    ///     Every converted fitting (elbow, tap, takeoff, transition: any non-duct this conversion owns) must lie in
    ///     verified space: inside the run and bend bodies a prior <see cref="Check" /> verified CLEAR, or else
    ///     verified by Pe.Space itself as a body the size of its real bounds, with <paramref name="self" /> left out.
    ///     Returns one refusal per fitting that is not CLEAR, in verdict words.
    /// </summary>
    internal IEnumerable<string> Fittings(IEnumerable<Element> owned, IReadOnlyList<SubjectExclusion> self) =>
        CheckFittings(owned, self, null).Select(f => f.Message);

    internal IReadOnlyList<FittingRefusal> CheckFittings(
        IEnumerable<Element> owned,
        IReadOnlyList<SubjectExclusion> self,
        HashSet<SubjectExclusion>? routeTerminals
    ) {
        var refusals = new List<FittingRefusal>();
        foreach (var fitting in owned.Where(e => e is not Duct)) {
            var bb = fitting.get_BoundingBox(null);
            if (bb == null) {
                refusals.Add(new($"UNKNOWN: fitting {fitting.Id.Value()} has no bounds.", RouteVerdict.Unknown, null));
                continue;
            }
            const double tol = 1e-6;
            var box = new Aabb(bb.Min.X + tol, bb.Min.Y + tol, bb.Min.Z + tol, bb.Max.X - tol, bb.Max.Y - tol, bb.Max.Z - tol);
            if (Covered(box, _verified, 0)) continue;
            var option = Body(bb, self);
            if (option is not { Verdict: RouteVerdict.Clear }) {
                var blocker = option != null ? Blocker(option) : null;
                var verdict = option?.Verdict ?? RouteVerdict.Unknown;
                var terminalLoop = option?.Obstacle is { } obs && routeTerminals != null && routeTerminals.Contains(obs);
                var message = $"{Report.Word(verdict)}: fitting {fitting.Id.Value()} " +
                    $"'{fitting.Name}' extends past its verified runs and its own body is not clear: {option?.Reason ?? "no verdict"}" +
                    (blocker != null ? $" — blocker {blocker}" : "");
                refusals.Add(new(message, verdict, blocker, terminalLoop));
            }
        }
        return refusals;
    }

    // A fitting's real bounds as one straight check body (CorridorRouter.BodyRun), so Pe.Space reserves exactly that
    // box plus clearance. Fittings only reaches here with a box thicker than 2e-6 ft on every axis (Covered takes
    // thinner ones), so the run's dimensions, leads and distinct ports always satisfy CorridorRouter.
    private RouteOption? Body(BoundingBoxXYZ bb, IReadOnlyList<SubjectExclusion> self) {
        var (from, to, width, height) = CorridorRouter.BodyRun([bb.Min.X, bb.Min.Y, bb.Min.Z], [bb.Max.X, bb.Max.Y, bb.Max.Z]);
        var request = Request(from, to, width, height, check: [from.Point, to.Point]);
        var answer = Route(request, self);
        return answer.Certified.Concat(answer.Advisory).FirstOrDefault();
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

    /// <summary>The route's own recorded members (DraftIdentity), never anything chosen by its Comments tag.</summary>
    internal static IReadOnlyList<SubjectExclusion> Self(Document doc, IEnumerable<Element> members) =>
        members.Select(e => Subject(doc, e)).ToArray();

    internal static SubjectExclusion SubjectOf(Document doc, Element e) => Subject(doc, e);

    private static SubjectExclusion Subject(Document doc, Element e) {
        var key = PeDocumentIdentity.KeyOf(doc).Value;
        return new SubjectExclusion(key, new Pe.Shared.RevitData.Space.Placement(key, null), e.UniqueId);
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
