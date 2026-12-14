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
internal sealed partial class Partition {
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

    private static bool CanCacheStraddler(Element element, Aabb? bounds) {
        if (bounds is not { } b) return false;
        // Never cache whole-building mega-elements (>200 ft) on a small crop, and keep host DirectShape
        // multi-body scoping (SpaceHostContextCacheProofTests) intact on cold misses.
        var span = Math.Max(Math.Max(b.MaxX - b.MinX, b.MaxY - b.MinY), b.MaxZ - b.MinZ);
        return span <= 200.0 && element is not DirectShape;
    }

    /// <summary>Acquire one element in host coordinates. The store only sees whole, source-neutral geometry.
    /// Boundary elements need native per-solid rejection before detail selection or scene budget accounting.</summary>
    internal LinkedGeometryStore.Geometry Acquire(Element element, bool includeCurves, Aabb? region, Aabb? knownBounds,
        SceneBudget? budget, Ingest.SymbolMeshes? symbols, Aabb? sourceBounds = null) {
        LinkedGeometryStore.Geometry geometry;
        try {
            var whole = region is null
                || knownBounds is { } box && region.Value.Contains(box)
                || (this.Kind != SourceKind.Host && knownBounds is { } lb && Math.Max(Math.Max(lb.MaxX - lb.MinX, lb.MaxY - lb.MinY), lb.MaxZ - lb.MinZ) <= 200.0)
                || CanCacheStraddler(element, knownBounds);
            if (this.CanUseStoreFor(element)) {
                var store = this._store!;
                if (whole) {
                    if (!store.IsOpen) this.OpenStore(symbols, budget);
                    // A rotated host AABB cannot recover the original link envelope for Medium/Fine selection.
                    var local = this.Kind == SourceKind.Host ? knownBounds : sourceBounds;
                    geometry = store.Read(element, includeCurves, () => this.Capture(element, includeCurves, budget, symbols, local));
                    geometry = this.Stamp(geometry);
                } else if ((this.Kind != SourceKind.Host || element is not DirectShape)
                    && store.CachedAddress(element.UniqueId, element.VersionGuid, includeCurves, element is ImportInstance) is { } cachedAddr
                    && store.MayHaveCached(cachedAddr)) {
                    // Already-cached whole geometry can be served in 0 native calls and clipped in managed memory.
                    if (!store.IsOpen) this.OpenStore(symbols, budget);
                    if (store.TryReadCached(cachedAddr, element.Id.Value(), out var cachedGeom))
                        geometry = this.Stamp(cachedGeom);
                    else
                        geometry = this.Extract(element, includeCurves, this.Source, this.Transform, region, knownBounds, budget, symbols);
                } else {
                    geometry = this.Extract(element, includeCurves, this.Source, this.Transform, region, knownBounds, budget, symbols);
                }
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
                if (!entry.Allowed) { rejected++; continue; }
                var store = this._store!;
                var host = entry.HostBox(store.Frame);
                // Link boundary-straddlers already cached whole in .pseg resolve via zero-inflation .pman and clip
                // in managed memory; host boundary-straddlers keep crop containment so multi-body DirectShapes preserve per-solid scoping.
                if ((!absorbRunInsulation || (entry.Flags & Traits.Insulation) == 0)
                    && (budget is null || host is not null)
                    && (crop is null || this.Kind != SourceKind.Host || host is { } h && crop.Value.Contains(h))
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
