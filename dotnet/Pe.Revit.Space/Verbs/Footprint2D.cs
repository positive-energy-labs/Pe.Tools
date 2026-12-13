namespace Pe.Revit.Space;

public static partial class SpaceView {
    public const int DefaultMaxFootprintElements = 16;
    private const int MaxHullVertices = 8;

    /// <summary>
    ///     Pure deterministic projection of a raw <see cref="SliceAnswer" /> into bounded merged 2D element footprints.
    ///     Keeps exact raw <see cref="Verbs.Slice(World, double, double, Filter?, Aabb?)" /> untouched for Takeoff and Partition.
    /// </summary>
    public static SliceCapped ProjectSliceFootprints(
        SliceAnswer full,
        int maxElements = DefaultMaxFootprintElements,
        IReadOnlyDictionary<(string DocumentKey, long ElementId, long? LinkInstanceId), double[]>? zSpans = null
    ) {
        if (maxElements < 0) throw new ArgumentOutOfRangeException(nameof(maxElements));

        // Group by physical element identity (a DWG import can emit multiple layer rows for one ElementId).
        var grouped = new Dictionary<(string DocumentKey, long ElementId, long? LinkInstanceId), (Handle Handle, List<double[]> Pieces)>();
        foreach (var el in full.Elements) {
            var key = (el.Handle.DocumentKey, el.Handle.ElementId, el.Handle.LinkInstanceId);
            if (!grouped.TryGetValue(key, out var acc)) {
                acc = (el.Handle, new List<double[]>(el.Pieces.Count));
                grouped[key] = acc;
            }
            acc.Pieces.AddRange(el.Pieces);
        }

        var footprints = new List<SliceFootprint>(grouped.Count);
        foreach (var (key, acc) in grouped) {
            var fp = BuildFootprint(acc.Handle, acc.Pieces, zSpans is not null && zSpans.TryGetValue(key, out var z) ? z : null);
            if (fp is not null) footprints.Add(fp);
        }

        var ordered = footprints
            .OrderByDescending(f => f.AreaSqFt)
            .ThenByDescending(f => f.RawPieces)
            .ThenBy(f => f.Handle.ElementId)
            .ToList();
        var kept = maxElements == 0 ? [] : ordered.Take(maxElements).ToList();
        var representedPieces = kept.Sum(f => f.RawPieces);
        var truncated = kept.Count < ordered.Count;

        return new SliceCapped(
            full.Evidence,
            full.Searched,
            [],
            representedPieces,
            full.Pieces,
            truncated,
            full.Ms,
            Mode: "footprints",
            Footprints: kept,
            TotalElements: ordered.Count);
    }

    private static SliceFootprint? BuildFootprint(Handle handle, IReadOnlyList<double[]> pieces, double[]? zSpan) {
        double minX = double.MaxValue, minY = double.MaxValue;
        double maxX = double.MinValue, maxY = double.MinValue;
        var unique = new Dictionary<(long X, long Y), (double X, double Y)>();

        for (var i = 0; i < pieces.Count; i++) {
            var ring = pieces[i];
            for (var k = 0; k + 1 < ring.Length; k += 2) {
                var x = ring[k];
                var y = ring[k + 1];
                if (x < minX) minX = x; if (x > maxX) maxX = x;
                if (y < minY) minY = y; if (y > maxY) maxY = y;
                var q = ((long)Math.Round(x * 10_000.0), (long)Math.Round(y * 10_000.0));
                if (!unique.ContainsKey(q)) unique[q] = (x, y);
            }
        }

        if (unique.Count == 0) return null;

        var hull = SimplifyConvexHull(ConvexHull2D(unique.Values), MaxHullVertices);
        var area = PolygonArea2D(hull);
        var flat = new double[hull.Count * 2];
        for (var i = 0; i < hull.Count; i++) {
            flat[i * 2] = R2(hull[i].X);
            flat[(i * 2) + 1] = R2(hull[i].Y);
        }

        return new SliceFootprint(
            handle,
            [R2(minX), R2(minY), R2(maxX), R2(maxY)],
            flat,
            R2(area),
            pieces.Count,
            zSpan);
    }

    /// <summary>Andrew's monotone chain 2D convex hull (CCW, non-collinear).</summary>
    internal static List<(double X, double Y)> ConvexHull2D(IEnumerable<(double X, double Y)> points) {
        var pts = points.OrderBy(p => p.X).ThenBy(p => p.Y).ToList();
        if (pts.Count <= 2) return pts;

        static double Cross((double X, double Y) o, (double X, double Y) a, (double X, double Y) b) =>
            ((a.X - o.X) * (b.Y - o.Y)) - ((a.Y - o.Y) * (b.X - o.X));

        var lower = new List<(double X, double Y)>(pts.Count);
        foreach (var p in pts) {
            while (lower.Count >= 2 && Cross(lower[^2], lower[^1], p) <= 1e-9) lower.RemoveAt(lower.Count - 1);
            lower.Add(p);
        }

        var upper = new List<(double X, double Y)>(pts.Count);
        for (var i = pts.Count - 1; i >= 0; i--) {
            var p = pts[i];
            while (upper.Count >= 2 && Cross(upper[^2], upper[^1], p) <= 1e-9) upper.RemoveAt(upper.Count - 1);
            upper.Add(p);
        }

        lower.RemoveAt(lower.Count - 1);
        upper.RemoveAt(upper.Count - 1);
        lower.AddRange(upper);
        return lower.Count >= 3
            ? lower
            : pts[0] == pts[^1] ? [pts[0]] : [pts[0], pts[^1]];
    }

    /// <summary>Iteratively collapses lowest-area hull vertices until count <= maxVertices.</summary>
    private static List<(double X, double Y)> SimplifyConvexHull(List<(double X, double Y)> hull, int maxVertices) {
        if (hull.Count <= maxVertices) return hull;
        var work = new List<(double X, double Y)>(hull);
        while (work.Count > maxVertices) {
            var bestIdx = 0;
            var bestArea = double.MaxValue;
            var n = work.Count;
            for (var i = 0; i < n; i++) {
                var prev = work[(i - 1 + n) % n];
                var cur = work[i];
                var next = work[(i + 1) % n];
                var area2 = Math.Abs(((cur.X - prev.X) * (next.Y - prev.Y)) - ((cur.Y - prev.Y) * (next.X - prev.X)));
                if (area2 < bestArea) {
                    bestArea = area2;
                    bestIdx = i;
                }
            }
            work.RemoveAt(bestIdx);
        }
        return work;
    }

    private static double PolygonArea2D(IReadOnlyList<(double X, double Y)> poly) {
        if (poly.Count < 3) return 0.0;
        var ox = poly[0].X;
        var oy = poly[0].Y;
        var sum = 0.0;
        for (var i = 1; i + 1 < poly.Count; i++) {
            var ax = poly[i].X - ox;
            var ay = poly[i].Y - oy;
            var bx = poly[i + 1].X - ox;
            var by = poly[i + 1].Y - oy;
            sum += (ax * by) - (ay * bx);
        }
        return Math.Abs(sum) * 0.5;
    }
}
