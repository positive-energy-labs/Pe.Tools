namespace Pe.Revit.Space;

/// <summary>A duct connector: origin and unit outward normal in host feet, plus the straight run kept before any bend.</summary>
public sealed record PortPose(double X, double Y, double Z, double Nx, double Ny, double Nz, double LeadFt = 1.0);

/// <summary>Outside duct size in feet. Round ducts are swept as their bounding square.</summary>
public sealed record DuctProfile(double WidthFt, double HeightFt, bool IsRound = false);

/// <summary>What to route: a corridor box, two ports, a profile and the search knobs.</summary>
public sealed record RouteRequest(
    Aabb Corridor,
    PortPose From,
    PortPose To,
    DuctProfile Profile,
    double ClearanceFt = 0.167,
    double VoxelSizeFt = 0.25,
    int MaxOptions = 4,
    bool Allow45 = true,
    IReadOnlyList<Aabb>? KeepOuts = null,
    IReadOnlyList<double[]>? Waypoints = null,
    int MaxRefinementRounds = 3
);

/// <summary>
///     One candidate route. <see cref="Verdict" /> is the worst SweepCore segment verdict (HIT, NEAR, UNKNOWN, CLEAR):
///     only exact triangles certify CLEAR, and incomplete coverage stays UNKNOWN.
/// </summary>
public sealed record RouteOption(
    string Label,
    IReadOnlyList<double[]> Polyline,
    double LengthFt,
    int BendCount,
    int ElevationChanges,
    double? MinClearanceFt,
    string Verdict,
    string? ClearanceReason,
    IReadOnlyList<SweepSegment> CertifiedSegments,
    double Score
);

/// <summary>Options best first, with timings. <see cref="ActiveVoxels" /> counts the grid's voxels.</summary>
public sealed record RouteResult(
    IReadOnlyList<RouteOption> Options,
    double GridBuildMs,
    double SearchMs,
    double CertifyMs,
    int RefinementRounds,
    int ActiveVoxels,
    CostToGoalField? SteerField
);

/// <summary>
///     3D duct router over a corridor: a voxel free-space grid finds candidates fast, a cost-to-goal field steers them
///     and serves as the A* heuristic, and <c>Verbs.SweepCore</c> on the exact triangles certifies every option. A
///     NEAR or HIT witness is injected into the grid as a blocked box and the option re-solved.
/// </summary>
internal static class CorridorRouter {
    private const double DiversityRadiusFt = 3.0, DiversityWeight = 1.5, BandWeight = 1.0, DuplicateFt = 1.0;
    private const int MaxExpansions = 4_000_000;

    // ponytail: weighted A*. The field heuristic is exact except for bends, and a duck under a beam carries ~14 ft of
    // bend cost it cannot see, so plain A* floods the room. Routes cost at most 1.25x optimal; drop to 1 if that bites.
    private const double HeuristicWeight = 1.25;

    private sealed record Variant(string Label, bool AvoidPrior, int Band);

    // Option 1 balanced; 2 avoids option 1's bay; 3 and 4 prefer the high and low elevation bands; the rest are
    // fallbacks when a variant duplicates an earlier option.
    private static readonly Variant[] Variants = [
        new("balanced", false, 0), new("alternate", true, 0), new("high", false, 1), new("low", false, -1),
        new("high-alternate", true, 1), new("low-alternate", true, -1),
    ];

    public static RouteResult Solve(
        IReadOnlyList<Verbs.ManagedSource> sources,
        SpatialEvidence evidence,
        RouteRequest request,
        Filter? filter = null
    ) {
        filter ??= Filter.Default;
        if (request.MaxOptions < 1) throw new ArgumentOutOfRangeException(nameof(request), "MaxOptions must be at least 1.");
        var sw = System.Diagnostics.Stopwatch.StartNew();
        var fromLead = RouteMoves.Lead(request.From);
        var toLead = RouteMoves.Lead(request.To);
        var grid = FreeSpaceGrid.Build(sources, filter, request.Corridor, request.VoxelSizeFt, request.Profile,
            request.ClearanceFt, request.KeepOuts, (fromLead[0], fromLead[1], fromLead[2]), (toLead[0], toLead[1], toLead[2]));
        var gridMs = sw.Elapsed.TotalMilliseconds;
        double searchMs = 0, certifyMs = 0;
        var rounds = 0;

        sw.Restart();
        var field = new CostToGoalField(grid, request.To, request.Allow45);
        searchMs += sw.Elapsed.TotalMilliseconds;

        var options = new List<(RouteOption Option, List<int> Cells)>();
        var startDir = RouteMoves.DirOf(request.From.Nx, request.From.Ny, request.From.Nz, request.Allow45);
        var arriveDir = RouteMoves.DirOf(-request.To.Nx, -request.To.Ny, -request.To.Nz, request.Allow45);

        foreach (var variant in Variants) {
            if (options.Count >= request.MaxOptions) break;
            sw.Restart();
            var stops = Stops(grid, field, request);
            var penalty = stops is null ? null : Penalty(grid, variant, options.Select(o => o.Cells).ToList());
            // A penalized variant gets its own field so the heuristic stays exact; without it A* floods the corridor.
            var heuristic = stops is null ? null : penalty is null ? field.GoalDistance : field.Build(field.GoalCell, penalty);
            searchMs += sw.Elapsed.TotalMilliseconds;
            if (stops is null) break;
            for (var round = 0; ; round++) {
                sw.Restart();
                var cells = Chain(grid, heuristic!, stops, startDir, arriveDir, penalty, request.Allow45);
                searchMs += sw.Elapsed.TotalMilliseconds;
                if (cells is null) break;

                var polyline = Assemble(grid, request, cells);
                sw.Restart();
                var answer = Verbs.SweepCore(sources, evidence, polyline.Select(p => (p[0], p[1], p[2])).ToArray(),
                    request.Profile.WidthFt, request.Profile.HeightFt, request.ClearanceFt, filter);
                certifyMs += sw.Elapsed.TotalMilliseconds;

                var bad = answer.Segments.Where(s => s.Verdict is "HIT" or "NEAR").ToList();
                if (bad.Count > 0 && round < request.MaxRefinementRounds && Inject(grid, bad)) {
                    rounds++;
                    continue;
                }

                var option = Describe(variant.Label, polyline, answer.Segments);
                if (!options.Any(o => Separation(o.Option.Polyline, polyline) < Math.Max(DuplicateFt, 2 * grid.Hx)))
                    options.Add((option, cells));
                break;
            }
        }

        if (!field.IsCurrent) {
            sw.Restart();
            field = new CostToGoalField(grid, request.To, request.Allow45);
            searchMs += sw.Elapsed.TotalMilliseconds;
        }

        var ordered = options.Select(o => o.Option)
            .OrderBy(o => Rank(o.Verdict)).ThenBy(o => o.Score).ToList();
        return new RouteResult(ordered, Math.Round(gridMs, 3), Math.Round(searchMs, 3), Math.Round(certifyMs, 3), rounds,
            grid.Cells, field);
    }

    private static int Rank(string verdict) => verdict switch { "CLEAR" => 0, "UNKNOWN" => 1, "NEAR" => 2, _ => 3 };

    private static List<int>? Stops(FreeSpaceGrid grid, CostToGoalField field, RouteRequest request) {
        var start = RouteMoves.PortCell(grid, request.From);
        if (start < 0 || field.GoalCell < 0) return null;
        var stops = new List<int> { start };
        foreach (var w in request.Waypoints ?? []) {
            var c = grid.Nearest(w[0], w[1], w[2], i => grid.Fit[i] != 0);
            if (c < 0) return null;
            stops.Add(c);
        }

        stops.Add(field.GoalCell);
        return stops;
    }

    /// <summary>Extra cost per foot of travel through each voxel for this variant, or null for none.</summary>
    private static float[]? Penalty(FreeSpaceGrid g, Variant v, List<List<int>> prior) {
        var avoid = v.AvoidPrior && prior.Count > 0;
        if (!avoid && v.Band == 0) return null;
        var p = new float[g.Cells];
        if (avoid) {
            var near = new byte[g.Cells];
            foreach (var c in prior.SelectMany(x => x)) near[c] = 1;
            Dilate(g, near, (int)Math.Ceiling(DiversityRadiusFt / g.Hx), (int)Math.Ceiling(DiversityRadiusFt / g.Hy),
                (int)Math.Ceiling(DiversityRadiusFt / g.Hz));
            for (var i = 0; i < p.Length; i++) p[i] += near[i] * (float)DiversityWeight;
        }

        if (v.Band != 0) {
            for (var i = 0; i < p.Length; i++) {
                g.Coordinates(i, out _, out _, out var iz);
                var up = g.Nz > 1 ? iz / (double)(g.Nz - 1) : 0.5;
                p[i] += (float)(BandWeight * (v.Band > 0 ? 1 - up : up));
            }
        }

        return p;
    }

    /// <summary>Separable box dilation of a 0/1 mask by (rx, ry, rz) voxels.</summary>
    private static void Dilate(FreeSpaceGrid g, byte[] mask, int rx, int ry, int rz) {
        var line = new byte[Math.Max(g.Nx, Math.Max(g.Ny, g.Nz))];
        for (var iz = 0; iz < g.Nz; iz++)
        for (var iy = 0; iy < g.Ny; iy++)
            Line(g.Index(0, iy, iz), 1, g.Nx, rx);
        for (var iz = 0; iz < g.Nz; iz++)
        for (var ix = 0; ix < g.Nx; ix++)
            Line(g.Index(ix, 0, iz), g.Nx, g.Ny, ry);
        for (var iy = 0; iy < g.Ny; iy++)
        for (var ix = 0; ix < g.Nx; ix++)
            Line(g.Index(ix, iy, 0), g.Nx * g.Ny, g.Nz, rz);
        return;

        void Line(int start, int stride, int n, int r) {
            var last = int.MinValue / 2;
            for (var i = 0; i < n; i++) {
                if (mask[start + i * stride] != 0) last = i;
                line[i] = (byte)(i - last <= r ? 1 : 0);
            }

            last = int.MaxValue / 2;
            for (var i = n - 1; i >= 0; i--) {
                if (mask[start + i * stride] != 0) last = i;
                if (last - i <= r) line[i] = 1;
            }

            for (var i = 0; i < n; i++) mask[start + i * stride] = line[i];
        }
    }

    private static List<int>? Chain(FreeSpaceGrid g, float[] goalField, List<int> stops, int startDir, int arriveDir,
        float[]? penalty, bool allow45) {
        var cells = new List<int> { stops[0] };
        var dir = startDir;
        for (var i = 0; i + 1 < stops.Count; i++) {
            var last = i + 2 == stops.Count;
            var leg = AStar(g, last ? goalField : null, stops[i], dir, stops[i + 1], last ? arriveDir : RouteMoves.None,
                penalty, allow45, out dir);
            if (leg is null) return null;
            cells.AddRange(leg.Skip(1));
        }

        return cells;
    }

    /// <summary>
    ///     A* over (voxel, heading) states. Bends and elevation changes cost extra; the goal field (cost without bends or
    ///     penalties) is an admissible heuristic even after refinement blocks more voxels, since blocking only raises costs.
    /// </summary>
    private static List<int>? AStar(FreeSpaceGrid g, float[]? goalField, int start, int startDir, int goal, int arriveDir,
        float[]? penalty, bool allow45, out int endDir) {
        endDir = startDir;
        g.Coordinates(goal, out var gx, out var gy, out var gz);
        double H(int c) {
            if (goalField is not null) return goalField[c];
            g.Coordinates(c, out var x, out var y, out var z);
            double dx = (x - gx) * g.Hx, dy = (y - gy) * g.Hy, dz = (z - gz) * g.Hz;
            return Math.Sqrt(dx * dx + dy * dy) + Math.Abs(dz) * RouteMoves.VerticalFactor;
        }

        if (double.IsPositiveInfinity(H(start))) return null;
        const int S = RouteMoves.Count + 1;
        // One table per state: best cost so far and parent state; a state is closed once popped at its best cost.
        var states = new Dictionary<int, (double G, int Parent, bool Closed)>();
        var heap = new MinHeap(4096);
        var s0 = start * S + startDir;
        states[s0] = (0, -1, false);
        heap.Push(s0, HeuristicWeight * H(start));
        var expansions = 0;
        while (heap.TryPop(out var s, out _)) {
            var cur = states[s];
            if (cur.Closed) continue;
            states[s] = cur with { Closed = true };
            int c = s / S, pd = s % S;
            if (c == goal) {
                endDir = pd;
                var path = new List<int>();
                for (var k = s; k >= 0; k = states[k].Parent) path.Add(k / S);
                path.Reverse();
                return path;
            }

            if (++expansions > MaxExpansions) return null;
            g.Coordinates(c, out var ix, out var iy, out var iz);
            for (var d = 0; d < RouteMoves.Count; d++) {
                if (!RouteMoves.Allowed(d, allow45)) continue;
                var turn = RouteMoves.Turn(pd, d);
                if (double.IsPositiveInfinity(turn)) continue;
                var n = RouteMoves.Step(g, ix, iy, iz, d);
                if (n < 0) continue;
                var h = H(n);
                if (double.IsPositiveInfinity(h)) continue;
                var step = RouteMoves.StepCost(g, c, n, d);
                if (penalty is not null) step += RouteMoves.Length(g, d) * 0.5 * (penalty[c] + penalty[n]);
                if (n == goal) {
                    var arrive = RouteMoves.Turn(d, arriveDir);
                    if (double.IsPositiveInfinity(arrive)) continue;
                    step += arrive;
                }

                var ns = n * S + d;
                var gn = cur.G + turn + step;
                if (states.TryGetValue(ns, out var old) && (old.Closed || old.G <= gn)) continue;
                states[ns] = (gn, s, false);
                heap.Push(ns, gn + HeuristicWeight * h);
            }
        }

        return null;
    }

    private static List<double[]> Assemble(FreeSpaceGrid g, RouteRequest r, List<int> cells) {
        var pts = new List<double[]> { new[] { r.From.X, r.From.Y, r.From.Z }, RouteMoves.Lead(r.From) };
        pts.AddRange(cells.Select(g.Center));
        pts.Add(RouteMoves.Lead(r.To));
        pts.Add([r.To.X, r.To.Y, r.To.Z]);
        return RouteMoves.Simplify(pts);
    }

    /// <summary>Block a voxel-sized box around every NEAR/HIT witness point. False when nothing new was blocked.</summary>
    private static bool Inject(FreeSpaceGrid g, List<SweepSegment> bad) {
        var before = g.Version;
        var points = bad.SelectMany(s => (s.Witnesses ?? []).Where(w => w.Relation is "HIT" or "NEAR" or "INSIDE")
                .Select(w => w.ClosestPoint).Append(s.ClosestPoint))
            .Where(p => p is { Length: 3 });
        foreach (var p in points)
            g.Block(new Aabb(p![0] - g.Hx, p[1] - g.Hy, p[2] - g.Hz, p[0] + g.Hx, p[1] + g.Hy, p[2] + g.Hz));
        if (g.Version == before) return false;
        g.Refresh();
        return true;
    }

    private static RouteOption Describe(string label, List<double[]> pts, IReadOnlyList<SweepSegment> segments) {
        double length = 0, vertical = 0, bendCost = 0;
        var risers = 0;
        for (var i = 0; i + 1 < pts.Count; i++) {
            var seg = RouteMoves.Dist(pts[i], pts[i + 1]);
            length += seg;
            var dz = Math.Abs(pts[i + 1][2] - pts[i][2]);
            vertical += dz;
            if (dz > 1e-6) risers++;
            if (i == 0) continue;
            var cos = Dot(pts[i - 1], pts[i], pts[i + 1]);
            var verticalTurn = Math.Abs(pts[i][2] - pts[i - 1][2]) > 1e-6 != dz > 1e-6;
            bendCost += cos > 0.6 ? RouteMoves.Bend45Ft : RouteMoves.Bend90Ft;
            if (verticalTurn) bendCost += RouteMoves.ElevationChangeFt;
        }

        var worst = segments.OrderByDescending(s => Rank(s.Verdict)).FirstOrDefault();
        var clearances = segments.Select(s => s.MinClearanceFt).ToList();
        return new RouteOption(
            label,
            pts.Select(p => p.Select(v => Math.Round(v, 6)).ToArray()).ToArray(),
            Math.Round(length, 4),
            Math.Max(0, pts.Count - 2),
            risers,
            clearances.Count > 0 && clearances.All(c => c.HasValue) ? clearances.Min() : null,
            worst?.Verdict ?? "UNKNOWN",
            worst?.ClearanceReason,
            segments,
            Math.Round(length + vertical * (RouteMoves.VerticalFactor - 1) + bendCost, 4));
    }

    private static double Dot(double[] a, double[] b, double[] c) {
        double ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
        double vx = c[0] - b[0], vy = c[1] - b[1], vz = c[2] - b[2];
        return (ux * vx + uy * vy + uz * vz) / Math.Sqrt((ux * ux + uy * uy + uz * uz) * (vx * vx + vy * vy + vz * vz));
    }

    /// <summary>Symmetric Hausdorff distance between two polylines, sampled every half foot.</summary>
    internal static double Separation(IReadOnlyList<double[]> a, IReadOnlyList<double[]> b) =>
        Math.Max(Directed(a, b), Directed(b, a));

    private static double Directed(IReadOnlyList<double[]> a, IReadOnlyList<double[]> b) {
        var worst = 0.0;
        for (var i = 0; i + 1 < a.Count; i++) {
            var n = Math.Max(1, (int)Math.Ceiling(RouteMoves.Dist(a[i], a[i + 1]) / 0.5));
            for (var k = 0; k <= n; k++) {
                var t = k / (double)n;
                double[] p = [a[i][0] + (a[i + 1][0] - a[i][0]) * t, a[i][1] + (a[i + 1][1] - a[i][1]) * t, a[i][2] + (a[i + 1][2] - a[i][2]) * t];
                var nearest = double.MaxValue;
                for (var j = 0; j + 1 < b.Count; j++) nearest = Math.Min(nearest, PointSegment(p, b[j], b[j + 1]));
                worst = Math.Max(worst, nearest);
            }
        }

        return worst;
    }

    private static double PointSegment(double[] p, double[] a, double[] b) {
        double vx = b[0] - a[0], vy = b[1] - a[1], vz = b[2] - a[2];
        var len2 = vx * vx + vy * vy + vz * vz;
        var t = len2 <= 0 ? 0 : Math.Max(0, Math.Min(1, ((p[0] - a[0]) * vx + (p[1] - a[1]) * vy + (p[2] - a[2]) * vz) / len2));
        double[] q = [a[0] + vx * t, a[1] + vy * t, a[2] + vz * t];
        return RouteMoves.Dist(p, q);
    }
}
