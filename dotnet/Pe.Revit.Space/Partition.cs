using System.Threading;
using Pe.Revit.Loader.Documents;
using Pe.Space.Ifc;
namespace Pe.Revit.Space;

internal sealed class Partition {
    private Tri[] _tris = [];
    private PrimRow[] _prims = [];
    private int[] _start = [0];
    private readonly long? _hostRevisionOverride;
    private SourceContentScope? _sessionScope;
    private GeometryLedger.SourceLedger? _ledger;
    private bool _ifcResolved;
    private IfcDocument? _ifcDoc;

    public Partition(int source, Document doc, SourceKind kind, long? linkInstanceId, Transform transform, long? hostRevision = null, string? linkInstanceUniqueId = null) {
        this.Source = source;
        this.Doc = doc;
        this.Kind = kind;
        this.LinkInstanceId = linkInstanceId;
        this.LinkInstanceUniqueId = linkInstanceUniqueId;
        this.Transform = transform;
        this.DocumentKey = PeDocumentIdentity.KeyOf(doc).Value;
        this.Placement = new Placement(this.DocumentKey, linkInstanceUniqueId);
        this.Bvh = Bvh.Build([]);
        this._hostRevisionOverride = kind == SourceKind.Host ? hostRevision : null;
    }

    public int Source { get; }
    public Document Doc { get; }
    public SourceKind Kind { get; }
    public long? LinkInstanceId { get; }
    public string? LinkInstanceUniqueId { get; }
    public Transform Transform { get; }
    public string DocumentKey { get; }
    internal Placement Placement { get; set; } = null!;
    internal sealed class SceneData {
        internal readonly List<Acquisition> Outcomes = [];
        internal readonly Dictionary<string, Aabb> KnownBounds = new(StringComparer.Ordinal);
        internal readonly List<CapturedElement> Captured = [];
    }
    internal SceneData Data { get; set; } = new();
    internal List<Acquisition> Outcomes => this.Data.Outcomes;
    internal Dictionary<string, Aabb> KnownBounds => this.Data.KnownBounds;
    internal List<SpaceAcquisitionStore.RegionEntry> SessionEntries { get; } = [];
    internal List<CapturedElement> Captured => this.Data.Captured;
    internal int SessionHits { get; private set; }
    internal bool IfcResolved => this._ifcResolved;
    internal IfcDocument? IfcDoc => this._ifcDoc;
    internal string? IfcMode => !this._ifcResolved || this.Kind != SourceKind.IfcLink ? null : this._ifcDoc is not null ? "ifc-direct" : "native-fallback";
    internal string? IfcFallbackReason { get; private set; }
    internal bool CanUseSession => !this.Doc.IsModifiable;

    internal IfcDocument? ResolveIfc(SceneBudget? budget = null, CancellationToken cancellationToken = default) {
        if (!this._ifcResolved) {
            if (this.Kind == SourceKind.IfcLink)
                (this._ifcDoc, this.IfcFallbackReason) = IfcLinkSource.Resolve(this, budget, cancellationToken);
            this._ifcResolved = true;
        }
        return this._ifcDoc;
    }
    internal bool HasValidatedBasis => this._sessionScope is not null;
    internal SourceContentScope SessionScope =>
        this._sessionScope ??= SpaceAcquisitionStore.ScopeOf(this.Doc, this._hostRevisionOverride);
    internal GeometryLedger.SourceLedger Ledger =>
        this._ledger ??= GeometryLedger.BeginSource(this.SessionScope.Basis);
    internal int LedgerTouches => this._ledger?.Touches ?? 0;
    internal double LedgerMilliseconds => this._ledger?.Milliseconds ?? 0;
    internal bool Wants(Filter filter, PrimRow row) => filter.Wants(row, this.DocumentKey, this.Placement);
    internal Aabb? KnownBox(string uniqueId) => this.KnownBounds.TryGetValue(uniqueId, out var box) ? box : null;

    public Tri[] Tris => this._tris;
    public PrimRow[] Prims => this._prims;

    public int[] Starts => this._start;

    public IReadOnlyList<string> Categories => this._categories;
    private List<string> _categories = [];
    public Bvh Bvh { get; private set; }
    public int Skipped { get; private set; }

    public void Build(long epoch, IEnumerable<Element>? elements = null, bool includeCurves = true, bool partsOfEmpty = false) {
        var sink = new List<Tri>();
        var rows = new List<PrimRow>();
        this.Skipped = 0;
        this.SessionHits = 0;
        this.Outcomes.Clear();
        this.KnownBounds.Clear();
        this.SessionEntries.Clear();
        this.Captured.Clear();
        var symbols = new Ingest.SymbolMeshes();
        var parts = new List<Element>();
        void Read(Element element) {
            if (!Ingest.Allowed(element)) { this.Skipped++; return; }
            if (this.ReadElement(element, sink, rows, includeCurves, symbols) > 0) return;
            this.Skipped++;
            if (partsOfEmpty && element is FamilyInstance family) parts.AddRange(family.GetSubComponentIds().Select(this.Doc.GetElement));
        }
        foreach (var element in elements ?? new FilteredElementCollector(this.Doc).WhereElementIsNotElementType()) Read(element);
        for (var i = 0; i < parts.Count; i++)
            if (this._inside.Add(parts[i].Id)) Read(parts[i]);
        this.Adopt(sink.ToArray(), rows.ToArray());
    }

    private HashSet<ElementId> _inside = [];

    internal IEnumerable<WorldFound> Found(IReadOnlyCollection<BuiltInCategory> categories, Aabb scope) {
        using var collector = new FilteredElementCollector(this.Doc).WhereElementIsNotElementType().WherePasses(new ElementMulticategoryFilter(categories.ToList()));
        var outcomes = this.Outcomes.ToDictionary(o => o.SubjectUniqueId, o => o.Outcome);
        foreach (var element in collector) {
            var box = this.SceneBounds(element);
            if (!this._inside.Contains(element.Id) && (box is not null
                || ((element as FamilyInstance)?.Host is { } host && this.SceneBounds(host) is { } around && !around.Overlaps(scope)))) continue;
            yield return new(this.Source, element, box, outcomes.TryGetValue(element.UniqueId, out var outcome) ? outcome : null);
        }
    }

    internal void AdoptReused(Tri[] tris, PrimRow[] prims, IReadOnlyList<Acquisition> outcomes, IReadOnlyList<CapturedElement> captured, bool buildIndex = true) {
        this.Skipped = 0;
        this.Outcomes.Clear();
        this.Outcomes.AddRange(outcomes);
        this.KnownBounds.Clear();
        this.SessionEntries.Clear();
        this.Captured.Clear();
        this.Captured.AddRange(captured);
        foreach (var row in prims) this.RecordKnownBounds(row.UniqueId, row.Box);
        this.Adopt(tris, prims, buildIndex);
    }

    private int ReadElement(Element element, List<Tri> sink, List<PrimRow> rows, bool includeCurves, Ingest.SymbolMeshes symbols) {
        if (this.CanUseSession) {
            var scope = this.SessionScope;
            var key = SpaceAcquisitionStore.KeyOf(this.DocumentKey, element, includeCurves);
            if (SpaceAcquisitionStore.TryGet(scope, key, out var local)) this.SessionHits++;
            else {
                local = this.CaptureLocal(element, includeCurves, null, symbols);
                SpaceAcquisitionStore.Record(scope, key, local);
            }
            var (placedRows, placedTris) = SpaceAcquisitionStore.Place(local, this.Source, this.Transform, includeCurves);
            var acquisition = new Acquisition(this.Placement, element.UniqueId, local.Outcome, local.Reason);
            return this.AppendCaptured(element, placedRows, placedTris, acquisition, sink, rows, includeCurves, scope, key, local);
        }
        var read = new GeometryRead();
        var startRow = rows.Count;
        var count = Ingest.Element(element, this.Source, rows.Count, sink, this.Transform, rows, read, includeCurves, ledger: this.Ledger);
        var outcome = read.Finish(this.Placement, element.UniqueId, count);
        this.Outcomes.Add(outcome);
        this.Captured.Add(new CapturedElement(element.Id.Value(), element.UniqueId, element.Category?.Name, null, null, outcome));
        Aabb? hostBox = null;
        for (var i = startRow; i < rows.Count; i++) hostBox = hostBox?.Union(rows[i].Box) ?? rows[i].Box;
        if (hostBox is null || outcome.Outcome == AcquisitionOutcome.Partial) hostBox = this.SceneBounds(element);
        if (hostBox is { } known) this.RecordKnownBounds(element.UniqueId, known);
        return count;
    }

    private SpaceAcquisitionStore.LocalGeometry CaptureLocal(
        Element element, bool includeCurves, SceneBudget? budget, Ingest.SymbolMeshes symbols,
        IfcDocument? ifcDoc = null, IfcProductInfo? ifcProduct = null
    ) {
        if (ifcDoc is not null && ifcProduct is not null) {
            budget?.Check();
            try {
                if (element.ElementBounds(Transform.Identity) is { } expectedBox) {
                    var tess = ifcDoc.Tessellate(ifcProduct);
                    if (tess.Omission == IfcOmissionReason.None && tess.Triangles.Length > 0
                        && BoxCoverage.IsValid(tess.Bounds)
                        && IfcFrameCheck.MaxFaceDelta(expectedBox, tess.Bounds) <= IfcFrameCheck.ToleranceFt) {
                        var ifcTris = new List<Tri>(tess.Triangles.Length);
                        var box = Aabb.Empty;
                        foreach (var t in tess.Triangles) {
                            var tri = new Tri { A = Triangle3.Pack(t.A), B = Triangle3.Pack(t.B), C = Triangle3.Pack(t.C), Prim = 0 };
                            if (tri.IsDegenerate) continue;
                            ifcTris.Add(tri);
                            box = box.Include(tri.A).Include(tri.B).Include(tri.C);
                        }
                        if (ifcTris.Count > 0) {
                            budget?.Mesh(ifcTris.Count, 0);
                            budget?.Observe();
                            var row = new PrimRow(0, element.Id.Value(), element.UniqueId, element.Category?.Name ?? "<none>",
                                tess.IsSolid ? PrimKind.Solid : PrimKind.Mesh, box, ifcTris.Count,
                                HeightRole: HeightRoles.Of(element.Category?.Id.Value(), element is ImportInstance),
                                Extent: expectedBox.Union(box));
                            return new SpaceAcquisitionStore.LocalGeometry([row], ifcTris.ToArray(), AcquisitionOutcome.Approximate, AcquisitionReason.None);
                        }
                    }
                }
            } catch (SceneLimitException) { throw; }
            catch (OperationCanceledException) { throw; }
            catch (Exception ex) {
                Serilog.Log.Debug(ex, "IFC element fallback to native for {UniqueId} ({IfcGuid})", element.UniqueId, ifcProduct.GlobalId);
            }
        }
        var triangles = new List<Tri>();
        var rows = new List<PrimRow>();
        var read = new GeometryRead();
        Ingest.Element(element, 0, 0, triangles, Transform.Identity, rows, read, includeCurves, budget: budget, symbols: symbols, ledger: this.Ledger);
        var outcome = read.Finish(this.Placement, element.UniqueId, rows.Count);
        return new SpaceAcquisitionStore.LocalGeometry(rows.ToArray(), triangles.ToArray(), outcome.Outcome, outcome.Reason);
    }

    private int AppendCaptured(
        Element element,
        PrimRow[] capturedRows,
        Tri[] capturedTriangles,
        Acquisition acquisition,
        List<Tri> sink,
        List<PrimRow> rows,
        bool includeCurves,
        SourceContentScope sessionScope,
        ObservationKey? sessionKey,
        SpaceAcquisitionStore.LocalGeometry? local
    ) {
        this.Outcomes.Add(acquisition);
        this.Captured.Add(new CapturedElement(element.Id.Value(), element.UniqueId, element.Category?.Name, sessionKey, local, acquisition,
            element.Category?.Id.Value(), HeightRoles.Of(element.Category?.Id.Value(), element is ImportInstance)));
        var added = SpaceAcquisitionStore.AppendRows(capturedRows, capturedTriangles, rows, sink, includeCurves, this.Source, out var hostBox);
        if (hostBox is null || acquisition.Outcome == AcquisitionOutcome.Partial) hostBox = this.SceneBounds(element);
        if (hostBox is { } known) this.RecordKnownBounds(element.UniqueId, known);
        if (sessionKey is not null) {
            foreach (var row in capturedRows)
                if (row.Extent is { } extent) hostBox = hostBox?.Union(extent) ?? extent;
            var entryKey = acquisition.Outcome == AcquisitionOutcome.Acquired && capturedRows.Length > 0 ? sessionKey : null;
            this.SessionEntries.Add(new SpaceAcquisitionStore.RegionEntry(
                this.Placement, entryKey, sessionScope, acquisition, element.Id.Value(), element.Category?.Name, hostBox));
        }
        return added;
    }

    internal void RecordKnownBounds(string uniqueId, Aabb box) {
        this.KnownBounds[uniqueId] = this.KnownBounds.TryGetValue(uniqueId, out var existing) ? existing.Union(box) : box;
    }

    internal SpaceAcquisitionStore.CapturedGeometry CaptureScene(
        Element element,
        SceneBudget budget,
        Ingest.SymbolMeshes symbols,
        SpaceAcquisitionStore.ReplayPrefix prefix,
        out bool hit,
        out bool cachedInSession,
        Action<ObservationKey>? onRecorded = null,
        bool allowIfc = false,
        CancellationToken cancellationToken = default
    ) {
        hit = false;
        cachedInSession = false;
        var ifcDoc = allowIfc ? this.ResolveIfc(budget, cancellationToken) : null;
        IfcProductInfo? ifcProd = ifcDoc is not null && IfcLinkSource.TryGetProduct(ifcDoc, element, out var prod) ? prod : null;
        var nativeKey = SpaceAcquisitionStore.KeyOf(this.DocumentKey, element, includeCurves: false, isIfc: false);
        var ifcKey = ifcProd is not null ? SpaceAcquisitionStore.KeyOf(this.DocumentKey, element, includeCurves: false, isIfc: true) : null;
        var key = ifcKey ?? nativeKey;
        SpaceAcquisitionStore.LocalGeometry local;
        if (this.CanUseSession) {
            if (SpaceAcquisitionStore.TryGet(this.SessionScope, nativeKey, out var cachedNative)) {
                key = nativeKey;
                local = cachedNative;
                hit = true;
                cachedInSession = true;
                this.SessionHits++;
            } else if (ifcKey is not null && SpaceAcquisitionStore.TryGet(this.SessionScope, ifcKey, out var cachedIfc)) {
                local = cachedIfc;
                hit = true;
                cachedInSession = true;
                this.SessionHits++;
            } else {
                local = this.CaptureLocal(element, includeCurves: false, budget, symbols, ifcDoc, ifcProd);
                if (ifcKey is not null && local.Outcome != AcquisitionOutcome.Approximate) key = nativeKey;
                cachedInSession = SpaceAcquisitionStore.Record(this.SessionScope, key, local, onRecorded);
            }
            prefix.Add(this.SessionScope, key);
        } else {
            local = this.CaptureLocal(element, includeCurves: false, budget, symbols, ifcDoc, ifcProd);
            if (ifcKey is not null && local.Outcome != AcquisitionOutcome.Approximate) key = nativeKey;
            prefix.Unsessioned();
        }
        var placed = SpaceAcquisitionStore.PlaceForScene(local, this.Source, this.Placement, this.Transform, key.UniqueId);
        this.Captured.Add(new CapturedElement(element.Id.Value(), key.UniqueId, element.Category?.Name, key, local, placed.Acquisition,
            element.Category?.Id.Value(), HeightRoles.Of(element.Category?.Id.Value(), element is ImportInstance)));
        return placed;
    }

    internal IReadOnlyList<Aabb> Boxes(BuiltInCategory category) {
        using var collector = new FilteredElementCollector(this.Doc).OfCategory(category).WhereElementIsNotElementType();
        return collector.Select(this.SceneBounds).OfType<Aabb>().ToList();
    }

    internal ReachPlan Plan(IReadOnlyList<XYZ[]> reach, XYZ[] bound, IReadOnlyCollection<BuiltInCategory>? only = null) {
        var clock = System.Diagnostics.Stopwatch.StartNew();
        if (reach.Count == 0) return ReachPlan.Empty(this);
        using var inverse = this.Transform.Inverse;
        var limit = Bounds(bound.Select(inverse.OfPoint));
        var local = Merge(reach.Select(corners => Clamp(Bounds(corners.Select(inverse.OfPoint)), limit))
            .Where(box => box.Min.X <= box.Max.X && box.Min.Y <= box.Max.Y && box.Min.Z <= box.Max.Z).ToList());
        if (local.Count == 0) return ReachPlan.Empty(this);
        var boxes = local.Select(box => (ElementFilter)Intersecting(box)).ToList();
        using var extent = Intersecting(local.Aggregate(Union));
        var near = boxes.Count == 1 ? boxes[0] : new LogicalOrFilter(boxes);
        HashSet<ElementId> inside;
        using (var collector = new FilteredElementCollector(this.Doc).WhereElementIsNotElementType()) {
            if (only is not null) collector.WherePasses(new ElementMulticategoryFilter(only.ToList()));
            inside = [.. collector.WherePasses(extent).WherePasses(near).ToElementIds()];
        }
        this._inside = inside;
        var queried = clock.Elapsed.TotalMilliseconds;
        if (boxes.Count > 1) near.Dispose();
        foreach (var box in boxes) box.Dispose();
        var excluded = new Dictionary<string, int>(StringComparer.Ordinal);
        var keep = new HashSet<ElementId>(inside);
        if (inside.Count > 0) {
            ICollection<ElementId> any;
            using (var collector = new FilteredElementCollector(this.Doc, inside).WherePasses(AnyTriangleless))
                any = collector.ToElementIds();
            keep.ExceptWith(any);
            foreach (var (name, match) in any.Count == 0 ? [] : Triangleless) {
                using var collector = new FilteredElementCollector(this.Doc, any).WherePasses(match);
                var hits = collector.GetElementCount();
                if (hits > 0) excluded[name] = hits;
            }
        }
        var classified = clock.Elapsed.TotalMilliseconds;
        return new ReachPlan(this, inside.Count, keep, excluded, queried, classified - queried);
    }

    internal ReachPlan PlanAll() {
        using var collector = new FilteredElementCollector(this.Doc).WhereElementIsNotElementType();
        var inside = new HashSet<ElementId>(collector.ToElementIds());
        var keep = new HashSet<ElementId>(inside);
        if (inside.Count > 0) {
            using var skip = new FilteredElementCollector(this.Doc, inside).WherePasses(AnyTriangleless);
            keep.ExceptWith(skip.ToElementIds());
        }
        return ReachPlan.Empty(this) with { Counted = inside.Count, Keep = keep.ToArray() };
    }

    internal ReachPlan WithImports(ReachPlan plan, Aabb scope) {
        using var imports = new FilteredElementCollector(this.Doc).OfClass(typeof(ImportInstance));
        var keep = new HashSet<ElementId>(plan.Keep);
        foreach (var element in imports)
            if (Ingest.Allowed(element) && this.SceneBounds(element) is { } b && b.ImportReach(scope).Overlaps(scope))
                keep.Add(element.Id);
        return plan with { Keep = keep, Counted = Math.Max(plan.Counted, keep.Count) };
    }

    internal SceneReach Load(ReachPlan plan) {
        var clock = System.Diagnostics.Stopwatch.StartNew();
        var keep = plan.Keep;
        var kept = new List<Element>();
        var rejected = 0;
        if (keep.Count > 0) {
            // FOOTGUN: Revit refuses to iterate an ID-seeded collector without an applied filter.
            using var collector = new FilteredElementCollector(this.Doc, keep.OrderBy(id => id.Value()).ToList())
                .WhereElementIsNotElementType();
            foreach (var element in collector) {
                if (Ingest.Allowed(element)) kept.Add(element); else rejected++;
            }
        }
        var iterate = clock.Elapsed.TotalMilliseconds;
        return new SceneReach(plan.Counted, kept, plan.Excluded, rejected, plan.QueryMilliseconds + plan.ExcludeMilliseconds + iterate,
            plan.QueryMilliseconds, plan.ExcludeMilliseconds, iterate);
    }

    private static readonly (string Name, ElementFilter Match)[] Triangleless = [
        OfCategories("centre-line", Enum.GetValues(typeof(BuiltInCategory)).Cast<BuiltInCategory>()
            .Where(c => c.ToString().EndsWith("CenterLine", StringComparison.Ordinal)).ToArray()),
        OfCategories("sketch", BuiltInCategory.OST_SketchLines, BuiltInCategory.OST_Lines,
            BuiltInCategory.OST_RailingRailPathExtensionLines, BuiltInCategory.OST_RailingRailPathLines),
        OfCategories("curtain-grid", BuiltInCategory.OST_CurtainGrids, BuiltInCategory.OST_CurtainGridsWall,
            BuiltInCategory.OST_CurtainGridsRoof, BuiltInCategory.OST_CurtainGridsSystem, BuiltInCategory.OST_CurtainGridsCurtaSystem),
        OfCategories("separation", BuiltInCategory.OST_RoomSeparationLines, BuiltInCategory.OST_MEPSpaceSeparationLines),
        OfClasses("origin", typeof(BasePoint), typeof(InternalOrigin)),
        OfCategories("non-geometry", BuiltInCategory.OST_Cameras, BuiltInCategory.OST_Levels, BuiltInCategory.OST_Grids,
            BuiltInCategory.OST_CLines, BuiltInCategory.OST_ReferenceLines, BuiltInCategory.OST_VolumeOfInterest,
            BuiltInCategory.OST_SectionBox, BuiltInCategory.OST_Matchline, BuiltInCategory.OST_Rooms, BuiltInCategory.OST_MEPSpaces,
            BuiltInCategory.OST_Areas, BuiltInCategory.OST_Views, BuiltInCategory.OST_Schedules, BuiltInCategory.OST_Sheets,
            BuiltInCategory.OST_DuctSystem, BuiltInCategory.OST_PipingSystem, BuiltInCategory.OST_ElectricalCircuit,
            BuiltInCategory.OST_SwitchSystem),
        ("view-specific", new LogicalAndFilter(new ElementOwnerViewFilter(ElementId.InvalidElementId, true),
            new ElementClassFilter(typeof(ImportInstance), true))),
    ];

    private static readonly ElementFilter AnyTriangleless = new LogicalOrFilter(Triangleless.Select(e => e.Match).ToList());

    internal static bool IsObstacleCandidate(Element element) =>
        element is not ElementType and not RevitLinkInstance
        && !AnyTriangleless.PassesFilter(element) && Ingest.Allowed(element);

    private static (string, ElementFilter) OfCategories(string name, params BuiltInCategory[] categories) =>
        (name, new ElementMulticategoryFilter(categories.Distinct().ToList()));

    private static (string, ElementFilter) OfClasses(string name, params Type[] types) => (name, types.Length == 1
        ? new ElementClassFilter(types[0]) : new LogicalOrFilter(types.Select(t => (ElementFilter)new ElementClassFilter(t)).ToList()));

    private static (XYZ Min, XYZ Max) Bounds(IEnumerable<XYZ> corners) {
        double minX = double.MaxValue, minY = double.MaxValue, minZ = double.MaxValue;
        double maxX = double.MinValue, maxY = double.MinValue, maxZ = double.MinValue;
        foreach (var p in corners) {
            minX = Math.Min(minX, p.X); minY = Math.Min(minY, p.Y); minZ = Math.Min(minZ, p.Z);
            maxX = Math.Max(maxX, p.X); maxY = Math.Max(maxY, p.Y); maxZ = Math.Max(maxZ, p.Z);
        }
        return (new XYZ(minX, minY, minZ), new XYZ(maxX, maxY, maxZ));
    }

    private static (XYZ Min, XYZ Max) Union((XYZ Min, XYZ Max) a, (XYZ Min, XYZ Max) b) => (
        new XYZ(Math.Min(a.Min.X, b.Min.X), Math.Min(a.Min.Y, b.Min.Y), Math.Min(a.Min.Z, b.Min.Z)),
        new XYZ(Math.Max(a.Max.X, b.Max.X), Math.Max(a.Max.Y, b.Max.Y), Math.Max(a.Max.Z, b.Max.Z)));

    private static (XYZ Min, XYZ Max) Clamp((XYZ Min, XYZ Max) a, (XYZ Min, XYZ Max) b) => (
        new XYZ(Math.Max(a.Min.X, b.Min.X), Math.Max(a.Min.Y, b.Min.Y), Math.Max(a.Min.Z, b.Min.Z)),
        new XYZ(Math.Min(a.Max.X, b.Max.X), Math.Min(a.Max.Y, b.Max.Y), Math.Min(a.Max.Z, b.Max.Z)));

    private static double Volume((XYZ Min, XYZ Max) b) => (b.Max.X - b.Min.X) * (b.Max.Y - b.Min.Y) * (b.Max.Z - b.Min.Z);

    internal static List<(XYZ Min, XYZ Max)> Merge(List<(XYZ Min, XYZ Max)> boxes) {
        for (var merged = true; merged;) {
            merged = false;
            for (var i = 0; i < boxes.Count; i++)
            for (var j = boxes.Count - 1; j > i; j--) {
                var union = Union(boxes[i], boxes[j]);
                if (Volume(union) > Volume(boxes[i]) + Volume(boxes[j])) continue;
                boxes[i] = union; boxes.RemoveAt(j); merged = true;
            }
        }
        return boxes;
    }

    private static BoundingBoxIntersectsFilter Intersecting((XYZ Min, XYZ Max) box) {
        using var outline = new Outline(box.Min, box.Max);
        var magnitude = new[] { box.Min.X, box.Min.Y, box.Min.Z, box.Max.X, box.Max.Y, box.Max.Z }.Max(Math.Abs);
        return new BoundingBoxIntersectsFilter(outline, Math.Max(1, magnitude) * Math.Pow(2, -23));
    }

    internal Aabb? SceneBounds(Element element) => element.ElementBounds(this.Transform);

    private void Adopt(Tri[] tris, PrimRow[] prims, bool buildIndex = true) {
        var start = new int[prims.Length + 1];
        for (var i = 0; i < prims.Length; i++) start[i + 1] = start[i] + prims[i].Triangles;

        this._tris = tris;
        this._prims = prims;
        this._start = start;
        this._categories = prims.Select(p => p.Category).Distinct(StringComparer.OrdinalIgnoreCase)
            .OrderBy(c => c, StringComparer.OrdinalIgnoreCase).ToList();
        this.Bvh = Bvh.Build(buildIndex ? tris : []);
    }

    public Handle HandleFor(PrimRow row) =>
        SpatialEvidenceRules.BuildHandle(this.DocumentKey, this.Placement, this.LinkInstanceId, row);
}

internal sealed record SceneReach(int Counted, IReadOnlyList<Element> Kept, IReadOnlyDictionary<string, int> Excluded,
    int RejectedAfterLoad, double Milliseconds, double QueryMilliseconds, double ExcludeMilliseconds, double IterateMilliseconds);

internal sealed record ReachPlan(Partition Source, int Counted, IReadOnlyCollection<ElementId> Keep, IReadOnlyDictionary<string, int> Excluded,
    double QueryMilliseconds, double ExcludeMilliseconds) {
    public static ReachPlan Empty(Partition source) => new(source, 0, [], new Dictionary<string, int>(), 0, 0);
}
