using Pe.Shared.RevitData.Placement;
using Pe.Shared.RevitData.Space;
using Pe.Space.Routing;

namespace Pe.Revit.Placement;

// Engine: intent -> Pe.Space routes -> PathDtos. CorridorRouter is the only clearance owner: it searches and
// verifies every candidate over one shared acquisition of every element and link in the corridor. The trunk is
// routed first; each branch then leaves the trunk's planned face (a keep-out it names as its connection, Trap 2)
// and is searched all the way to its real end at the terminal. That terminal (Clearance.Mating) stays an obstacle for
// every searched run and bend; only the final approach onto its connector may meet it, and only behind the connector
// face itself (Mating carries the real connector origin; a near-connect end stops Draft.Setback short of it).
// Only CLEAR routes are drafted.
// Report: the route-grammar voice (per-path verdicts with named blockers, ENDPOINT gaps, VERDICT).
internal static class Engine
{
    // Throws a named-blocker refusal when the trunk has no CLEAR route.
    public static SolveDto Solve(Document doc, Intent it, Action<string> Say)
    {
        double lvlZ = it.Level.ProjectElevation; // internal-origin frame (matches geometry); see DuctPlacer.Scout
        double zTrunk = lvlZ + it.TrunkElevFt;
        Say($"SOLVE '{it.Name}' level={it.Level.Name} sys={it.System.Name} trunk {it.TrunkWFt * 12:F0}x{it.TrunkHFt * 12:F0}in z={zTrunk:F2} ({it.TrunkElevFt:F2} above level); branches {it.BranchDiaFt * 12:F0}in-dia");

        var terms = new List<(long id, Connector c, bool occupied)>();
        foreach (var tid in it.Terminals)
        {
            var fi = doc.GetElement(tid.ToElementId()) as FamilyInstance;
            var c = fi == null ? null : Draft.TerminalConnector(fi);
            if (c == null) { Say($"WARN terminal {tid}: not found / no HVAC connector — skipped"); continue; }
            var sysName = c.DuctSystemType.ToString();
            if (!it.System.Name.Replace(" ", "").Contains(sysName, StringComparison.OrdinalIgnoreCase))
                Say($"WARN terminal {tid}: connector is {sysName}, intent is {it.System.Name}");
            terms.Add((tid, c, c.IsConnected));
        }

        double[] from = [it.FromX, it.FromY, zTrunk], to = [it.ToX, it.ToY, zTrunk];
        if (Math.Abs(from[0] - to[0]) < 1e-6 && Math.Abs(from[1] - to[1]) < 1e-6)
            throw new PlacementRefusedException("SOLVE FAILED: trunk.from and trunk.to are the same point.");
        double trunkSize = Math.Max(it.TrunkWFt, it.TrunkHFt);
        var space = new Clearance(doc, new[] { from, to }.Concat(terms.Select(t => Xyz(t.c.Origin))),
            Math.Max(trunkSize, it.BranchDiaFt), it.ClearanceFt, it.GridFt, it.KeepOut, it.KeepOutNames);

        var axis = Clearance.Axis(from, to);
        var trunkRequest = space.Request(Clearance.Free(from, axis), Clearance.Free(to, axis.Select(v => -v).ToArray()),
            it.TrunkWFt, it.TrunkHFt);
        var trunk = space.Route(trunkRequest, []);
        var route = trunk.Certified.FirstOrDefault(o => o.Polyline.Length - 2 <= it.MaxBends);
        if (route == null)
        {
            var why = Refusal(space, trunk, it.MaxBends);
            var best = trunk.Advisory.FirstOrDefault();
            var blocker = best != null ? space.Blocker(best) : null;
            var terminalSubjects = new HashSet<SubjectExclusion>(
                terms.Select(t => Clearance.SubjectOf(doc, t.c.Owner)));
            var failureKind = best?.Obstacle is { } obs && terminalSubjects.Contains(obs)
                ? PlacementFailureKind.TerminalLoop
                : best?.Verdict == RouteVerdict.Blocked
                    ? PlacementFailureKind.Collision
                    : PlacementFailureKind.UnresolvedCheck;
            Say("TRUNK REFUSED: " + why);
            // Holds for a caught refusal too: DuctPlacer.Solve owns the unit that deleted the old draft.
            throw new PlacementRefusedException(
                "SOLVE FAILED (this solve's unit rolled back; previous draft intact): " + why,
                failureKind: failureKind,
                blocker: blocker);
        }
        var dto = new SolveDto
        {
            SolvedAt = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss"),
            IntentName = it.Name,
            Source = "intent",
            LevelId = it.Level.Id.Value(),
            LevelElev = lvlZ,
            SystemTypeId = it.System.Id.Value(),
            GridFt = it.GridFt,
            ClearanceIn = it.ClearanceFt * 12,
            KeepOut = it.KeepOut.ToList(),
            KeepOutNames = it.KeepOutNames.ToList(),
            FromElementId = it.FromElementId,
            ToElementId = it.ToElementId,
        };
        dto.Paths.Add(new PathDto
        {
            Key = "trunk", Kind = "trunk", DuctTypeId = it.TrunkType.Id.Value(), Shape = "rect",
            WidthIn = it.TrunkWFt * 12, HeightIn = it.TrunkHFt * 12, ZFt = zTrunk,
            Points3 = route.Polyline.ToList(), LengthFt = route.LengthFt, Bends = route.Polyline.Length - 2,
            Verdict = "CLEAR",
        });
        Say($"TRUNK CLEAR: len {route.LengthFt:F1} ft, {route.Polyline.Length - 2} bends; acquisition {trunk.AcquisitionMs:F0} ms, {trunk.Evidence.Acquisition.Count} elements read");

        var bodies = new CorridorRouter(trunkRequest).Envelope(route.Polyline);
        // Accepted sibling branches are planned bodies for every branch after them, never self (Clearance.Check).
        var siblings = new List<double[]>();
        var routeTerminals = new HashSet<SubjectExclusion>(
            terms.Select(t => Clearance.SubjectOf(doc, t.c.Owner)));
        foreach (var t in terms)
        {
            if (Clearance.TerminalAxis(t.c) is not { } outward) { Say($"BRANCH {t.id} REFUSED: terminal connector is not axis-aligned — skipped"); continue; }
            if (TakeoffOn(route.Polyline, t.c.Origin, 2 * trunkSize + it.BranchDiaFt + it.ClearanceFt) is not { } tap
                || space.Tap(bodies, tap.Centre, tap.Out) is not { } port)
            { Say($"BRANCH {t.id} REFUSED: no level trunk run is long enough for a takeoff clear of its elbows — skipped"); continue; }
            // The draft starts on the trunk centreline (conversion emits the tap) and ends at the connector, or
            // Draft.Setback short of it for an occupied terminal or connect=false. The search reaches that exact end.
            var o = t.c.Origin;
            var near = t.occupied || !it.Connect ? Draft.Setback : 0;
            double[] finish = [o.X + outward[0] * near, o.Y + outward[1] * near, o.Z + outward[2] * near];
            var branchRequest = space.Request(port.Port, Clearance.Free(finish, outward),
                it.BranchDiaFt, it.BranchDiaFt, [..port.Planned, ..siblings]);
            var answer = space.Route(branchRequest, [], Clearance.Mating(doc, t.c));
            var leg = answer.Certified.FirstOrDefault(o => o.Polyline.Length - 2 <= it.MaxBends);
            if (leg == null)
            {
                var best = answer.Advisory.FirstOrDefault();
                if (best?.Obstacle is { } obs && routeTerminals.Contains(obs))
                {
                    dto.IncompleteFailureKind = PlacementFailureKind.TerminalLoop;
                    dto.IncompleteBlocker = space.Blocker(best);
                }
                else if (dto.IncompleteFailureKind == PlacementFailureKind.None && best?.Verdict == RouteVerdict.Blocked)
                {
                    dto.IncompleteFailureKind = PlacementFailureKind.Collision;
                    dto.IncompleteBlocker = space.Blocker(best);
                }
                Say($"BRANCH {t.id} REFUSED: {Refusal(space, answer, it.MaxBends)} — skipped (edit constraints and re-solve)");
                continue;
            }
            siblings.AddRange(new CorridorRouter(branchRequest).Envelope(leg.Polyline).Select(b => b.Box));
            var points = Simplify(new[] { tap.Centre }.Concat(leg.Polyline).Append(finish));
            var p = new PathDto
            {
                Key = t.id.ToString(), Kind = "branch", DuctTypeId = it.BranchType.Id.Value(), Shape = "round",
                DiaIn = it.BranchDiaFt * 12, ZFt = tap.Centre[2], Points3 = points,
                LengthFt = points.Zip(points.Skip(1), (a, b) => Distance(a, b)).Sum(), Bends = points.Count - 2,
                TerminalId = t.id, ConnectorId = t.c.Id, Occupied = t.occupied, Connect = it.Connect,
                Conn = Xyz(o), Verdict = "CLEAR",
                TerminalStatus = !it.Connect ? "connect=false (drop ends near terminal)"
                    : t.occupied ? $"terminal already connected -> near-connect ({near * 12:F1} in short)"
                    : "terminal free -> will connect at commit",
            };
            dto.Paths.Add(p);
            Say($"BRANCH {t.id} CLEAR: len {p.LengthFt:F1} ft, {p.Bends} bends; {p.TerminalStatus}");
        }
        if (!dto.Paths.Where(p => p.Kind == "branch").Select(p => p.TerminalId).SequenceEqual(it.Terminals))
            dto.Incomplete = "A requested terminal branch is missing. Resolve the skipped or refused branch and re-solve.";
        return dto;
    }

    private static string Refusal(Clearance space, RouteAnswer answer, int maxBends)
    {
        if (answer.Certified.Count > 0)
            return $"every CLEAR route needs more than maxBends {maxBends} bends — raise maxBends or move endpoints";
        if (answer.Advisory.FirstOrDefault() is not { } best)
            return answer.Refusal ?? "no route found";
        var blocker = space.Blocker(best);
        return $"{Report.Word(best.Verdict)}: {best.Reason}{(blocker != null ? $" — blocker {blocker}" : "")}. Cheapest levers: trunk.elevationFt, a keepOut, endpoints, then clearanceIn.";
    }

    // The point on a level trunk run nearest the terminal in plan, kept `margin` from both run ends, and the
    // horizontal outward axis toward the terminal.
    static (double[] Centre, double[] Out)? TakeoffOn(double[][] trunk, XYZ terminal, double margin)
    {
        (double[] Centre, double[] Out)? best = null;
        double bestDistance = double.MaxValue;
        for (int k = 1; k < trunk.Length; k++)
        {
            double[] a = trunk[k - 1], b = trunk[k];
            if (a[2] != b[2]) continue;
            int run = a[0] != b[0] ? 0 : 1, across = 1 - run;
            double lo = Math.Min(a[run], b[run]) + margin, hi = Math.Max(a[run], b[run]) - margin;
            if (lo > hi) continue;
            var t = run == 0 ? terminal.X : terminal.Y;
            var centre = a.ToArray();
            centre[run] = Math.Max(lo, Math.Min(hi, t));
            var side = (across == 0 ? terminal.X : terminal.Y) - a[across];
            var outward = new double[3];
            outward[across] = side < 0 ? -1 : 1;
            var d = Math.Sqrt(Math.Pow(terminal.X - centre[0], 2) + Math.Pow(terminal.Y - centre[1], 2));
            if (d < bestDistance) { bestDistance = d; best = (centre, outward); }
        }
        return best;
    }

    // Drop repeated points and merge collinear runs so every drafted piece meets the next at a real bend.
    static List<double[]> Simplify(IEnumerable<double[]> points)
    {
        var result = new List<double[]>();
        foreach (var p in points)
        {
            if (result.Count > 0 && Distance(result[^1], p) < 1e-9) continue;
            if (result.Count >= 2)
            {
                var a = result[^2]; var b = result[^1];
                double[] u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], v = [p[0] - b[0], p[1] - b[1], p[2] - b[2]];
                var cross = Math.Abs(u[1] * v[2] - u[2] * v[1]) + Math.Abs(u[2] * v[0] - u[0] * v[2]) + Math.Abs(u[0] * v[1] - u[1] * v[0]);
                if (cross < 1e-12 && u[0] * v[0] + u[1] * v[1] + u[2] * v[2] > 0) result.RemoveAt(result.Count - 1);
            }
            result.Add(p);
        }
        return result;
    }

    static double Distance(double[] a, double[] b) =>
        Math.Sqrt(Math.Pow(b[0] - a[0], 2) + Math.Pow(b[1] - a[1], 2) + Math.Pow(b[2] - a[2], 2));

    static double[] Xyz(XYZ p) => [p.X, p.Y, p.Z];

    public static double DistToPolyline(List<double[]> wp, double x, double y)
    {
        double best = double.MaxValue;
        for (int k = 1; k < wp.Count; k++)
        {
            double ax = wp[k - 1][0], ay = wp[k - 1][1], bx = wp[k][0], by = wp[k][1];
            double vx = bx - ax, vy = by - ay;
            double len2 = vx * vx + vy * vy;
            double t = len2 < 1e-12 ? 0 : Math.Max(0, Math.Min(1, ((x - ax) * vx + (y - ay) * vy) / len2));
            double dx = x - (ax + t * vx), dy = y - (ay + t * vy);
            best = Math.Min(best, Math.Sqrt(dx * dx + dy * dy));
        }
        return best;
    }
}

// ---------- the feedback voice: Space verdicts per path, endpoint honesty, VERDICT ----------
internal static class Report
{
    public static string Word(RouteVerdict v) => v switch
    {
        RouteVerdict.Clear => "CLEAR", RouteVerdict.Blocked => "BLOCKED", _ => "UNKNOWN",
    };

    // Records each verdict on its path and prints one line per path.
    public static void Apply(IReadOnlyList<Checked> results, Action<string> Say)
    {
        foreach (var r in results)
        {
            var p = r.Path;
            p.Verdict = Word(r.Verdict); p.Reason = r.Reason; p.Blocker = r.Blocker;
            string size = p.Shape == "rect" ? $"rect {p.WidthIn:F0}x{p.HeightIn:F0}in" : $"rnd {p.DiaIn:F0}in";
            Say($"{(p.Kind == "trunk" ? "T" : "B")} {p.Key} {size} | {p.LengthFt:F1} ft | {p.Bends} bends | {p.Verdict}"
                + (r.Reason != null ? $": {r.Reason}" : "") + (r.Blocker != null ? $" — blocker {r.Blocker}" : ""));
        }
    }

    // Endpoint honesty: when trunk.from/to was declared as {"element": id}, measure the gap from
    // the trunk's path end to that element's nearest physical connector. A run that floats 18 ft
    // above its fan while every clearance line reads clean is NOT done — say so, with the fix.
    public static void EndpointGaps(Document doc, SolveDto s, Action<string> Say)
    {
        var trunk = s.Paths.FirstOrDefault(p => p.Kind == "trunk");
        if (trunk == null) return;
        List<double[]> pts;
        if (trunk.Points3 != null && trunk.Points3.Count > 0) pts = trunk.Points3;
        else if (trunk.Points != null && trunk.Points.Count > 0)
            pts = trunk.Points.Select(p => new[] { p[0], p[1], trunk.ZFt }).ToList();
        else return;
        Check(doc, s, "trunk.from", s.FromElementId, pts[0], Say);
        Check(doc, s, "trunk.to", s.ToElementId, pts[pts.Count - 1], Say);
    }

    static void Check(Document doc, SolveDto s, string which, long? idv, double[] end, Action<string> Say)
    {
        if (idv == null) return;
        var el = doc.GetElement(idv.Value.ToElementId());
        if (el == null) { Say($"ENDPOINT {which} -> #{idv}: element no longer in model"); return; }
        ConnectorManager cm = (el as FamilyInstance)?.MEPModel?.ConnectorManager ?? (el as MEPCurve)?.ConnectorManager;
        var ep = new XYZ(end[0], end[1], end[2]);
        var conns = cm?.Connectors.Cast<Connector>()
            .Where(c => c.ConnectorType == ConnectorType.End || c.ConnectorType == ConnectorType.Curve)
            .Where(c => { try { return c.Domain == Domain.DomainHvac; } catch { return false; } })
            .OrderBy(c => c.Origin.DistanceTo(ep)).ToList();
        if (conns == null || conns.Count == 0)
        {
            var bb = el.get_BoundingBox(null);
            double d0 = bb == null ? double.NaN : Math.Max(0, Math.Max(Math.Max(bb.Min.X - ep.X, ep.X - bb.Max.X), Math.Max(Math.Max(bb.Min.Y - ep.Y, ep.Y - bb.Max.Y), Math.Max(bb.Min.Z - ep.Z, ep.Z - bb.Max.Z))));
            Say($"ENDPOINT {which} -> #{idv} ({el.Name}): no MEP connectors; bbox gap {(double.IsNaN(d0) ? "?" : d0.ToString("F1"))} ft");
            return;
        }
        var best = conns.FirstOrDefault(c => !c.IsConnected) ?? conns[0];
        double gap = best.Origin.DistanceTo(ep);
        double dz = best.Origin.Z - ep.Z;
        if (gap <= 0.5)
        {
            Say($"ENDPOINT {which} -> #{idv} ({el.Name}): gap {gap * 12:F1} in{(best.IsConnected ? " (connector already connected)" : "")} — OK (stub range)");
            return;
        }
        double connElev = best.Origin.Z - s.LevelElev;
        Say($"ENDPOINT GAP {which} -> #{idv} ({el.Name}): path end ({ep.X:F1},{ep.Y:F1},{ep.Z:F2}) vs connector ({best.Origin.X:F1},{best.Origin.Y:F1},{best.Origin.Z:F2}) — gap {gap:F1} ft ({Math.Abs(dz):F1} vertical). NOT reaching the declared element; this is unfinished routing, not a stub.");
        Say($"  fix: trunk.elevationFt={connElev:F2} to run at the connector's z, or — after Commit() + Keep() on this run — close the vertical with Verbs().StartAt({best.Origin.X:F1},{best.Origin.Y:F1}).RiseTo({end[2] - s.LevelElev:F2}) then Toward the run (Keep first: any Solve or Verbs commit replaces the un-kept recorded increment).");
    }

    public static string Verdict(SolveDto s, bool committed)
    {
        if (s.Incomplete != null) return "VERDICT: incomplete. " + s.Incomplete;
        var open = s.Paths.Where(p => p.Verdict != "CLEAR").ToList();
        if (open.Count == 0)
            return committed
                ? "VERDICT: clear. Export evidence via ExportPlan()/ExportIso() and hand back."
                : "VERDICT: clear to commit — call Commit(). Review the draft first via ExportPlan().";
        return $"VERDICT: resolve {open.Count(p => p.Verdict == "BLOCKED")} BLOCKED / {open.Count(p => p.Verdict != "BLOCKED")} UNKNOWN path(s) — read each reason and blocker. Cheapest order: trunk.elevationFt, then a keepOut, then endpoints, then clearanceIn.";
    }
}
