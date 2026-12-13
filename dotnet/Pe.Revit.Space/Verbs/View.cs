namespace Pe.Revit.Space;

/// <summary>
///     The world as a picture, for a browser that draws it. Every answer here is a projection of
///     operation-owned rows and BVH nodes. Status alone does not capture geometry.
/// </summary>
public static partial class SpaceView {
    private static readonly Filter AllKinds = new(Kinds: [PrimKind.Solid, PrimKind.Mesh, PrimKind.Curve2D]);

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
