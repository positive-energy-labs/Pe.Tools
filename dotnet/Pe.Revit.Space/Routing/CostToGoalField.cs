namespace Pe.Revit.Space;

/// <summary>
///     Backward Dijkstra fields over a <see cref="FreeSpaceGrid" />: the cost from every voxel to a root voxel under the
///     router's move rules (profile fit, elevation cost, soft clearance bonus). Once a field exists, steering a waypoint
///     is a greedy downhill trace that prefers to keep its heading, so a drag costs microseconds, not an A* search.
///     A steered route is search output only; certify it with <c>Verbs.SweepCore</c> before claiming CLEAR.
/// </summary>
public sealed class CostToGoalField {
    internal readonly FreeSpaceGrid Grid;
    private readonly bool _allow45;
    private readonly int _gridVersion;
    private readonly Dictionary<int, float[]> _fields = new();

    /// <summary>The goal port every steer ends at.</summary>
    public PortPose Goal { get; }

    /// <summary>Milliseconds the goal field took to build.</summary>
    public double BuildMs { get; }

    internal int GoalCell { get; }

    internal float[] GoalDistance => this._fields[this.GoalCell];

    /// <summary>False once the grid it was built on has had blocked boxes injected; rebuild before steering.</summary>
    public bool IsCurrent => this._gridVersion == this.Grid.Version;

    internal CostToGoalField(FreeSpaceGrid grid, PortPose goal, bool allow45) {
        this.Grid = grid;
        this.Goal = goal;
        this._allow45 = allow45;
        this._gridVersion = grid.Version;
        var sw = System.Diagnostics.Stopwatch.StartNew();
        this.GoalCell = RouteMoves.PortCell(grid, goal);
        if (this.GoalCell >= 0) this._fields[this.GoalCell] = this.Build(this.GoalCell);
        this.BuildMs = sw.Elapsed.TotalMilliseconds;
    }

    /// <summary>Route from a free point straight downhill to the goal port. Empty when the point cannot reach it.</summary>
    public IReadOnlyList<double[]> SteerFrom(double[] waypoint) {
        var start = this.Snap(waypoint);
        if (start < 0 || this.GoalCell < 0) return [];
        var cells = this.Leg(start, this.GoalCell);
        if (cells is null) return [];
        var pts = new List<double[]> { waypoint };
        pts.AddRange(cells.Select(this.Grid.Center));
        pts.Add(RouteMoves.Lead(this.Goal));
        pts.Add([this.Goal.X, this.Goal.Y, this.Goal.Z]);
        return RouteMoves.Simplify(pts);
    }

    /// <summary>
    ///     Route from a port through the waypoints to the goal. Each leg descends whichever end already has a field
    ///     (moves are symmetric, so a leg can be traced backwards and reversed), so dragging one waypoint between two
    ///     fixed ends rebuilds nothing. The first call with a new port or upstream waypoint builds that field once.
    /// </summary>
    public IReadOnlyList<double[]> SteerThrough(PortPose from, IReadOnlyList<double[]> waypoints) {
        var start = RouteMoves.PortCell(this.Grid, from);
        if (start < 0 || this.GoalCell < 0) return [];
        var stops = new List<int> { start };
        foreach (var w in waypoints) {
            var c = this.Snap(w);
            if (c < 0) return [];
            stops.Add(c);
        }

        stops.Add(this.GoalCell);
        var pts = new List<double[]> { new[] { from.X, from.Y, from.Z }, RouteMoves.Lead(from) };
        for (var i = 0; i + 1 < stops.Count; i++) {
            var leg = this.Leg(stops[i], stops[i + 1]);
            if (leg is null) return [];
            pts.AddRange((i == 0 ? leg : leg.Skip(1)).Select(this.Grid.Center));
        }

        pts.Add(RouteMoves.Lead(this.Goal));
        pts.Add([this.Goal.X, this.Goal.Y, this.Goal.Z]);
        return RouteMoves.Simplify(pts);
    }

    private int Snap(double[] p) {
        var goal = this.GoalDistance;
        return this.Grid.Nearest(p[0], p[1], p[2], c => this.Grid.Fit[c] != 0 && !float.IsPositiveInfinity(goal[c]));
    }

    private List<int>? Leg(int a, int b) {
        if (a == b) return [a];
        if (this._fields.TryGetValue(b, out var toB)) return this.Descend(toB, a);
        if (this._fields.TryGetValue(a, out var toA)) {
            var back = this.Descend(toA, b);
            back?.Reverse();
            return back;
        }

        // Root new fields at the earlier stop: the port and upstream waypoints stay put while a later one is dragged.
        var built = this.Build(a);
        this._fields[a] = built;
        var path = this.Descend(built, b);
        path?.Reverse();
        return path;
    }

    /// <summary>Greedy descent along the field, keeping the heading whenever it stays on an optimal path.</summary>
    private List<int>? Descend(float[] dist, int start) {
        if (float.IsPositiveInfinity(dist[start])) return null;
        var g = this.Grid;
        var path = new List<int> { start };
        var c = start;
        var heading = RouteMoves.None;
        while (dist[c] > 0) {
            g.Coordinates(c, out var ix, out var iy, out var iz);
            int best = -1, bestDir = -1;
            var bestVal = double.PositiveInfinity;
            var keep = double.PositiveInfinity;
            var keepCell = -1;
            for (var d = 0; d < RouteMoves.Count; d++) {
                if (!RouteMoves.Allowed(d, this._allow45)) continue;
                var n = RouteMoves.Step(g, ix, iy, iz, d);
                if (n < 0 || dist[n] >= dist[c]) continue;
                var val = dist[n] + RouteMoves.StepCost(g, c, n, d);
                if (val < bestVal) (bestVal, best, bestDir) = (val, n, d);
                if (d == heading) (keep, keepCell) = (val, n);
            }

            if (best < 0) return null;
            if (keepCell >= 0 && keep <= bestVal + 1e-4 + 1e-5 * dist[c]) (best, bestDir) = (keepCell, heading);
            path.Add(best);
            heading = bestDir;
            c = best;
        }

        return path;
    }

    /// <summary>Dijkstra from root; with a penalty, the same per-foot extra the A* variant pays, so it stays an exact heuristic.</summary>
    internal float[] Build(int root, float[]? penalty = null) {
        var g = this.Grid;
        var dist = new float[g.Cells];
        for (var i = 0; i < dist.Length; i++) dist[i] = float.PositiveInfinity;
        dist[root] = 0;
        var heap = new MinHeap(1024);
        heap.Push(root, 0);
        while (heap.TryPop(out var c, out var dc)) {
            if (dc > dist[c]) continue;
            g.Coordinates(c, out var ix, out var iy, out var iz);
            for (var d = 0; d < RouteMoves.Count; d++) {
                if (!RouteMoves.Allowed(d, this._allow45)) continue;
                var n = RouteMoves.Step(g, ix, iy, iz, d);
                if (n < 0) continue;
                var step = RouteMoves.StepCost(g, c, n, d);
                if (penalty is not null) step += RouteMoves.Length(g, d) * 0.5 * (penalty[c] + penalty[n]);
                var nd = (float)(dc + step);
                if (nd >= dist[n]) continue;
                dist[n] = nd;
                heap.Push(n, nd);
            }
        }

        return dist;
    }
}

/// <summary>The move set and cost rules shared by the field and the A* router, so the field is an admissible heuristic.</summary>
internal static class RouteMoves {
    public const int Count = 10, None = 10, Up = 8, Down = 9;
    public const double Bend45Ft = 0.75, Bend90Ft = 2.0, ElevationChangeFt = 1.5, VerticalFactor = 1.5;
    public const double SoftWeight = 0.6, SoftBandFt = 1.0;
    private static readonly int[] Dx = [1, 1, 0, -1, -1, -1, 0, 1, 0, 0];
    private static readonly int[] Dy = [0, 1, 1, 1, 0, -1, -1, -1, 0, 0];
    private static readonly int[] Dz = [0, 0, 0, 0, 0, 0, 0, 0, 1, -1];

    public static bool Allowed(int d, bool allow45) => allow45 || d >= Up || (d & 1) == 0;

    public static byte Class(int d) => d >= Up ? FreeSpaceGrid.FitVertical
        : (d & 1) == 1 ? FreeSpaceGrid.FitDiagonal
        : d is 0 or 4 ? FreeSpaceGrid.FitX : FreeSpaceGrid.FitY;

    /// <summary>The neighbour along d when both ends fit the profile in that orientation, else -1.</summary>
    public static int Step(FreeSpaceGrid g, int ix, int iy, int iz, int d) {
        int nx = ix + Dx[d], ny = iy + Dy[d], nz = iz + Dz[d];
        if (!g.InBounds(nx, ny, nz)) return -1;
        var cls = Class(d);
        var c = g.Index(ix, iy, iz);
        var n = g.Index(nx, ny, nz);
        return (g.Fit[c] & cls) != 0 && (g.Fit[n] & cls) != 0 ? n : -1;
    }

    public static double Length(FreeSpaceGrid g, int d) => d >= Up ? g.Hz
        : (d & 1) == 1 ? Math.Sqrt(g.Hx * g.Hx + g.Hy * g.Hy)
        : d is 0 or 4 ? g.Hx : g.Hy;

    /// <summary>Feet of travel, verticals weighted, plus a soft bonus for staying a band away from obstacles.</summary>
    public static double StepCost(FreeSpaceGrid g, int c, int n, int d) {
        var len = Length(g, d) * (d >= Up ? VerticalFactor : 1.0);
        return len * (1 + SoftWeight * 0.5 * (g.Soft[c] + g.Soft[n]));
    }

    /// <summary>0 a full band clear of the profile's fit radius, rising to 1 at it. Precomputed per voxel by the grid.</summary>
    public static float Soft(FreeSpaceGrid g, int c) {
        var fitRef = Math.Max(g.Profile.WidthFt, g.Profile.HeightFt) / 2 + g.ClearanceRequestFt;
        var excess = g.ClearanceFt[c] - fitRef;
        return excess >= SoftBandFt ? 0 : (float)Math.Min(1, 1 - excess / SoftBandFt);
    }

    /// <summary>Cost of changing heading; +inf for reversals and 135-degree kinks no fitting makes.</summary>
    public static double Turn(int a, int b) {
        if (a == None || b == None || a == b) return 0;
        bool va = a >= Up, vb = b >= Up;
        if (va && vb) return double.PositiveInfinity;
        if (va || vb) return Bend90Ft + ElevationChangeFt;
        var diff = Math.Abs(a - b);
        diff = Math.Min(diff, 8 - diff);
        return diff == 1 ? Bend45Ft : diff == 2 ? Bend90Ft : double.PositiveInfinity;
    }

    /// <summary>The move direction nearest a unit vector.</summary>
    public static int DirOf(double nx, double ny, double nz, bool allow45) {
        if (Math.Abs(nz) >= Math.Sqrt(nx * nx + ny * ny)) return nz >= 0 ? Up : Down;
        var step = allow45 ? Math.PI / 4 : Math.PI / 2;
        var a = Math.Round(Math.Atan2(ny, nx) / step) * step;
        return ((int)Math.Round(a / (Math.PI / 4)) % 8 + 8) % 8;
    }

    public static double[] Lead(PortPose p) => [p.X + p.Nx * p.LeadFt, p.Y + p.Ny * p.LeadFt, p.Z + p.Nz * p.LeadFt];

    /// <summary>The voxel at a port's lead point, or the nearest one the profile fits in any orientation.</summary>
    public static int PortCell(FreeSpaceGrid g, PortPose p) {
        var lead = Lead(p);
        return g.Nearest(lead[0], lead[1], lead[2], c => g.Fit[c] != 0, maxRadius: 4);
    }

    /// <summary>Drop repeated points and the interior points of straight runs.</summary>
    public static List<double[]> Simplify(IReadOnlyList<double[]> pts) {
        var outPts = new List<double[]>(pts.Count);
        foreach (var p in pts) {
            if (outPts.Count > 0 && Dist(outPts[^1], p) < 1e-6) continue;
            if (outPts.Count >= 2 && Collinear(outPts[^2], outPts[^1], p)) outPts[^1] = p;
            else outPts.Add(p);
        }

        return outPts;
    }

    private static bool Collinear(double[] a, double[] b, double[] c) {
        double ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
        double vx = c[0] - b[0], vy = c[1] - b[1], vz = c[2] - b[2];
        var cx = uy * vz - uz * vy;
        var cy = uz * vx - ux * vz;
        var cz = ux * vy - uy * vx;
        var lu = Math.Sqrt(ux * ux + uy * uy + uz * uz);
        var lv = Math.Sqrt(vx * vx + vy * vy + vz * vz);
        return Math.Sqrt(cx * cx + cy * cy + cz * cz) <= 1e-6 * lu * lv && ux * vx + uy * vy + uz * vz > 0;
    }

    public static double Dist(double[] a, double[] b) =>
        Math.Sqrt((a[0] - b[0]) * (a[0] - b[0]) + (a[1] - b[1]) * (a[1] - b[1]) + (a[2] - b[2]) * (a[2] - b[2]));
}

/// <summary>Binary min-heap with lazy deletion. net48 has no PriorityQueue.</summary>
internal sealed class MinHeap(int capacity) {
    private int[] _items = new int[capacity];
    private double[] _keys = new double[capacity];
    private int _count;

    public void Push(int item, double key) {
        if (this._count == this._items.Length) {
            Array.Resize(ref this._items, this._count * 2);
            Array.Resize(ref this._keys, this._count * 2);
        }

        var i = this._count++;
        while (i > 0) {
            var p = (i - 1) >> 1;
            if (this._keys[p] <= key) break;
            this._items[i] = this._items[p];
            this._keys[i] = this._keys[p];
            i = p;
        }

        this._items[i] = item;
        this._keys[i] = key;
    }

    public bool TryPop(out int item, out double key) {
        if (this._count == 0) {
            item = -1;
            key = 0;
            return false;
        }

        item = this._items[0];
        key = this._keys[0];
        var lastItem = this._items[--this._count];
        var lastKey = this._keys[this._count];
        var i = 0;
        while (true) {
            var l = 2 * i + 1;
            if (l >= this._count) break;
            var r = l + 1;
            var m = r < this._count && this._keys[r] < this._keys[l] ? r : l;
            if (this._keys[m] >= lastKey) break;
            this._items[i] = this._items[m];
            this._keys[i] = this._keys[m];
            i = m;
        }

        this._items[i] = lastItem;
        this._keys[i] = lastKey;
        return true;
    }
}
