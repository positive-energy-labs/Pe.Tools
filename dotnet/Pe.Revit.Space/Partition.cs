using System.Threading;
using Pe.Revit.Loader.Documents;
using Pe.Space.Ifc;
namespace Pe.Revit.Space;

/// <summary>One operation's source triangles, tags, and query tree.</summary>
internal sealed class Partition {
    private Tri[] _tris = [];
    private PrimRow[] _prims = [];
    private int[] _start = [0];
    private readonly long? _hostRevisionOverride;
    private SourceContentScope? _sessionScope;
    private GeometryLedger.SourceLedger? _ledger;
    private bool _ifcResolved;
    private IfcDocument? _ifcDoc;

    /// <param name="hostRevision">The host revision this operation observed; session memory is scoped to exactly it.</param>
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
    // Only the managed evidence follows an acquisition across API holds. Rebind the native
    // partition from the newly attested world on every continuation.
    internal sealed class SceneData {
        internal readonly List<Acquisition> Outcomes = [];
        internal readonly Dictionary<string, Aabb> KnownBounds = new(StringComparer.Ordinal);
        internal readonly List<CapturedElement> Captured = [];
    }
    internal SceneData Data { get; set; } = new();
    internal List<Acquisition> Outcomes => this.Data.Outcomes;
    internal Dictionary<string, Aabb> KnownBounds => this.Data.KnownBounds;
    internal List<SpaceAcquisitionStore.RegionEntry> SessionEntries { get; } = [];
    /// <summary>Every element this operation read, with its whole source-local capture when it has one: what a staged
    ///     <see cref="SpaceSnapshot" /> exports, taken during the acquisition, never from evictable session memory later.</summary>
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

    /// <summary>Prefix offsets into <see cref="Tris" />: row i owns [Starts[i], Starts[i + 1]).
    /// Exposed so a verb can reject a whole element by its Box before touching a triangle.</summary>
    public int[] Starts => this._start;

    /// <summary>The distinct categories this partition holds, derived once per Adopt so that
    /// resolving an unfiltered answer costs nothing per call.</summary>
    public IReadOnlyList<string> Categories => this._categories;
    private List<string> _categories = [];
    public Bvh Bvh { get; private set; }
    public int Skipped { get; private set; }

    /// <summary>The verb ingest: every given element whole, curves included, then the query tree. Without
    ///     <paramref name="elements" /> it walks the whole document, which only status, rows and tree ask for.</summary>
    public void Build(long epoch, IEnumerable<Element>? elements = null, bool includeCurves = true) {
        var sink = new List<Tri>();
        var rows = new List<PrimRow>();
        this.Skipped = 0;
        this.SessionHits = 0;
        this.Outcomes.Clear();
        this.KnownBounds.Clear();
        this.SessionEntries.Clear();
        this.Captured.Clear();
        // One family-shape cache for the whole read, as the picture read shares one (Scene.cs).
        var symbols = new Ingest.SymbolMeshes();
        foreach (var element in elements ?? new FilteredElementCollector(this.Doc).WhereElementIsNotElementType()) {
            if (!Ingest.Allowed(element)) { this.Skipped++; continue; }
            if (this.ReadElement(element, sink, rows, includeCurves, symbols) == 0) this.Skipped++;
        }
        // ponytail: List doubling means the sink peaks near 1.5x the final array before ToArray
        // trims it. That is transient garbage, not resident. A chunked writer would remove it.
        this.Adopt(sink.ToArray(), rows.ToArray());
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
                // Shared mesh keys must round symbol vertices at the same stage as CaptureScene.
                // A direct transform before Float32 packing can produce a different PESG digest.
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

    /// <summary>One whole element in its own document's frame: what session memory and staged snapshots hold, so one
    ///     capture serves every placement. A link's Medium or Fine choice is made on source-frame boxes (main-agent ruling,
    ///     2026-11-28: a content-addressed capture must not depend on placement). A budget only throws.</summary>
    private SpaceAcquisitionStore.LocalGeometry CaptureLocal(
        Element element, bool includeCurves, SceneBudget? budget, Ingest.SymbolMeshes symbols,
        IfcDocument? ifcDoc = null, IfcProductInfo? ifcProduct = null
    ) {
        if (ifcDoc is not null && ifcProduct is not null) {
            budget?.Check();
            try {
                // Verify each IFC tessellation against the element's own Revit box (0.003 ft/face) before accepting it;
                // a miss falls through to native Ingest.Element (counted in SceneWork.Sources[].NativeCalls).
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
                                HeightRole: HeightRoles.Of(element.Category?.Id.Value(), element is ImportInstance));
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
            var entryKey = acquisition.Outcome == AcquisitionOutcome.Acquired && capturedRows.Length > 0 ? sessionKey : null;
            this.SessionEntries.Add(new SpaceAcquisitionStore.RegionEntry(
                this.Placement, entryKey, sessionScope, acquisition, element.Id.Value(), element.Category?.Name, hostBox));
        }
        return added;
    }

    internal void RecordKnownBounds(string uniqueId, Aabb box) {
        this.KnownBounds[uniqueId] = this.KnownBounds.TryGetValue(uniqueId, out var existing) ? existing.Union(box) : box;
    }

    /// <summary>One scene element capture, whole and source-local: uses <see cref="SpaceAcquisitionStore" /> when outside a
    ///     transaction, or reads directly in source-local coordinates inside one. A completed sessioned capture's key joins
    ///     <paramref name="prefix" /> whether or not the store kept it; an unsessioned capture marks the prefix unsessioned.</summary>
    internal SpaceAcquisitionStore.CapturedGeometry CaptureScene(
        Element element,
        SceneBudget budget,
        Ingest.SymbolMeshes symbols,
        SpaceAcquisitionStore.ReplayPrefix prefix,
        bool allowRemembered,
        out bool hit,
        out bool cachedInSession,
        out bool remembered,
        Action<ObservationKey>? onRecorded = null,
        bool allowIfc = false,
        CancellationToken cancellationToken = default
    ) {
        hit = false;
        cachedInSession = false;
        remembered = false;
        var ifcDoc = allowIfc ? this.ResolveIfc(budget, cancellationToken) : null;
        IfcProductInfo? ifcProd = ifcDoc is not null && IfcLinkSource.TryGetProduct(ifcDoc, element, out var prod) ? prod : null;
        var nativeKey = SpaceAcquisitionStore.KeyOf(this.DocumentKey, element, includeCurves: false, isIfc: false);
        var ifcKey = ifcProd is not null ? SpaceAcquisitionStore.KeyOf(this.DocumentKey, element, includeCurves: false, isIfc: true) : null;
        var key = ifcKey ?? nativeKey;
        SpaceAcquisitionStore.LocalGeometry local;
        if (this.CanUseSession) {
            if (SpaceAcquisitionStore.TryGet(this.SessionScope, nativeKey, out var cachedNative, out remembered, allowRemembered)) {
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
    internal ReachPlan Plan(IReadOnlyList<XYZ[]> reach, XYZ[] bound) {
        var clock = System.Diagnostics.Stopwatch.StartNew();
        if (reach.Count == 0) return ReachPlan.Empty(this);
        using var inverse = this.Transform.Inverse;
        var limit = Bounds(bound.Select(inverse.OfPoint));
        var local = Merge(reach.Select(corners => Clamp(Bounds(corners.Select(inverse.OfPoint)), limit))
            .Where(box => box.Min.X <= box.Max.X && box.Min.Y <= box.Max.Y && box.Min.Z <= box.Max.Z).ToList());
        if (local.Count == 0) return ReachPlan.Empty(this);
        var boxes = local.Select(box => (ElementFilter)Intersecting(box)).ToList();
        // The extent of every reach box goes first, so the OR tests only elements already inside it.
        using var extent = Intersecting(local.Aggregate(Union));
        var near = boxes.Count == 1 ? boxes[0] : new LogicalOrFilter(boxes);
        HashSet<ElementId> inside;
        using (var collector = new FilteredElementCollector(this.Doc).WhereElementIsNotElementType().WherePasses(extent).WherePasses(near))
            inside = [.. collector.ToElementIds()];
        var queried = clock.Elapsed.TotalMilliseconds;
        if (boxes.Count > 1) near.Dispose();
        foreach (var box in boxes) box.Dispose();
        var excluded = new Dictionary<string, int>(StringComparer.Ordinal);
        var keep = new HashSet<ElementId>(inside);
        // Exclusions are queried over the reach ids only (id-seeded collectors), never the whole document: one pass
        // with every class, then each class counted over just what that pass excluded (3 of 32,715 in Chadds' IFC link).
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
            // Revit refuses to iterate an id-seeded collector with no filter; the ids are non-type already.
            // Document order: the loads walk storage the way a filtered collector does, not in hash order.
            using var collector = new FilteredElementCollector(this.Doc, keep.OrderBy(id => id.Value()).ToList())
                .WhereElementIsNotElementType();
            // The managed gate stays as a witness: what it rejects here was loaded for nothing and is disclosed.
            foreach (var element in collector) {
                if (Ingest.Allowed(element)) kept.Add(element); else rejected++;
            }
        }
        var iterate = clock.Elapsed.TotalMilliseconds;
        return new SceneReach(plan.Counted, kept, plan.Excluded, rejected, plan.QueryMilliseconds + plan.ExcludeMilliseconds + iterate,
            plan.QueryMilliseconds, plan.ExcludeMilliseconds, iterate);
    }

    /// <summary>
    ///     The one pre-iteration exclusion set shared by <c>Scene.Capture</c>, <c>SpaceWorld.Prepare</c>,
    ///     and <see cref="IsObstacleCandidate" />:
    ///     only classes that yield zero triangles (lines, datums, views, rooms, non-import view-specific elements).
    ///     Real obstacle classes (3D CAD imports, mass, topography/toposolid, planting, beam systems) are kept so
    ///     captured obstacles and unrestricted <see cref="SearchedBox" /> rules always agree.
    /// </summary>
    private static readonly (string Name, ElementFilter Match)[] Triangleless = [
        OfCategories("centre-line", Enum.GetValues(typeof(BuiltInCategory)).Cast<BuiltInCategory>()
            .Where(c => c.ToString().EndsWith("CenterLine", StringComparison.Ordinal)).ToArray()),
        OfCategories("sketch", BuiltInCategory.OST_SketchLines, BuiltInCategory.OST_Lines,
            BuiltInCategory.OST_RailingRailPathExtensionLines, BuiltInCategory.OST_RailingRailPathLines),
        OfCategories("curtain-grid", BuiltInCategory.OST_CurtainGrids, BuiltInCategory.OST_CurtainGridsWall,
            BuiltInCategory.OST_CurtainGridsRoof, BuiltInCategory.OST_CurtainGridsSystem, BuiltInCategory.OST_CurtainGridsCurtaSystem),
        OfCategories("separation", BuiltInCategory.OST_RoomSeparationLines, BuiltInCategory.OST_MEPSpaceSeparationLines),
        OfClasses("origin", typeof(BasePoint), typeof(InternalOrigin)),
        // Ingest.Allowed refuses these after loading; refusing them here first spends no load (326 in one SA 19 link read).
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

    /// <summary>
    ///     Fewer outlines for the one reach query: two boxes merge when their union covers no more volume than the two
    ///     together. A merge only ever grows coverage, so nothing reach admitted is lost; the query's cost follows the
    ///     outline count (501 outlines over Chadds' host took 19.5 s). Neighbouring members' reach boxes overlap, so a
    ///     system collapses to a few boxes per straight stretch.
    ///     ponytail: O(n²) passes until stable; n is one system's members.
    /// </summary>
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
        // One float ulp covers ingest rounding at the boundary; it only broadens the candidate gate.
        var magnitude = new[] { box.Min.X, box.Min.Y, box.Min.Z, box.Max.X, box.Max.Y, box.Max.Z }.Max(Math.Abs);
        return new BoundingBoxIntersectsFilter(outline, Math.Max(1, magnitude) * Math.Pow(2, -23));
    }

    internal Aabb? SceneBounds(Element element) => element.ElementBounds(this.Transform);

    /// <summary>Takes ownership of one triangle array and its rows, then derives the range map,
    /// the id index, and the tree. The only place any of the four is assigned.</summary>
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

/// <param name="Counted">Ids inside reach before any exclusion; counting loads nothing.</param>
/// <param name="Excluded">Ids inside reach per exclusion class; classes can overlap, so they need not sum.</param>
/// <param name="RejectedAfterLoad">Kept by every quick filter, then refused by <see cref="Ingest.Allowed" />: loaded for nothing.</param>
/// <param name="QueryMilliseconds">The one reach query; ExcludeMilliseconds the class queries; IterateMilliseconds the loads.</param>
internal sealed record SceneReach(int Counted, IReadOnlyList<Element> Kept, IReadOnlyDictionary<string, int> Excluded,
    int RejectedAfterLoad, double Milliseconds, double QueryMilliseconds, double ExcludeMilliseconds, double IterateMilliseconds);

/// <summary>What one source's reach query found, before anything is loaded: the ids a read would walk.</summary>
/// <param name="Counted">Ids inside reach before any exclusion.</param>
/// <param name="Keep">Ids that survive every exclusion class: the elements a read would load.</param>
internal sealed record ReachPlan(Partition Source, int Counted, IReadOnlyCollection<ElementId> Keep, IReadOnlyDictionary<string, int> Excluded,
    double QueryMilliseconds, double ExcludeMilliseconds) {
    public static ReachPlan Empty(Partition source) => new(source, 0, [], new Dictionary<string, int>(), 0, 0);
}
