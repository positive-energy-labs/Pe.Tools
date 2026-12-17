namespace Pe.Space;

/// <summary>
///     Exact 3D axis-aligned box-set coverage and subtraction (coordinate-compressed slab decomposition).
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

    /// <summary>
    ///     Returns a disjoint set of axis-aligned boxes whose union equals <c>target \ (⋃ regions)</c>.
    ///     Empty when <paramref name="regions" /> completely cover <paramref name="target" />.
    /// </summary>
    public static IReadOnlyList<Aabb> UncoveredBoxes(IReadOnlyList<Aabb> regions, Aabb target) {
        if (!IsValid(target)) return [];
        if (regions is null || regions.Count == 0) return [target];

        var relevant = CollectRelevant(regions, target, out var singleCovers);
        if (singleCovers) return [];
        if (relevant.Count == 0) return [target];

        var grid = BuildGrid(relevant, target);
        return CoalesceUncovered(grid);
    }

    /// <summary>
    ///     Exact box subtraction <c>box \ cut</c> returning 0 to 6 strictly disjoint axis-aligned boxes.
    ///     A zero-measure face touch along a non-degenerate axis leaves <paramref name="box" /> intact.
    /// </summary>
    public static IReadOnlyList<Aabb> Subtract(Aabb box, Aabb cut) {
        if (!IsValid(box)) return [];
        if (!IsValid(cut) || !OverlapsWithMeasure(box, cut)) return [box];
        if (cut.Contains(box)) return [];

        var ix0 = Math.Max(box.MinX, cut.MinX);
        var ix1 = Math.Min(box.MaxX, cut.MaxX);
        var iy0 = Math.Max(box.MinY, cut.MinY);
        var iy1 = Math.Min(box.MaxY, cut.MaxY);
        var iz0 = Math.Max(box.MinZ, cut.MinZ);
        var iz1 = Math.Min(box.MaxZ, cut.MaxZ);

        var result = new List<Aabb>(6);
        if (box.MinX < ix0) result.Add(new Aabb(box.MinX, box.MinY, box.MinZ, ix0, box.MaxY, box.MaxZ));
        if (ix1 < box.MaxX) result.Add(new Aabb(ix1, box.MinY, box.MinZ, box.MaxX, box.MaxY, box.MaxZ));
        if (box.MinY < iy0) result.Add(new Aabb(ix0, box.MinY, box.MinZ, ix1, iy0, box.MaxZ));
        if (iy1 < box.MaxY) result.Add(new Aabb(ix0, iy1, box.MinZ, ix1, box.MaxY, box.MaxZ));
        if (box.MinZ < iz0) result.Add(new Aabb(ix0, iy0, box.MinZ, ix1, iy1, iz0));
        if (iz1 < box.MaxZ) result.Add(new Aabb(ix0, iy0, iz1, ix1, iy1, box.MaxZ));
        return result;
    }

    /// <summary>Subtracts <paramref name="cut" /> from every box in <paramref name="boxes" />.</summary>
    public static IReadOnlyList<Aabb> Subtract(IReadOnlyList<Aabb> boxes, Aabb cut) {
        if (boxes is null || boxes.Count == 0) return [];
        var result = new List<Aabb>(boxes.Count);
        foreach (var box in boxes) {
            result.AddRange(Subtract(box, cut));
        }
        return result;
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

    private readonly record struct SlabGrid(AxisIntervals X, AxisIntervals Y, AxisIntervals Z, bool[] Covered) {
        public int Index(int ix, int iy, int iz) => ((ix * this.Y.Count) + iy) * this.Z.Count + iz;
    }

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

    private static IReadOnlyList<Aabb> CoalesceUncovered(SlabGrid grid) {
        var nx = grid.X.Count;
        var ny = grid.Y.Count;
        var nz = grid.Z.Count;
        var visited = new bool[grid.Covered.Length];
        var boxes = new List<Aabb>();

        for (var ix = 0; ix < nx; ix++) {
            for (var iy = 0; iy < ny; iy++) {
                for (var iz = 0; iz < nz; iz++) {
                    var startIdx = grid.Index(ix, iy, iz);
                    if (grid.Covered[startIdx] || visited[startIdx]) continue;

                    // Greedily extend along Z, then Y, then X while every cell in the slab is uncovered and unvisited.
                    var endZ = iz;
                    while (endZ + 1 < nz) {
                        var nextIdx = grid.Index(ix, iy, endZ + 1);
                        if (grid.Covered[nextIdx] || visited[nextIdx]) break;
                        endZ++;
                    }

                    var endY = iy;
                    while (endY + 1 < ny && IsRangeFree(grid, visited, ix, ix, endY + 1, endY + 1, iz, endZ)) {
                        endY++;
                    }

                    var endX = ix;
                    while (endX + 1 < nx && IsRangeFree(grid, visited, endX + 1, endX + 1, iy, endY, iz, endZ)) {
                        endX++;
                    }

                    for (var x = ix; x <= endX; x++) {
                        for (var y = iy; y <= endY; y++) {
                            var rowBase = ((x * ny) + y) * nz;
                            for (var z = iz; z <= endZ; z++) {
                                visited[rowBase + z] = true;
                            }
                        }
                    }

                    boxes.Add(new Aabb(
                        grid.X.Lo[ix], grid.Y.Lo[iy], grid.Z.Lo[iz],
                        grid.X.Hi[endX], grid.Y.Hi[endY], grid.Z.Hi[endZ]));
                }
            }
        }

        return boxes;
    }

    private static bool IsRangeFree(SlabGrid grid, bool[] visited, int x0, int x1, int y0, int y1, int z0, int z1) {
        for (var x = x0; x <= x1; x++) {
            for (var y = y0; y <= y1; y++) {
                var rowBase = ((x * grid.Y.Count) + y) * grid.Z.Count;
                for (var z = z0; z <= z1; z++) {
                    var idx = rowBase + z;
                    if (grid.Covered[idx] || visited[idx]) return false;
                }
            }
        }
        return true;
    }

    private static bool IsFinite(double v) => !double.IsNaN(v) && !double.IsInfinity(v);
}
