namespace Pe.Revit.Space;

/// <summary>
///     The world as a picture, for a browser that draws it. Every answer here is a projection of
///     operation-owned rows and BVH nodes. Status alone does not capture geometry.
/// </summary>
public static class SpaceView {
    private static readonly Filter AllKinds = new(Kinds: [PrimKind.Solid, PrimKind.Mesh, PrimKind.Curve2D]);

    public const int DefaultMaxFootprintElements = 16;
    private const int MaxHullVertices = 8;

    public static SliceCapped Slice(Document document, double z0, double z1, Filter filter, Aabb? xyClip, int maxPieces) {
        if (maxPieces < 0) throw new ArgumentOutOfRangeException(nameof(maxPieces));
        var full = Verbs.Slice(document, z0, z1, filter, xyClip);
        var kept = new List<SliceElement>();
        var pieces = 0;
        var truncated = false;
        foreach (var el in full.Elements) {
            if (pieces + el.Pieces.Count > maxPieces) {
                truncated = true;
                break;
            }
            kept.Add(el);
            pieces += el.Pieces.Count;
        }
        return new SliceCapped(full.Evidence, full.Searched, kept, pieces, full.Pieces, truncated, full.Ms,
            Mode: "pieces", Footprints: null, TotalElements: full.Elements.Count);
    }

    /// <summary>
    ///     Slice z0..z1 and merge each element's clipped triangles into one clean simplified 2D footprint
    ///     (bounding box, convex hull up to 12 vertices, area, piece count, and element Z-span), ranked by
    ///     area descending and capped at <paramref name="maxElements" /> for bounded Pea responses.
    /// </summary>
    public static SliceCapped SliceFootprints(
        Document document,
        double z0,
        double z1,
        Filter filter,
        Aabb? xyClip,
        int maxElements = DefaultMaxFootprintElements
    ) {
        if (maxElements < 0) throw new ArgumentOutOfRangeException(nameof(maxElements));
        var lo = Math.Min(z0, z1);
        var hi = Math.Max(z0, z1);
        var scope = xyClip is { } c
            ? new Aabb(c.MinX, c.MinY, lo, c.MaxX, c.MaxY, hi)
            : new Aabb(-1e6, -1e6, lo, 1e6, 1e6, hi);
        var world = SpaceWorld.Prepare(document, scope, curves: Verbs.Curves(filter));
        var full = Verbs.Slice(world, lo, hi, filter, xyClip);

        var zSpans = new Dictionary<(string DocumentKey, long ElementId, long? LinkInstanceId), double[]>();
        foreach (var p in world.Partitions) {
            if (!filter.Wants(p.Kind)) continue;
            foreach (var row in p.Prims) {
                var key = (p.DocumentKey, row.ElementId, p.LinkInstanceId);
                if (!zSpans.TryGetValue(key, out var span)) {
                    zSpans[key] = [R(row.Box.MinZ), R(row.Box.MaxZ)];
                } else {
                    span[0] = Math.Min(span[0], R(row.Box.MinZ));
                    span[1] = Math.Max(span[1], R(row.Box.MaxZ));
                }
            }
        }

        return ProjectSliceFootprints(full, maxElements, zSpans);
    }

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

    public static StatusAnswer Status(Document document) => Status(document, SpaceWorld.SceneSources(document));

    public static StatusAnswer Status(Document document, World world) {
        var sw = System.Diagnostics.Stopwatch.StartNew();
        var built = world.AcquisitionRequested;
        var bounds = Aabb.Empty;
        var any = false;
        foreach (var p in world.Partitions)
            foreach (var row in p.Prims) {
                any = true;
                bounds = new Aabb(
                    Math.Min(bounds.MinX, row.Box.MinX), Math.Min(bounds.MinY, row.Box.MinY), Math.Min(bounds.MinZ, row.Box.MinZ),
                    Math.Max(bounds.MaxX, row.Box.MaxX), Math.Max(bounds.MaxY, row.Box.MaxY), Math.Max(bounds.MaxZ, row.Box.MaxZ));
            }

        var levels = new FilteredElementCollector(document).OfClass(typeof(Level)).Cast<Level>()
            .OrderBy(l => l.ProjectElevation).Select(l => new LevelRow(l.Name, l.ProjectElevation)).ToList();
        sw.Stop();
        return new StatusAnswer(
            world.EvidenceFor(world.Partitions, AllKinds),
            built,
            0,
            world.Partitions.Select(p => new SourceCategories(p.Source, p.Categories)).ToList(),
            levels,
            any ? bounds : null,
            Math.Round(sw.Elapsed.TotalMilliseconds, 3));
    }

    public static RowsAnswer Rows(Document document, Filter filter, Aabb scope) =>
        Rows(SpaceWorld.Prepare(document, scope, curves: Verbs.Curves(filter)), filter, scope);

    public static RowsAnswer Rows(World world, Filter filter, Aabb scope) {
        world.Require(scope, filter);
        var sw = System.Diagnostics.Stopwatch.StartNew();
        var touched = world.Partitions.Where(p => filter.Wants(p.Kind)).ToList();

        var categories = new Legend();
        var kinds = new Legend();
        var layers = new Legend();
        var roles = new Legend();
        var source = new List<int>();
        var elementId = new List<long>();
        var category = new List<int>();
        var kind = new List<int>();
        var layer = new List<int>();
        var role = new List<int>();
        var triangles = new List<int>();
        var extrusion = new List<double>();
        var box = new List<double>();
        int candidates = 0, skipped = 0;

        foreach (var p in touched)
            foreach (var row in p.Prims) {
                candidates++;
                // Chadds CAD native bounds meet the reach while some emitted rows lie far below it.
                if (!p.Wants(filter, row) || !row.Box.Overlaps(scope)) {
                    skipped++;
                    continue;
                }

                source.Add(p.Source);
                elementId.Add(row.ElementId);
                category.Add(categories.Of(row.Category));
                kind.Add(kinds.Of(row.Kind.ToString()));
                layer.Add(row.Layer is null ? -1 : layers.Of(row.Layer));
                role.Add(roles.Of(row.HeightRole.ToString()));
                triangles.Add(row.Triangles);
                extrusion.Add(row.Extrusion?.MaxHeightFt ?? 0);
                box.AddRange([
                    R(row.Box.MinX), R(row.Box.MinY), R(row.Box.MinZ), R(row.Box.MaxX), R(row.Box.MaxY), R(row.Box.MaxZ)
                ]);
            }

        sw.Stop();
        return new RowsAnswer(
            world.EvidenceFor(touched, filter),
            new Searched(touched.Count, categories.Count, candidates, candidates - skipped, skipped),
            categories.Names, kinds.Names, layers.Names, roles.Names,
            source.ToArray(), elementId.ToArray(), category.ToArray(), kind.ToArray(), layer.ToArray(), role.ToArray(),
            triangles.ToArray(), extrusion.ToArray(), box.ToArray(),
            Math.Round(sw.Elapsed.TotalMilliseconds, 3));
    }

    public static TreeAnswer Tree(Document document, int source, int maxDepth, Aabb scope) {
        if (maxDepth < 0) throw new ArgumentOutOfRangeException(nameof(maxDepth));
        var sw = System.Diagnostics.Stopwatch.StartNew();
        var world = SpaceWorld.Prepare(document, scope);
        var partition = world.Partitions.FirstOrDefault(p => p.Source == source)
            ?? throw new ArgumentOutOfRangeException(nameof(source), $"no partition with source {source}");
        var nodes = partition.Bvh.Walk(maxDepth);
        sw.Stop();
        return new TreeAnswer(world.EvidenceFor([partition], AllKinds with { Sources = [partition.Kind] }), source, maxDepth, nodes,
            Math.Round(sw.Elapsed.TotalMilliseconds, 3));
    }

    private static double R(double v) => Math.Round(v, 3);
    private static double R2(double v) => Math.Round(v, 2);

    private sealed class Legend {
        private readonly Dictionary<string, int> _index = new(StringComparer.Ordinal);
        public List<string> Names { get; } = [];
        public int Count => this.Names.Count;

        public int Of(string name) {
            if (this._index.TryGetValue(name, out var i)) return i;
            this._index[name] = i = this.Names.Count;
            this.Names.Add(name);
            return i;
        }
    }
}
