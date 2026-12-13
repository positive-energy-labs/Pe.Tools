using Pe.Revit.Loader.Documents;
using Serilog;
using Traits = Pe.Revit.Space.ElementManifestStore.Traits;
using Entry = Pe.Revit.Space.ElementManifestStore.Entry;
namespace Pe.Revit.Space;

/// <summary>Pure managed storage for a partition's triangles, rows, categories, and lazy BVH.</summary>
internal sealed class PartitionGeometry {
    private Tri[] _tris = [];
    private PrimRow[] _prims = [];
    private int[] _start = [0];
    private readonly HashSet<string> _categorySet = new(StringComparer.OrdinalIgnoreCase);
    private IReadOnlyList<string>? _categories;
    private Bvh? _bvh;

    internal Tri[] Tris => this._tris;
    internal PrimRow[] Prims => this._prims;
    internal int[] Starts => this._start;
    internal bool HasBvh => this._bvh is not null;

    /// <summary>Lazy BVH: built only when Sweep, Probe, or Tree actually queries it.</summary>
    internal Bvh Bvh => this._bvh ??= Bvh.Build(this._tris);

    /// <summary>The distinct categories this partition holds, materialized once on read.</summary>
    internal IReadOnlyList<string> Categories => this._categories ??= this._categorySet.Count == 0
        ? []
        : this._categorySet.OrderBy(c => c, StringComparer.OrdinalIgnoreCase).ToArray();

    internal void Adopt(Tri[] tris, PrimRow[] prims) {
        var start = new int[prims.Length + 1];
        for (var i = 0; i < prims.Length; i++) start[i + 1] = start[i] + prims[i].Triangles;

        this._tris = tris;
        this._prims = prims;
        this._start = start;
        this._categorySet.Clear();
        for (var i = 0; i < prims.Length; i++) this._categorySet.Add(prims[i].Category);
        this._categories = null;
        this._bvh = null;
    }

    internal void RecordScene(LinkedGeometryStore.Geometry geometry) {
        var changed = false;
        foreach (var row in geometry.Rows)
            if (this._categorySet.Add(row.Category)) changed = true;
        if (changed) this._categories = null;
    }
}

/// <summary>One operation's source triangles, tags, and lazy query tree.</summary>
internal sealed class Partition {
    private readonly PartitionGeometry _geometry = new();
    private readonly LinkedGeometryStore? _store;
    private readonly LinkedGeometryStore.OpenLifetime? _lifetime;
    private ElementManifestStore? _manifest;

    /// <param name="hostGeneration">The host's exact open and epoch; a host without one reads no pack. Links key their pack per element version.</param>
    public Partition(int source, Document doc, SourceKind kind, long? linkInstanceId, Transform transform, LinkedGeometryStore.HostPackGeneration? hostGeneration = null, string? linkInstanceUniqueId = null) {
        this.Source = source;
        this.Doc = doc;
        this.Kind = kind;
        this.LinkInstanceId = linkInstanceId;
        this.LinkInstanceUniqueId = linkInstanceUniqueId;
        this.Transform = transform;
        this.DocumentKey = PeDocumentIdentity.KeyOf(doc).Value;
        this.Placement = new Placement(this.DocumentKey, linkInstanceUniqueId);
        this._store = kind == SourceKind.Host
            ? hostGeneration is null ? null : SpaceWorld.HostStore(doc, hostGeneration)
            : LinkedGeometryStore.ForLink(doc, transform);
        this._lifetime = hostGeneration?.Lifetime ?? this._store?.Lifetime;
    }

    public int Source { get; }
    public Document Doc { get; }
    public SourceKind Kind { get; }
    public long? LinkInstanceId { get; }
    public string? LinkInstanceUniqueId { get; }
    public Transform Transform { get; }
    public string DocumentKey { get; }
    internal Placement Placement { get; set; } = null!;
    internal List<Acquisition> Outcomes { get; } = [];
    internal GeometryReuse? Reuse => this._store?.Stats.Report();
    internal LinkedGeometryStore? Store => this._store;
    internal bool Wants(Filter filter, PrimRow row) => filter.Wants(row, this.DocumentKey, this.Placement);

    public Tri[] Tris => this._geometry.Tris;
    public PrimRow[] Prims => this._geometry.Prims;

    /// <summary>Prefix offsets into <see cref="Tris" />: row i owns [Starts[i], Starts[i + 1]).
    /// Exposed so a verb can reject a whole element by its Box before touching a triangle.</summary>
    public int[] Starts => this._geometry.Starts;

    /// <summary>The distinct categories this partition holds, materialized lazily on read.</summary>
    public IReadOnlyList<string> Categories => this._geometry.Categories;

    /// <summary>Lazy BVH: built only when a spatial query (Sweep, Probe, Tree) accesses it.</summary>
    public Bvh Bvh => this._geometry.Bvh;
    internal bool HasBvh => this._geometry.HasBvh;

    internal void Build(ReachPlan plan, bool includeCurves) {
        var symbols = new Ingest.SymbolMeshes();
        using var cache = this.OpenStore(symbols);
        try {
            var read = this.ResolveWarm(plan, includeCurves);
            this.Adopt(read.Kept.Select(item => this.Acquire(item, includeCurves, null, null, symbols)), null);
        } finally { this.CloseManifest(); }
    }

    /// <summary>Explicit live-element reads can also request native per-solid cropping.</summary>
    internal void Build(long epoch, IEnumerable<Element> elements, bool includeCurves = true, Aabb? region = null) {
        var symbols = new Ingest.SymbolMeshes();
        using var cache = this.OpenStore(symbols);
        this.Adopt(elements.Where(Ingest.Allowed).Select(element => {
            var bounds = region is null ? null : this.SceneBounds(element);
            return this.Acquire(element, includeCurves, region, bounds?.Host, null, symbols, bounds?.Source);
        }), region);
    }

    private void Adopt(IEnumerable<LinkedGeometryStore.Geometry> geometries, Aabb? region) {
        var sink = new List<Tri>();
        var rows = new List<PrimRow>();
        this.Outcomes.Clear();
        foreach (var captured in geometries) {
            var start = 0;
            foreach (var row in captured.Rows) {
                var end = start + row.Triangles;
                if (region is null || row.Box.Overlaps(region.Value)) {
                    for (var i = start; i < end; i++) {
                        var triangle = captured.Triangles[i];
                        triangle.Prim = rows.Count;
                        sink.Add(triangle);
                    }
                    rows.Add(row);
                }
                start = end;
            }
        }
        this._geometry.Adopt(sink.ToArray(), rows.ToArray());
    }

    /// <summary>A link's tripwire spot-checks the whole pack for the records this link could be served, whatever this read touches.</summary>
    private LinkedGeometryStore? OpenStore(Ingest.SymbolMeshes? symbols, SceneBudget? budget = null) => this._store is not { } store ? null
        : this.Kind == SourceKind.Host ? store.Open()
        : store.Open(key => this.Witness(key, budget, symbols), key => {
            budget?.Check();
            return this.Live(key) is not null;
        });

    private bool CanUseStoreFor(Element element) =>
        this._store is not null
        && (this.Kind != SourceKind.Host || !DocumentClock.IsUnsavedDirty(this.DocumentKey, element.Id.Value()));

    /// <summary>Acquire one element in host coordinates. The store only sees whole, source-neutral geometry.
    /// Boundary elements need native per-solid rejection before detail selection or scene budget accounting.</summary>
    internal LinkedGeometryStore.Geometry Acquire(Element element, bool includeCurves, Aabb? region, Aabb? knownBounds,
        SceneBudget? budget, Ingest.SymbolMeshes? symbols, Aabb? sourceBounds = null) {
        LinkedGeometryStore.Geometry geometry;
        try {
            var whole = region is null || knownBounds is { } box && region.Value.Contains(box);
            if (whole && this.CanUseStoreFor(element)) {
                var store = this._store!;
                if (!store.IsOpen) this.OpenStore(symbols, budget);
                // A rotated host AABB cannot recover the original link envelope for Medium/Fine selection.
                var local = this.Kind == SourceKind.Host ? knownBounds : sourceBounds;
                geometry = store.Read(element, includeCurves, () => this.Capture(element, includeCurves, budget, symbols, local));
                geometry = this.Stamp(geometry);
            } else {
                geometry = this.Extract(element, includeCurves, this.Source, this.Transform, region, knownBounds, budget, symbols);
            }
        } catch (SceneLimitException) {
            this.Outcomes.Add(new Acquisition(this.Placement, element.UniqueId, AcquisitionOutcome.Deferred, AcquisitionReason.Budget));
            throw;
        }
        this.Outcomes.Add(geometry.Acquisition);
        return geometry;
    }

    private LinkedGeometryStore.Geometry Stamp(LinkedGeometryStore.Geometry geometry) {
        if (geometry.Acquisition.Placement != this.Placement)
            geometry = geometry with { Acquisition = geometry.Acquisition with { Placement = this.Placement } };
        for (var i = 0; i < geometry.Rows.Length; i++) {
            var row = geometry.Rows[i];
            if (row.Source != this.Source) geometry.Rows[i] = row with { Source = this.Source };
        }
        return geometry;
    }

    internal void RecordScene(LinkedGeometryStore.Geometry geometry) => this._geometry.RecordScene(geometry);

    private void CloseManifest() {
        this._manifest?.Dispose();
        this._manifest = null;
    }

    internal void CloseScene() {
        this._store?.Dispose();
        this.CloseManifest();
    }

    // Tripwire witnesses and fresh records must use the same source frame and symbol tessellation.
    private LinkedGeometryStore.Geometry Capture(Element element, bool includeCurves, SceneBudget? budget,
        Ingest.SymbolMeshes? symbols, Aabb? sourceBounds = null) {
        using var identity = Transform.Identity;
        return this.Extract(element, includeCurves, 0, identity, null, sourceBounds, budget, symbols);
    }

    private LinkedGeometryStore.Geometry Extract(Element element, bool includeCurves, int source, Transform frame,
        Aabb? region, Aabb? knownBounds, SceneBudget? budget, Ingest.SymbolMeshes? symbols) {
        var triangles = new List<Tri>();
        var prims = new List<PrimRow>();
        var read = new GeometryRead();
        Ingest.Element(element, source, 0, triangles, frame, prims, read, includeCurves, region, budget, symbols, knownBounds);
        return new LinkedGeometryStore.Geometry(prims.ToArray(), triangles.ToArray(), read.Finish(this.Placement, element.UniqueId, prims.Count));
    }

    /// <summary>The tripwire off the request path: Revit idle after a link loads runs the same spot check the first box would,
    ///     so the first box finds the pack witnessed. A pack with none of this link's records is left unwitnessed, and the first
    ///     box runs the tripwire inline as before.</summary>
    internal void Prewitness() {
        if (this.Kind == SourceKind.Host) return;
        using var store = this.OpenStore(new Ingest.SymbolMeshes());
        using var manifest = this.OpenManifest();
    }

    /// <summary>Queues <see cref="Prewitness" /> for a loaded link, or for every loaded link of a host, on <paramref name="idle" />.</summary>
    internal static void PrewitnessOnIdle(Document document, Action<Action> idle) => idle(() => {
        if (!document.IsValidObject) return;
        List<Document> links;
        if (document.IsLinked) links = [document];
        else {
            using var collector = new FilteredElementCollector(document);
            links = collector.OfClass(typeof(RevitLinkInstance))
                .Cast<RevitLinkInstance>().Select(l => l.GetLinkDocument()).OfType<Document>().Distinct().ToList();
        }
        using var identity = Transform.Identity;
        foreach (var link in links) new Partition(1, link, SourceKind.RevitLink, null, identity).Prewitness();
    });

    /// <summary>Recaptures a live link record in its own frame for the tripwire.</summary>
    private LinkedGeometryStore.Geometry? Witness(string key, SceneBudget? budget, Ingest.SymbolMeshes? symbols) =>
        this.Live(key) is { } live ? this.Capture(live.Element, live.Curves, budget, symbols) : null;

    /// <summary>The element a stored record addresses, when this link holds it at exactly that address; null for a dead record.</summary>
    private (Element Element, bool Curves)? Live(string key) {
        var parts = key.Split('|');
        if (parts.Length < 3 || this._store is not { } store || this.Doc.GetElement(parts[0]) is not { } element) return null;
        var curves = parts[2] == "curves";
        return store.Address(element, curves) == key ? (element, curves) : null;
    }

    /// <summary>
    ///     The one context query of this source instance, split in two so planning precedes acquisition:
    ///     <see cref="Plan" /> finds the ids whose bounds meet any reach box and counts them without loading anything,
    ///     then queries the exclusion classes over those ids alone (id-seeded collectors, no reach term);
    ///     <see cref="Load" /> iterates what survives, and iterating loads (≈14 KB per element in the Chadds IFC link).
    ///     The reach query is the time cost: it scales with outlines × elements tested (501 outlines over Chadds' host took
    ///     19.5 s), so outlines merge and their extent filters first. One reach query per source.
    /// </summary>
    /// <param name="reach">Host-frame boxes, each as its 8 corners; mapped into this instance's frame here.</param>
    /// <param name="bound">Host-frame box every reach box is clamped to, as 8 corners: nothing within reach lies outside it.</param>
    /// <param name="obstacles">A verb's read: skip only the classes Ingest draws no triangle for, and keep
    ///     insulation, CAD, planting and site, which a sweep or probe can hit.</param>
    internal ReachPlan Plan(IReadOnlyList<XYZ[]> reach, XYZ[] bound, bool obstacles = false) {
        var clock = System.Diagnostics.Stopwatch.StartNew();
        if (reach.Count == 0) return ReachPlan.Empty(this);
        using var inverse = this.Transform.Inverse;
        var limit = Bounds(bound, inverse);
        var maxSubBoxes = reach.Count <= 1 ? 8 : reach.Count <= 4 ? 4 : reach.Count <= 8 ? 2 : 1;
        var rawLocal = new List<Aabb>(reach.Count);
        var rotated = maxSubBoxes > 1 && !IsAxisAligned(inverse);
        foreach (var corners in reach) {
            if (rotated && corners.Length == 8) {
                var mapped = new (double X, double Y, double Z)[8];
                for (var i = 0; i < 8; i++) {
                    var p = inverse.OfPoint(corners[i]);
                    mapped[i] = (p.X, p.Y, p.Z);
                }
                foreach (var sub in TightenRotatedParallelepiped(mapped, maxSubBoxes)) AddClamped(sub);
            } else AddClamped(Bounds(corners, inverse));
        }

        void AddClamped(Aabb box) {
            if (!box.Overlaps(limit)) return;
            rawLocal.Add(new Aabb(Math.Max(box.MinX, limit.MinX), Math.Max(box.MinY, limit.MinY), Math.Max(box.MinZ, limit.MinZ),
                Math.Min(box.MaxX, limit.MaxX), Math.Min(box.MaxY, limit.MaxY), Math.Min(box.MaxZ, limit.MaxZ)));
        }

        var local = Merge(rawLocal);
        if (local.Count == 0) return ReachPlan.Empty(this);
        var boxes = new List<ElementFilter>(local.Count);
        ElementFilter? near = null;
        HashSet<ElementId> inside;
        double queried;
        try {
            foreach (var box in local) boxes.Add(Intersecting(box));
            // The extent of every reach box goes first, so the OR tests only elements already inside it.
            using var extent = Intersecting(local.Aggregate(AabbRevit.Union));
            near = boxes.Count == 1 ? boxes[0] : new LogicalOrFilter(boxes);
            using (var collector = new FilteredElementCollector(this.Doc).WhereElementIsNotElementType().WherePasses(extent).WherePasses(near))
                inside = [.. collector.ToElementIds()];
            queried = clock.Elapsed.TotalMilliseconds;
        } finally {
            if (boxes.Count > 1) near?.Dispose();
            foreach (var box in boxes) box.Dispose();
        }
        var excluded = new Dictionary<string, int>(StringComparer.Ordinal);
        var keep = new HashSet<ElementId>(inside);
        // Exclusions are queried over the reach ids only (id-seeded collectors), never the whole document: one pass
        // with every class, then each class counted over just what that pass excluded (3 of 32,715 in Chadds' IFC link).
        if (inside.Count > 0) {
            ICollection<ElementId> any;
            using (var collector = new FilteredElementCollector(this.Doc, inside).WherePasses(obstacles ? AnyTriangleless : AnyExclusion))
                any = collector.ToElementIds();
            keep.ExceptWith(any);
            foreach (var (name, match) in any.Count == 0 ? [] : obstacles ? Triangleless : Exclusions) {
                using var collector = new FilteredElementCollector(this.Doc, any).WherePasses(match);
                var hits = collector.GetElementCount();
                if (hits > 0) excluded[name] = hits;
            }
            if (keep.Count > 0) ExcludeSecondaryDesignOptions(this.Doc, keep, excluded);
        }
        var classified = clock.Elapsed.TotalMilliseconds;
        return new ReachPlan(this, inside.Count, keep, excluded, queried, classified - queried);
    }

    private static void ExcludeSecondaryDesignOptions(Document doc, HashSet<ElementId> keep, Dictionary<string, int> excluded) {
        List<ElementId> secondary;
        using (var optCollector = new FilteredElementCollector(doc)) {
            secondary = optCollector.OfClass(typeof(DesignOption)).Cast<DesignOption>()
                .Where(opt => !opt.IsPrimary).Select(opt => opt.Id).ToList();
        }
        if (secondary.Count == 0) return;
        var filters = new List<ElementFilter>(secondary.Count);
        ElementFilter? filter = null;
        try {
            foreach (var id in secondary) filters.Add(new ElementDesignOptionFilter(id));
            filter = filters.Count == 1 ? filters[0] : new LogicalOrFilter(filters);
            using var collector = new FilteredElementCollector(doc, keep).WherePasses(filter);
            var dropped = collector.ToElementIds();
            if (dropped.Count > 0) {
                keep.ExceptWith(dropped);
                excluded["secondary-design-option"] = dropped.Count;
            }
        } finally {
            if (filters.Count > 1) filter?.Dispose();
            foreach (var item in filters) item.Dispose();
        }
    }

    private static bool IsAxisAligned(Transform transform) {
        static bool Aligned(XYZ v) => Math.Max(Math.Abs(v.X), Math.Max(Math.Abs(v.Y), Math.Abs(v.Z))) >= 1.0 - 1e-6;
        return transform.IsIdentity || (Aligned(transform.BasisX) && Aligned(transform.BasisY) && Aligned(transform.BasisZ));
    }

    /// <summary>
    ///     Conservatively subdivides a rotated parallelepiped (given by its 8 lex-ordered corners in the link frame)
    ///     into tighter link-frame AABBs when its single AABB inflates volume by more than 35% (e.g., 45°-rotated links).
    ///     Every point of the original parallelepiped is guaranteed to lie inside at least one returned box.
    /// </summary>
    internal static List<Aabb> TightenRotatedParallelepiped((double X, double Y, double Z)[] corners, int maxBoxes) {
        var full = BoxOf(corners);
        if (maxBoxes <= 1 || corners.Length != 8) return [full];

        var c0 = corners[0];
        var e1 = Sub(corners[1], c0);
        var e2 = Sub(corners[2], c0);
        var e3 = Sub(corners[4], c0);
        // Confirm the 8 corners form the expected 3-bit parallelepiped grid before subdividing.
        var scale = Math.Max(1.0, Math.Max(Math.Abs(full.MaxX - full.MinX), Math.Max(Math.Abs(full.MaxY - full.MinY), Math.Abs(full.MaxZ - full.MinZ))));
        var tol = scale * 1e-5;
        for (var i = 0; i < 8; i++) {
            var u = (i & 1) != 0 ? 1.0 : 0.0;
            var v = (i & 2) != 0 ? 1.0 : 0.0;
            var w = (i & 4) != 0 ? 1.0 : 0.0;
            var px = c0.X + (u * e1.X) + (v * e2.X) + (w * e3.X);
            var py = c0.Y + (u * e1.Y) + (v * e2.Y) + (w * e3.Y);
            var pz = c0.Z + (u * e1.Z) + (v * e2.Z) + (w * e3.Z);
            if (Math.Abs(px - corners[i].X) > tol || Math.Abs(py - corners[i].Y) > tol || Math.Abs(pz - corners[i].Z) > tol)
                return [full];
        }

        var aabbVol = (full.MaxX - full.MinX) * (full.MaxY - full.MinY) * (full.MaxZ - full.MinZ);
        var obbVol = Math.Abs(Dot(e1, Cross(e2, e3)));
        if (obbVol <= 1e-9 || aabbVol <= obbVol * 1.35) return [full];

        static double OffAxisExcess((double X, double Y, double Z) e) {
            double ax = Math.Abs(e.X), ay = Math.Abs(e.Y), az = Math.Abs(e.Z);
            return (ax + ay + az) - Math.Max(ax, Math.Max(ay, az));
        }

        int n1 = 1, n2 = 1, n3 = 1;
        while (n1 * n2 * n3 * 2 <= maxBoxes) {
            var x1 = OffAxisExcess(e1) / n1;
            var x2 = OffAxisExcess(e2) / n2;
            var x3 = OffAxisExcess(e3) / n3;
            var best = Math.Max(x1, Math.Max(x2, x3));
            if (best <= 1e-6) break;
            if (x1 >= x2 && x1 >= x3) n1 *= 2;
            else if (x2 >= x3) n2 *= 2;
            else n3 *= 2;
        }
        if (n1 * n2 * n3 == 1) return [full];

        var s1 = Scale(e1, 1.0 / n1);
        var s2 = Scale(e2, 1.0 / n2);
        var s3 = Scale(e3, 1.0 / n3);
        var result = new List<Aabb>(n1 * n2 * n3);
        // Half-extents of one cell's AABB depend only on s1, s2, s3.
        var ex = (Math.Abs(s1.X) + Math.Abs(s2.X) + Math.Abs(s3.X)) * 0.5;
        var ey = (Math.Abs(s1.Y) + Math.Abs(s2.Y) + Math.Abs(s3.Y)) * 0.5;
        var ez = (Math.Abs(s1.Z) + Math.Abs(s2.Z) + Math.Abs(s3.Z)) * 0.5;
        for (var i1 = 0; i1 < n1; i1++) {
            var f1 = i1 + 0.5;
            for (var i2 = 0; i2 < n2; i2++) {
                var f2 = i2 + 0.5;
                for (var i3 = 0; i3 < n3; i3++) {
                    var f3 = i3 + 0.5;
                    var cx = c0.X + (f1 * s1.X) + (f2 * s2.X) + (f3 * s3.X);
                    var cy = c0.Y + (f1 * s1.Y) + (f2 * s2.Y) + (f3 * s3.Y);
                    var cz = c0.Z + (f1 * s1.Z) + (f2 * s2.Z) + (f3 * s3.Z);
                    result.Add(new Aabb(cx - ex, cy - ey, cz - ez, cx + ex, cy + ey, cz + ez));
                }
            }
        }
        return result;

        static Aabb BoxOf((double X, double Y, double Z)[] pts) {
            double minX = double.MaxValue, minY = double.MaxValue, minZ = double.MaxValue;
            double maxX = double.MinValue, maxY = double.MinValue, maxZ = double.MinValue;
            foreach (var p in pts) {
                if (p.X < minX) minX = p.X; if (p.X > maxX) maxX = p.X;
                if (p.Y < minY) minY = p.Y; if (p.Y > maxY) maxY = p.Y;
                if (p.Z < minZ) minZ = p.Z; if (p.Z > maxZ) maxZ = p.Z;
            }
            return new Aabb(minX, minY, minZ, maxX, maxY, maxZ);
        }
        static (double X, double Y, double Z) Sub((double X, double Y, double Z) a, (double X, double Y, double Z) b) => (a.X - b.X, a.Y - b.Y, a.Z - b.Z);
        static (double X, double Y, double Z) Scale((double X, double Y, double Z) a, double s) => (a.X * s, a.Y * s, a.Z * s);
        static (double X, double Y, double Z) Cross((double X, double Y, double Z) a, (double X, double Y, double Z) b) =>
            ((a.Y * b.Z) - (a.Z * b.Y), (a.Z * b.X) - (a.X * b.Z), (a.X * b.Y) - (a.Y * b.X));
        static double Dot((double X, double Y, double Z) a, (double X, double Y, double Z) b) => (a.X * b.X) + (a.Y * b.Y) + (a.Z * b.Z);
    }

    internal ReachPlan WithImports(ReachPlan plan, Aabb scope) {
        using var imports = new FilteredElementCollector(this.Doc).OfClass(typeof(ImportInstance));
        var keep = new HashSet<ElementId>(plan.Keep);
        foreach (var element in imports)
            if (Ingest.Allowed(element) && this.SceneBounds(element) is { Host: var b } && b.MinZ <= scope.MaxZ
                && b.MinX <= scope.MaxX && b.MaxX >= scope.MinX && b.MinY <= scope.MaxY && b.MaxY >= scope.MinY)
                keep.Add(element.Id);
        return plan with { Keep = keep, Counted = Math.Max(plan.Counted, keep.Count) };
    }

    private ElementManifestStore? OpenManifest() {
        if (this._store is not { } store || this._lifetime is not { } lifetime) return null;
        try {
            var host = this.Kind == SourceKind.Host;
            if (host && DocumentClock.LastUncertainSeq(this.DocumentKey) > DocumentClock.LastSaveSeq(this.DocumentKey)) return null;
            using var version = Document.GetDocumentVersion(this.Doc);
            if (version.VersionGUID == Guid.Empty || version.NumberOfSaves < 1) return null;
            var worksets = host ? LinkedGeometryStore.OpenWorksets(this.Doc) : store.Worksets;
            var options = PrimaryDesignOptions(this.Doc);
            return new ElementManifestStore(store.SegmentDirectory, $"{version.VersionGUID:D}|{version.NumberOfSaves}",
                options.Length == 0 ? worksets : $"{worksets}|opt:{options}", lifetime, host, id => {
                    if (this.Doc.GetElement(id.ToElementId()) is not { } element) return null;
                    return this.Describe(element, this.SceneBounds(element), Ingest.Allowed(element), Demolished(element));
                });
        } catch (Exception ex) when (ex is not OperationCanceledException) {
            Log.Debug(ex, "Element manifest unavailable for {Document}", this.DocumentKey);
            return null;
        }
    }

    private static string PrimaryDesignOptions(Document doc) {
        try {
            using var collector = new FilteredElementCollector(doc).OfClass(typeof(DesignOption));
            var ids = new List<long>();
            foreach (var element in collector)
                if (element is DesignOption option && option.IsPrimary) ids.Add(option.Id.Value());
            if (ids.Count == 0) return string.Empty;
            ids.Sort();
            return string.Join(",", ids);
        } catch {
            return string.Empty;
        }
    }

    private static bool Demolished(Element element) =>
        element.HasPhases() && element.DemolishedPhaseId != ElementId.InvalidElementId;

    private Entry? Describe(Element element, ElementBounds? bounds, bool allowed, bool demolished) {
        try {
            var flags = (allowed ? Traits.Allowed : 0) | (demolished ? Traits.Demolished : 0);
            if (element is DirectShape) flags |= Traits.DirectShape;
            if (element is InsulationLiningBase) flags |= Traits.Insulation;
            if (element is Autodesk.Revit.DB.Mechanical.Duct or Autodesk.Revit.DB.Plumbing.Pipe
                or Autodesk.Revit.DB.Electrical.Conduit or Autodesk.Revit.DB.Electrical.CableTray) flags |= Traits.Run;
            if (element is ImportInstance) flags |= Traits.Import;
            var category = element.Category;
            return new Entry(element.Id.Value(), element.UniqueId, element.VersionGuid, bounds?.Source,
                category?.Id.Value() ?? -1, category?.Name ?? "<none>", flags);
        } catch (Exception ex) {
            Log.Debug(ex, "Element manifest metadata unavailable for {Document}", this.DocumentKey);
            return null;
        }
    }

    // A warm candidate owns no native wrapper and no mesh until its turn in scene distance order.
    internal sealed record Candidate(long Id, Element? Live, Entry? Cached, string? Address, ElementBounds? Bounds) {
        internal string UniqueId => this.Cached?.UniqueId ?? this.Live!.UniqueId;
        internal long? CategoryId => this.Cached?.CategoryId ?? this.Live?.Category?.Id.Value();
    }

    internal LinkedGeometryStore.Geometry Acquire(Candidate item, bool curves, Aabb? region, SceneBudget? budget,
        Ingest.SymbolMeshes symbols) {
        var element = item.Live;
        if (item.Address is { } address && this._store is { } store) {
            try {
                if (!store.IsOpen) this.OpenStore(symbols, budget);
                if (store.TryReadCached(address, item.Id, out var hit)) {
                    var placed = this.Stamp(hit);
                    this.Outcomes.Add(placed.Acquisition);
                    return placed;
                }
            } catch (SceneLimitException) {
                this.Outcomes.Add(new Acquisition(this.Placement, item.UniqueId, AcquisitionOutcome.Deferred, AcquisitionReason.Budget));
                throw;
            }
            // A record can disappear or fail verification between planning and decoding.
            // Only this residual id needs a native wrapper. Never reuse a stale classification.
            using var collector = new FilteredElementCollector(this.Doc, [item.Id.ToElementId()]).WhereElementIsNotElementType();
            element = collector.FirstElement();
            if (element is null || !Ingest.Allowed(element) || budget is not null && Demolished(element)
                || element.UniqueId != item.UniqueId) {
                var failed = new Acquisition(this.Placement, item.UniqueId, AcquisitionOutcome.Failed, AcquisitionReason.Unsupported);
                this.Outcomes.Add(failed);
                return new LinkedGeometryStore.Geometry([], [], failed);
            }
            var bounds = this.SceneBounds(element);
            return this.Acquire(element, curves, region, bounds?.Host, budget, symbols, bounds?.Source);
        }
        return this.Acquire(element!, curves, region, item.Bounds?.Host, budget, symbols, item.Bounds?.Source);
    }

    internal SceneReach ResolveWarm(ReachPlan plan, bool includeCurves, Aabb? crop = null, SceneBudget? budget = null) {
        this.CloseManifest();
        if (plan.Keep.Count != 0) this._manifest = this.OpenManifest();
        return this.Load(plan, excludeDemolished: budget is not null, includeCurves: includeCurves, crop: crop, budget: budget);
    }

    /// <summary>Resolve eligible ids before constructing the residual collector. Other representations
    /// still require live runs, family frames, link boxes and insulation ownership.</summary>
    internal SceneReach Load(ReachPlan plan, bool absorbRunInsulation = false, bool excludeDemolished = false,
        bool includeCurves = false, Aabb? crop = null, SceneBudget? budget = null) {
        var clock = System.Diagnostics.Stopwatch.StartNew();
        var excluded = plan.Excluded.ToDictionary(pair => pair.Key, pair => pair.Value, StringComparer.Ordinal);
        var kept = new List<Candidate>();
        var residual = new List<ElementId>();
        var rejected = 0;
        void Exclude(string reason) {
            excluded.TryGetValue(reason, out var count);
            excluded[reason] = count + 1;
        }
        foreach (var id in plan.Keep) {
            budget?.Check();
            if (this._manifest is { } manifest && manifest.TryGet(id.Value(), out var entry)) {
                if (excludeDemolished && entry.Demolished) { Exclude("demolished"); continue; }
                if (!entry.Allowed) continue;
                var store = this._store!;
                var host = entry.HostBox(store.Frame);
                // A boundary mesh needs native per-solid rejection before Medium/Fine selection.
                if ((!absorbRunInsulation || (entry.Flags & Traits.Insulation) == 0)
                    && (budget is null || host is not null) && (crop is null || host is { } h && crop.Value.Contains(h))
                    && store.CachedAddress(entry.UniqueId, entry.VersionGuid, includeCurves, entry.IsImport) is { } address
                    && store.MayHaveCached(address)) {
                    kept.Add(new Candidate(entry.ElementId, null, entry, address,
                        host is { } box ? new ElementBounds(box, entry.LocalBox!.Value, null) : null));
                    continue;
                }
            }
            residual.Add(id);
        }
        if (residual.Count != 0) {
            using var collector = new FilteredElementCollector(this.Doc, residual.OrderBy(id => id.Value()).ToList())
                .WhereElementIsNotElementType();
            foreach (var element in collector) {
                budget?.Check();
                var demolished = (excludeDemolished || this._manifest is not null) && Demolished(element);
                var allowed = Ingest.Allowed(element);
                var bounds = this._manifest is null ? null : this.SceneBounds(element);
                if (this._manifest is { } manifest && this.Describe(element, bounds, allowed, demolished) is { } entry)
                    manifest.Record(entry);
                if (excludeDemolished && demolished) { Exclude("demolished"); continue; }
                // Only a represented run absorbs its insulation. Keep missing hosts/sizes and
                // unsupported runs as native insulation meshes, including fitting insulation.
                if (absorbRunInsulation && element is InsulationLiningBase insulation
                    && element is Autodesk.Revit.DB.Mechanical.DuctInsulation or Autodesk.Revit.DB.Plumbing.PipeInsulation
                    && plan.Keep.Contains(insulation.HostElementId)
                    && this.Doc.GetElement(insulation.HostElementId) is { } host
                    && host is Autodesk.Revit.DB.Mechanical.Duct or Autodesk.Revit.DB.Plumbing.Pipe) {
                    using var insParam = host.get_Parameter(BuiltInParameter.RBS_REFERENCE_INSULATION_THICKNESS);
                    if (insParam?.AsDouble() == insulation.Thickness && Oriented.Run(host, this.Transform) is not null) {
                        Exclude("run-insulation");
                        continue;
                    }
                }
                if (allowed) kept.Add(new Candidate(element.Id.Value(), element, null, null, bounds));
                else rejected++;
            }
        }
        // The cold collector is id-seeded in ascending order. Keep the same tie break on mixed reads.
        if (this._manifest is not null) kept.Sort(static (a, b) => a.Id.CompareTo(b.Id));
        var iterate = clock.Elapsed.TotalMilliseconds;
        return new SceneReach(plan.Counted, kept, excluded, rejected, plan.QueryMilliseconds + plan.ExcludeMilliseconds + iterate,
            plan.QueryMilliseconds, plan.ExcludeMilliseconds, iterate);
    }

    /// <summary>
    ///     Classes that pass `CategoryType.Model` but are not context, excluded before iteration in every
    ///     source, each counted per read so every model proves what it matched (READING-REVIT, what passes as
    ///     geometry but is not): MEP centre-line helpers
    ///     (class Element), view-owned elements, CAD (model-level CAD is
    ///     disclosed, not drawn, until kaitpw rules), and the link classes Cleremont found.
    /// </summary>
    private static readonly (string Name, ElementFilter Match)[] Exclusions = [
        OfCategories("centre-line", Enum.GetValues(typeof(BuiltInCategory)).Cast<BuiltInCategory>()
            .Where(c => c.ToString().EndsWith("CenterLine", StringComparison.Ordinal)).ToArray()),
        ("view-specific", new ElementOwnerViewFilter(ElementId.InvalidElementId, true)),
        OfClasses("cad", typeof(ImportInstance)),
        OfCategories("sketch", BuiltInCategory.OST_SketchLines, BuiltInCategory.OST_Lines,
            BuiltInCategory.OST_RailingRailPathExtensionLines, BuiltInCategory.OST_RailingRailPathLines),
        OfCategories("curtain-grid", BuiltInCategory.OST_CurtainGrids, BuiltInCategory.OST_CurtainGridsWall,
            BuiltInCategory.OST_CurtainGridsRoof, BuiltInCategory.OST_CurtainGridsSystem, BuiltInCategory.OST_CurtainGridsCurtaSystem),
        OfCategories("separation", BuiltInCategory.OST_RoomSeparationLines, BuiltInCategory.OST_MEPSpaceSeparationLines),
        OfClasses("origin", typeof(BasePoint), typeof(InternalOrigin)),
        OfCategories("beam-system", BuiltInCategory.OST_StructuralFramingSystem),
        OfCategories("planting", BuiltInCategory.OST_Planting, BuiltInCategory.OST_Entourage),
        OfCategories("site", BuiltInCategory.OST_Topography, BuiltInCategory.OST_Toposolid, BuiltInCategory.OST_Mass),
        // Ingest.Allowed refuses these after loading; refusing them here first spends no load (326 in one SA 19 link read).
        OfCategories("non-geometry", BuiltInCategory.OST_Cameras, BuiltInCategory.OST_Levels, BuiltInCategory.OST_Grids,
            BuiltInCategory.OST_CLines, BuiltInCategory.OST_ReferenceLines, BuiltInCategory.OST_VolumeOfInterest,
            BuiltInCategory.OST_SectionBox, BuiltInCategory.OST_Matchline, BuiltInCategory.OST_Rooms, BuiltInCategory.OST_MEPSpaces,
            BuiltInCategory.OST_Areas, BuiltInCategory.OST_Views, BuiltInCategory.OST_Schedules, BuiltInCategory.OST_Sheets,
            BuiltInCategory.OST_DuctSystem, BuiltInCategory.OST_PipingSystem, BuiltInCategory.OST_ElectricalCircuit,
            BuiltInCategory.OST_SwitchSystem),
    ];

    private static readonly ElementFilter AnyExclusion = new LogicalOrFilter(Exclusions.Select(e => e.Match).ToList());

    /// <summary>
    ///     The context classes that yield no triangle (lines, datums, views, rooms; `Ingest.Allowed` refuses
    ///     view-owned elements other than imports), so a verb's answer is the same without loading them.
    /// </summary>
    private static readonly (string Name, ElementFilter Match)[] Triangleless = [
        .. Exclusions.Where(e => e.Name is "centre-line" or "sketch" or "curtain-grid" or "separation" or "origin" or "non-geometry"),
        ("view-specific", new LogicalAndFilter(new ElementOwnerViewFilter(ElementId.InvalidElementId, true),
            new ElementClassFilter(typeof(ImportInstance), true))),
    ];

    private static readonly ElementFilter AnyTriangleless = new LogicalOrFilter(Triangleless.Select(e => e.Match).ToList());

    private static (string, ElementFilter) OfCategories(string name, params BuiltInCategory[] categories) =>
        (name, new ElementMulticategoryFilter(categories.Distinct().ToList()));

    private static (string, ElementFilter) OfClasses(string name, params Type[] types) => (name, types.Length == 1
        ? new ElementClassFilter(types[0]) : new LogicalOrFilter(types.Select(t => (ElementFilter)new ElementClassFilter(t)).ToList()));

    private static Aabb Bounds(XYZ[] corners, Transform inverse) {
        var box = Aabb.Empty;
        var identity = inverse.IsIdentity;
        foreach (var corner in corners) {
            var p = identity ? corner : inverse.OfPoint(corner);
            double x = p.X, y = p.Y, z = p.Z;
            box = new Aabb(Math.Min(box.MinX, x), Math.Min(box.MinY, y), Math.Min(box.MinZ, z),
                Math.Max(box.MaxX, x), Math.Max(box.MaxY, y), Math.Max(box.MaxZ, z));
        }
        return box;
    }

    private static double Volume(Aabb b) => (b.MaxX - b.MinX) * (b.MaxY - b.MinY) * (b.MaxZ - b.MinZ);

    /// <summary>
    ///     Fewer outlines for the one reach query: two boxes merge when their union covers no more volume than the two
    ///     together. A merge only ever grows coverage, so nothing reach admitted is lost; the query's cost follows the
    ///     outline count (501 outlines over Chadds' host took 19.5 s). Neighbouring members' reach boxes overlap, so a
    ///     system collapses to a few boxes per straight stretch.
    ///     ponytail: O(n²) passes until stable; n is one system's members.
    /// </summary>
    internal static List<Aabb> Merge(List<Aabb> boxes) {
        for (var merged = true; merged;) {
            merged = false;
            for (var i = 0; i < boxes.Count; i++)
            for (var j = boxes.Count - 1; j > i; j--) {
                var union = boxes[i].Union(boxes[j]);
                if (Volume(union) > Volume(boxes[i]) + Volume(boxes[j])) continue;
                boxes[i] = union; boxes.RemoveAt(j); merged = true;
            }
        }
        return boxes;
    }

    private static BoundingBoxIntersectsFilter Intersecting(Aabb box) {
        using var outline = new Outline(new XYZ(box.MinX, box.MinY, box.MinZ), new XYZ(box.MaxX, box.MaxY, box.MaxZ));
        // One float ulp covers ingest rounding at the boundary; it only broadens the candidate gate.
        var magnitude = Math.Max(Math.Max(Math.Abs(box.MinX), Math.Abs(box.MaxX)),
            Math.Max(Math.Max(Math.Abs(box.MinY), Math.Abs(box.MaxY)),
                Math.Max(Math.Abs(box.MinZ), Math.Abs(box.MaxZ))));
        return new BoundingBoxIntersectsFilter(outline, Math.Max(1, magnitude) * Math.Pow(2, -23));
    }

    internal readonly record struct ElementBounds(Aabb Host, Aabb Source, SceneOrientedBox? Link);

    internal ElementBounds? SceneBounds(Element element, bool linkBox = false) {
        try {
            using var bounds = element.get_BoundingBox(null);
            if (bounds is null) return null;
            using var local = bounds.Transform;
            using var frame = this.Transform.Multiply(local);
            var host = bounds.InFrame(frame);
            if (!Finite(host.MinX) || !Finite(host.MinY) || !Finite(host.MinZ)
                || !Finite(host.MaxX) || !Finite(host.MaxY) || !Finite(host.MaxZ)
                || host.MinX > host.MaxX || host.MinY > host.MaxY || host.MinZ > host.MaxZ) return null;
            var source = this.Kind == SourceKind.Host ? host : bounds.InFrame(local);
            var link = linkBox && this.Kind != SourceKind.Host && element is DirectShape ? Oriented.Link(bounds, frame) : null;
            return new ElementBounds(host, source, link);
        } catch { return null; }

        static bool Finite(double v) => !double.IsNaN(v) && !double.IsInfinity(v);
    }

    public Handle HandleFor(PrimRow row) => new(
        this.DocumentKey, row.ElementId, row.UniqueId, this.LinkInstanceId, row.Category, row.Kind,
        row.Layer, row.Extrusion, row.HeightRole, this.LinkInstanceUniqueId);
}

/// <param name="Counted">Ids inside reach before any exclusion; counting loads nothing.</param>
/// <param name="Excluded">Ids inside reach per exclusion class; classes can overlap, so they need not sum.</param>
/// <param name="RejectedAfterLoad">Kept by every quick filter, then refused by <see cref="Ingest.Allowed" />: loaded for nothing.</param>
/// <param name="QueryMilliseconds">The one reach query; ExcludeMilliseconds the class queries; IterateMilliseconds the loads.</param>
internal sealed record SceneReach(int Counted, IReadOnlyList<Partition.Candidate> Kept, IReadOnlyDictionary<string, int> Excluded,
    int RejectedAfterLoad, double Milliseconds, double QueryMilliseconds, double ExcludeMilliseconds, double IterateMilliseconds);

/// <summary>What one source's reach query found, before anything is loaded: the ids a read would walk.</summary>
/// <param name="Counted">Ids inside reach before any exclusion.</param>
/// <param name="Keep">Ids that survive every exclusion class: the elements a read would load.</param>
internal sealed record ReachPlan(Partition Source, int Counted, IReadOnlyCollection<ElementId> Keep, IReadOnlyDictionary<string, int> Excluded,
    double QueryMilliseconds, double ExcludeMilliseconds) {
    public static ReachPlan Empty(Partition source) => new(source, 0, [], new Dictionary<string, int>(), 0, 0);
}
