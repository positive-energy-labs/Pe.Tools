namespace Pe.Space;

/// <summary>
///     Exact 3D axis-aligned box-set coverage (coordinate-compressed slab decomposition).
///     Evaluates exact unions of searched regions — never bounding-box hulls — uniformly across 3D boxes,
///     2D slices, 1D probe columns, and 0D points.
/// </summary>
public static class BoxCoverage {
    /// <summary>Canonical 8-corner flat coordinate array matching <see cref="Resolved.Reach" />.</summary>
    public static double[] BoxCorners(Aabb box) => [
        box.MinX, box.MinY, box.MinZ,
        box.MinX, box.MinY, box.MaxZ,
        box.MinX, box.MaxY, box.MinZ,
        box.MinX, box.MaxY, box.MaxZ,
        box.MaxX, box.MinY, box.MinZ,
        box.MaxX, box.MinY, box.MaxZ,
        box.MaxX, box.MaxY, box.MinZ,
        box.MaxX, box.MaxY, box.MaxZ
    ];

    /// <summary>True when <paramref name="box" /> is finite and ordered (allows degenerate 0-thickness planes/lines/points).</summary>
    public static bool IsValid(Aabb box) =>
        box != Aabb.Empty
        && IsFinite(box.MinX) && IsFinite(box.MinY) && IsFinite(box.MinZ)
        && IsFinite(box.MaxX) && IsFinite(box.MaxY) && IsFinite(box.MaxZ)
        && box.MinX <= box.MaxX && box.MinY <= box.MaxY && box.MinZ <= box.MaxZ;

    /// <summary>True when the exact union of <paramref name="regions" /> completely covers <paramref name="target" />.</summary>
    public static bool IsCovered(IReadOnlyList<Aabb> regions, Aabb target) {
        if (!IsValid(target) || regions is null || regions.Count == 0) return false;

        var relevant = CollectRelevant(regions, target, out var singleCovers);
        if (singleCovers) return true;
        if (relevant.Count == 0) return false;

        var grid = BuildGrid(relevant, target);
        for (var i = 0; i < grid.Covered.Length; i++) {
            if (!grid.Covered[i]) return false;
        }
        return true;
    }

    private static List<Aabb> CollectRelevant(IReadOnlyList<Aabb> regions, Aabb target, out bool singleCovers) {
        singleCovers = false;
        var relevant = new List<Aabb>(regions.Count);
        for (var i = 0; i < regions.Count; i++) {
            var r = regions[i];
            if (!IsValid(r)) continue;
            if (r.Contains(target)) {
                singleCovers = true;
                return relevant;
            }
            if (OverlapsWithMeasure(target, r)) {
                relevant.Add(new Aabb(
                    Math.Max(target.MinX, r.MinX),
                    Math.Max(target.MinY, r.MinY),
                    Math.Max(target.MinZ, r.MinZ),
                    Math.Min(target.MaxX, r.MaxX),
                    Math.Min(target.MaxY, r.MaxY),
                    Math.Min(target.MaxZ, r.MaxZ)));
            }
        }
        return relevant;
    }

    /// <summary>
    ///     True when <paramref name="candidate" /> covers positive measure of <paramref name="target" /> on every
    ///     non-degenerate axis of <paramref name="target" /> and contains every degenerate axis coordinate.
    /// </summary>
    private static bool OverlapsWithMeasure(Aabb target, Aabb candidate) {
        if (!target.Overlaps(candidate)) return false;
        if (target.MinX < target.MaxX && Math.Max(target.MinX, candidate.MinX) >= Math.Min(target.MaxX, candidate.MaxX)) return false;
        if (target.MinY < target.MaxY && Math.Max(target.MinY, candidate.MinY) >= Math.Min(target.MaxY, candidate.MaxY)) return false;
        if (target.MinZ < target.MaxZ && Math.Max(target.MinZ, candidate.MinZ) >= Math.Min(target.MaxZ, candidate.MaxZ)) return false;
        return true;
    }

    private readonly record struct AxisIntervals(double[] Lo, double[] Hi) {
        public int Count => this.Lo.Length;
    }

    private readonly record struct SlabGrid(AxisIntervals X, AxisIntervals Y, AxisIntervals Z, bool[] Covered);

    private static SlabGrid BuildGrid(List<Aabb> clamped, Aabb target) {
        var xs = BuildAxis(clamped, target.MinX, target.MaxX, static b => (b.MinX, b.MaxX));
        var ys = BuildAxis(clamped, target.MinY, target.MaxY, static b => (b.MinY, b.MaxY));
        var zs = BuildAxis(clamped, target.MinZ, target.MaxZ, static b => (b.MinZ, b.MaxZ));

        var covered = new bool[xs.Count * ys.Count * zs.Count];
        var grid = new SlabGrid(xs, ys, zs, covered);

        foreach (var box in clamped) {
            var (x0, x1) = FindCoveredRange(xs, box.MinX, box.MaxX);
            if (x0 > x1) continue;
            var (y0, y1) = FindCoveredRange(ys, box.MinY, box.MaxY);
            if (y0 > y1) continue;
            var (z0, z1) = FindCoveredRange(zs, box.MinZ, box.MaxZ);
            if (z0 > z1) continue;

            for (var ix = x0; ix <= x1; ix++) {
                for (var iy = y0; iy <= y1; iy++) {
                    var baseIdx = ((ix * ys.Count) + iy) * zs.Count;
                    for (var iz = z0; iz <= z1; iz++) {
                        covered[baseIdx + iz] = true;
                    }
                }
            }
        }

        return grid;
    }

    private static AxisIntervals BuildAxis(
        List<Aabb> clamped,
        double targetMin,
        double targetMax,
        Func<Aabb, (double Min, double Max)> selector
    ) {
        if (targetMin == targetMax) {
            return new AxisIntervals([targetMin], [targetMax]);
        }

        var coords = new List<double>((clamped.Count * 2) + 2) { targetMin, targetMax };
        foreach (var box in clamped) {
            var (min, max) = selector(box);
            coords.Add(min);
            coords.Add(max);
        }
        coords.Sort();

        var distinct = new List<double>(coords.Count) { coords[0] };
        for (var i = 1; i < coords.Count; i++) {
            if (coords[i] != distinct[^1]) distinct.Add(coords[i]);
        }

        var count = distinct.Count - 1;
        var lo = new double[count];
        var hi = new double[count];
        for (var i = 0; i < count; i++) {
            lo[i] = distinct[i];
            hi[i] = distinct[i + 1];
        }
        return new AxisIntervals(lo, hi);
    }

    private static (int Start, int End) FindCoveredRange(AxisIntervals axis, double min, double max) {
        if (axis.Count == 1 && axis.Lo[0] == axis.Hi[0]) {
            return min <= axis.Lo[0] && max >= axis.Hi[0] ? (0, 0) : (1, 0);
        }

        var start = Array.BinarySearch(axis.Lo, min);
        if (start < 0) start = ~start;
        var end = Array.BinarySearch(axis.Hi, max);
        if (end < 0) end = (~end) - 1;
        return (start, end);
    }

    private static bool IsFinite(double v) => !double.IsNaN(v) && !double.IsInfinity(v);
}
