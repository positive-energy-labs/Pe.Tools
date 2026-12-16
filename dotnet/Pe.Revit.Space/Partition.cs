using Pe.Revit.Loader.Documents;
namespace Pe.Revit.Space;

/// <summary>One operation's source triangles, tags, and query tree.</summary>
internal sealed class Partition {
    private Tri[] _tris = [];
    private PrimRow[] _prims = [];
    private int[] _start = [0];
    private readonly long? _hostRevisionOverride;
    private SessionAcquisition.SourceScope? _sessionScope;
    private GeometryLedger.SourceLedger? _ledger;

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
    internal List<Acquisition> Outcomes { get; } = [];
    internal Dictionary<string, Aabb> KnownBounds { get; } = new(StringComparer.Ordinal);
    internal List<SessionAcquisition.RegionEntry> SessionEntries { get; } = [];
    /// <summary>Every element this operation read, with its whole source-local capture when it has one: what a staged
    ///     <see cref="SpaceSnapshot" /> exports, taken during the acquisition, never from evictable session memory later.</summary>
    internal List<CapturedElement> Captured { get; } = [];
    internal int SessionHits { get; private set; }
    internal bool CanUseSession => !this.Doc.IsModifiable;
    internal bool HasValidatedBasis => this._sessionScope is not null;
    internal SessionAcquisition.SourceScope SessionScope =>
        this._sessionScope ??= SessionAcquisition.ScopeOf(this.Doc, this._hostRevisionOverride);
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
    // A scene records one element at a time; the set keeps that O(rows) instead of rebuilding the list per element.
    private List<string> _categories = [];
    private readonly HashSet<string> _categorySet = new(StringComparer.OrdinalIgnoreCase);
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
        foreach (var element in elements ?? new FilteredElementCollector(this.Doc).WhereElementIsNotElementType()) {
            if (!Ingest.Allowed(element)) { this.Skipped++; continue; }
            if (this.ReadElement(element, sink, rows, includeCurves, null) == 0) this.Skipped++;
        }
        // ponytail: List doubling means the sink peaks near 1.5x the final array before ToArray
        // trims it. That is transient garbage, not resident. A chunked writer would remove it.
        this.Adopt(sink.ToArray(), rows.ToArray());
    }

    internal void BuildElements(IEnumerable<Element> elements, long epoch, Aabb? region = null) {
        var list = elements as IReadOnlyCollection<Element> ?? elements.ToList();
        var sink = new List<Tri>();
        var rows = new List<PrimRow>();
        this.Skipped = 0;
        this.SessionHits = 0;
        this.Outcomes.Clear();
        this.KnownBounds.Clear();
        this.SessionEntries.Clear();
        this.Captured.Clear();
        foreach (var element in list) {
            if (!Ingest.Allowed(element)) continue;
            if (this.ReadElement(element, sink, rows, false, region) == 0) this.Skipped++;
        }
        // Scene capture only clips and writes triangles; it never traverses a triangle BVH.
        this.Adopt(sink.ToArray(), rows.ToArray(), false);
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

    private int ReadElement(Element element, List<Tri> sink, List<PrimRow> rows, bool includeCurves, Aabb? region) {
        // A host boundary element needs native per-solid rejection before the element's row bounds and
        // Medium/Fine choice are derived. An uncropped cached row cannot reconstruct those decisions.
        var whole = region is null || this.Kind != SourceKind.Host || this.InsideRegion(element, region.Value);
        if (whole && this.CanUseSession) {
            var scope = this.SessionScope;
            var key = SessionAcquisition.KeyOf(this.DocumentKey, element, includeCurves);
            if (SessionAcquisition.TryGet(scope, key, out var local)) this.SessionHits++;
            else {
                local = this.CaptureLocal(element, includeCurves);
                SessionAcquisition.Record(scope, key, local);
            }
            var (placedRows, placedTris) = SessionAcquisition.Place(local, this.Source, this.Transform, includeCurves);
            var acquisition = new Acquisition(this.Placement, element.UniqueId, local.Outcome, local.Reason);
            return this.AppendCaptured(element, placedRows, placedTris, acquisition, sink, rows, includeCurves, region, scope, key, local);
        }
        var read = new GeometryRead();
        var startRow = rows.Count;
        var count = Ingest.Element(element, this.Source, rows.Count, sink, this.Transform, rows, read, includeCurves, region, ledger: this.Ledger);
        var outcome = read.Finish(this.Placement, element.UniqueId, count);
        this.Outcomes.Add(outcome);
        this.Captured.Add(new CapturedElement(element.Id.Value(), element.UniqueId, element.Category?.Name, null, null, outcome));
        Aabb? hostBox = null;
        for (var i = startRow; i < rows.Count; i++) hostBox = UnionBox(hostBox, rows[i].Box);
        if (hostBox is null || outcome.Outcome == AcquisitionOutcome.Partial) hostBox = this.SceneBounds(element);
        if (hostBox is { } known) this.RecordKnownBounds(element.UniqueId, known);
        return count;
    }

    /// <summary>One whole element in its own document's frame: what session memory and staged snapshots hold, so one
    ///     capture serves every placement. A link's Medium or Fine choice is made on source-frame boxes (main-agent ruling,
    ///     2026-11-28: a content-addressed capture must not depend on placement). A budget only throws.</summary>
    private SessionAcquisition.LocalGeometry CaptureLocal(Element element, bool includeCurves, SceneBudget? budget = null, Ingest.SymbolMeshes? symbols = null) {
        var triangles = new List<Tri>();
        var rows = new List<PrimRow>();
        var read = new GeometryRead();
        Ingest.Element(element, 0, 0, triangles, Transform.Identity, rows, read, includeCurves, region: null, budget: budget, symbols: symbols, ledger: this.Ledger);
        var outcome = read.Finish(this.Placement, element.UniqueId, rows.Count);
        return new SessionAcquisition.LocalGeometry(rows.ToArray(), triangles.ToArray(), outcome.Outcome, outcome.Reason);
    }

    private int AppendCaptured(
        Element element,
        PrimRow[] capturedRows,
        Tri[] capturedTriangles,
        Acquisition acquisition,
        List<Tri> sink,
        List<PrimRow> rows,
        bool includeCurves,
        Aabb? region,
        SessionAcquisition.SourceScope sessionScope,
        ObservationKey? sessionKey,
        SessionAcquisition.LocalGeometry? local
    ) {
        this.Outcomes.Add(acquisition);
        this.Captured.Add(new CapturedElement(element.Id.Value(), element.UniqueId, element.Category?.Name, sessionKey, local, acquisition));
        var start = 0;
        var added = 0;
        Aabb? hostBox = null;
        foreach (var row in capturedRows) {
            hostBox = UnionBox(hostBox, row.Box);
            if ((includeCurves || row.Kind != PrimKind.Curve2D) && (region is null || row.Box.Overlaps(region.Value))) {
                var prim = rows.Count;
                for (var i = start; i < start + row.Triangles; i++) {
                    var triangle = capturedTriangles[i];
                    triangle.Prim = prim;
                    sink.Add(triangle);
                }
                rows.Add(row with { Source = this.Source });
                added++;
            }
            start += row.Triangles;
        }
        if (hostBox is null || acquisition.Outcome == AcquisitionOutcome.Partial) hostBox = this.SceneBounds(element);
        if (hostBox is { } known) this.RecordKnownBounds(element.UniqueId, known);
        if (sessionKey is not null) {
            var entryKey = acquisition.Outcome == AcquisitionOutcome.Acquired && capturedRows.Length > 0 ? sessionKey : null;
            this.SessionEntries.Add(new SessionAcquisition.RegionEntry(
                this.Placement, entryKey, sessionScope, acquisition, element.Id.Value(), element.Category?.Name, hostBox));
        }
        return added;
    }

    internal void RecordKnownBounds(string uniqueId, Aabb box) {
        this.KnownBounds[uniqueId] = this.KnownBounds.TryGetValue(uniqueId, out var existing) ? UnionBox(existing, box)!.Value : box;
    }

    private static Aabb? UnionBox(Aabb? a, Aabb b) => a is not { } existing ? b : new Aabb(
        Math.Min(existing.MinX, b.MinX), Math.Min(existing.MinY, b.MinY), Math.Min(existing.MinZ, b.MinZ),
        Math.Max(existing.MaxX, b.MaxX), Math.Max(existing.MaxY, b.MaxY), Math.Max(existing.MaxZ, b.MaxZ));

    internal void RecordScene(SessionAcquisition.CapturedGeometry geometry) {
        foreach (var row in geometry.Rows)
            if (this._categorySet.Add(row.Category)) this._categories.Add(row.Category);
    }

    /// <summary>One scene element capture, whole and source-local through session memory when the read may use it: a
    ///     session hit is placed, a miss is captured once in its own frame, recorded and placed. Placed host-frame geometry
    ///     carries its <see cref="SessionAcquisition.CapturedGeometry.Local" /> capture for staging.</summary>
    internal SessionAcquisition.CapturedGeometry CaptureScene(Element element, SceneBudget budget, Ingest.SymbolMeshes? symbols, out bool hit) {
        hit = false;
        var key = SessionAcquisition.KeyOf(this.DocumentKey, element, includeCurves: false);
        if (SessionAcquisition.TryGet(this.SessionScope, key, out var local)) {
            hit = true;
            this.SessionHits++;
        } else {
            local = this.CaptureLocal(element, includeCurves: false, budget, symbols);
            SessionAcquisition.Record(this.SessionScope, key, local);
        }
        var placed = SessionAcquisition.PlaceForScene(local, this.Source, this.Placement, this.Transform, element.UniqueId);
        this.Captured.Add(new CapturedElement(element.Id.Value(), element.UniqueId, element.Category?.Name, key, local, placed.Acquisition));
        return placed;
    }

    /// <summary>Result of one bounded incremental acquisition slice on this partition.</summary>
    internal sealed record SliceStepResult(
        int ProcessedInSlice,
        int AcquiredInSlice,
        int SessionHitsInSlice,
        int Remaining,
        bool Complete,
        bool BudgetLimited,
        double SliceMilliseconds
    );

    /// <summary>
    ///     Acquires planned elements into <see cref="SessionAcquisition" /> in one bounded, resumable, cancellable slice.
    ///     Session hits spend zero slice budget so resuming after a slice stop skips already-acquired elements cleanly.
    /// </summary>
    internal SliceStepResult AcquireSlice(
        IReadOnlyList<ElementId> orderedIds,
        ref int cursor,
        SceneBudget budget,
        Ingest.SymbolMeshes? symbols = null
    ) {
        using var hold = budget.BeginApiHold();
        var startTicks = System.Diagnostics.Stopwatch.GetTimestamp();
        var processed = 0;
        var acquired = 0;
        var hits = 0;
        var limited = false;
        while (cursor < orderedIds.Count) {
            budget.Check();
            if (processed > 0 && budget.SliceExceeded()) {
                limited = true;
                break;
            }
            var element = this.Doc.GetElement(orderedIds[cursor]);
            cursor++;
            processed++;
            if (element is null || !Ingest.Allowed(element)) continue;
            if (this.CanUseSession) {
                this.CaptureScene(element, budget, symbols, out var hit);
                if (hit) hits++;
                else {
                    acquired++;
                    budget.RecordSliceElement();
                }
            } else {
                var rows = new List<PrimRow>();
                var mesh = new List<Tri>();
                var read = new GeometryRead();
                Ingest.Element(element, this.Source, 0, mesh, this.Transform, rows, read,
                    includeCurves: false, region: null, budget: budget, symbols: symbols, ledger: this.Ledger);
                acquired++;
                budget.RecordSliceElement();
            }
        }
        var elapsedMs = (System.Diagnostics.Stopwatch.GetTimestamp() - startTicks) * (1000.0 / System.Diagnostics.Stopwatch.Frequency);
        return new SliceStepResult(processed, acquired, hits, orderedIds.Count - cursor, cursor >= orderedIds.Count, limited, elapsedMs);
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
    /// <param name="light">The kept elements of this source the read will load but never tessellate (a link's DirectShapes
    ///     under link-boxes, sized runs and family frames under oriented context); counted for cost reporting.</param>
    internal ReachPlan Plan(IReadOnlyList<XYZ[]> reach, XYZ[] bound, bool obstacles = false, ElementFilter? light = null) {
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
            using (var collector = new FilteredElementCollector(this.Doc, inside).WherePasses(obstacles ? AnyTriangleless : AnyExclusion))
                any = collector.ToElementIds();
            keep.ExceptWith(any);
            foreach (var (name, match) in any.Count == 0 ? [] : obstacles ? Triangleless : Exclusions) {
                using var collector = new FilteredElementCollector(this.Doc, any).WherePasses(match);
                var hits = collector.GetElementCount();
                if (hits > 0) excluded[name] = hits;
            }
        }
        var classified = clock.Elapsed.TotalMilliseconds;
        var lightCount = 0;
        if (light is not null && keep.Count > 0) {
            using var collector = new FilteredElementCollector(this.Doc, keep).WherePasses(light);
            lightCount = collector.GetElementCount();
        }
        return new ReachPlan(this, inside.Count, keep, excluded, lightCount, queried, classified - queried);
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

    /// <summary>Loads what <see cref="Plan" /> kept. <paramref name="absorbRunInsulation" />: a scene read, where a represented duct/pipe run absorbs its insulation (classified after load).</summary>
    internal SceneReach Load(ReachPlan plan, bool absorbRunInsulation = false) {
        var clock = System.Diagnostics.Stopwatch.StartNew();
        var keep = plan.Keep;
        var excluded = plan.Excluded.ToDictionary(pair => pair.Key, pair => pair.Value, StringComparer.Ordinal);
        var kept = new List<Element>();
        var rejected = 0;
        if (keep.Count > 0) {
            // Revit refuses to iterate an id-seeded collector with no filter; the ids are non-type already.
            // Document order: the loads walk storage the way a filtered collector does, not in hash order.
            using var collector = new FilteredElementCollector(this.Doc, keep.OrderBy(id => id.Value()).ToList())
                .WhereElementIsNotElementType();
            // The managed gate stays as a witness: what it rejects here was loaded for nothing and is disclosed.
            foreach (var element in collector) {
                // Host ownership is not a quick-filter property. Only a represented run absorbs its
                // insulation; fitting insulation extends beyond the family symbol box (Cleremont).
                // Keep missing hosts/sizes and unsupported runs as native insulation meshes.
                if (absorbRunInsulation && element is Autodesk.Revit.DB.InsulationLiningBase insulation
                    && element is Autodesk.Revit.DB.Mechanical.DuctInsulation or Autodesk.Revit.DB.Plumbing.PipeInsulation
                    && keep.Contains(insulation.HostElementId)
                    && this.Doc.GetElement(insulation.HostElementId) is { } host
                    && host is Autodesk.Revit.DB.Mechanical.Duct or Autodesk.Revit.DB.Plumbing.Pipe
                    && host.get_Parameter(BuiltInParameter.RBS_REFERENCE_INSULATION_THICKNESS)?.AsDouble() == insulation.Thickness
                    && Oriented.Run(host, this.Transform) is not null) {
                    excluded.TryGetValue("run-insulation", out var count);
                    excluded["run-insulation"] = count + 1;
                    continue;
                }
                if (Ingest.Allowed(element)) kept.Add(element); else rejected++;
            }
        }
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

    internal Aabb? SceneBounds(Element element) {
        try {
            using var bounds = element.get_BoundingBox(null);
            if (bounds is null) return null;
            using var transform = this.Transform.Multiply(bounds.Transform);
            var box = Aabb.Empty;
            foreach (var x in new[] { bounds.Min.X, bounds.Max.X })
            foreach (var y in new[] { bounds.Min.Y, bounds.Max.Y })
            foreach (var z in new[] { bounds.Min.Z, bounds.Max.Z }) {
                var point = transform.OfPoint(new XYZ(x, y, z));
                box = box.Include(new Vector3((float)point.X, (float)point.Y, (float)point.Z));
            }
            return new[] { box.MinX, box.MinY, box.MinZ, box.MaxX, box.MaxY, box.MaxZ }
                .Any(value => double.IsNaN(value) || double.IsInfinity(value))
                || box.MinX > box.MaxX || box.MinY > box.MaxY || box.MinZ > box.MaxZ ? null : box;
        } catch { return null; }
    }

    private bool InsideRegion(Element element, Aabb region) {
        try {
            using var bounds = element.get_BoundingBox(null);
            if (bounds is null) return false;
            var min = bounds.Min;
            var max = bounds.Max;
            if (min.X > max.X || min.Y > max.Y || min.Z > max.Z) return false;
            using var transform = this.Transform.Multiply(bounds.Transform);
            foreach (var x in new[] { min.X, max.X })
            foreach (var y in new[] { min.Y, max.Y })
            foreach (var z in new[] { min.Z, max.Z }) {
                var point = transform.OfPoint(new XYZ(x, y, z));
                if (!(point.X >= region.MinX && point.X <= region.MaxX
                    && point.Y >= region.MinY && point.Y <= region.MaxY
                    && point.Z >= region.MinZ && point.Z <= region.MaxZ)) return false;
            }
            return true;
        } catch { return false; }
    }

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
        this._categorySet.Clear();
        this._categorySet.UnionWith(this._categories);
        this.Bvh = Bvh.Build(buildIndex ? tris : []);
    }

    public Handle HandleFor(PrimRow row) => new(
        this.DocumentKey, row.ElementId, row.UniqueId, this.LinkInstanceId, row.Category, row.Kind,
        row.Layer, row.Extrusion, row.HeightRole, this.LinkInstanceUniqueId);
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
/// <param name="Light">Of <paramref name="Keep" />, the ones the read loads but never tessellates.</param>
internal sealed record ReachPlan(Partition Source, int Counted, IReadOnlyCollection<ElementId> Keep, IReadOnlyDictionary<string, int> Excluded,
    int Light, double QueryMilliseconds, double ExcludeMilliseconds) {
    public static ReachPlan Empty(Partition source) => new(source, 0, [], new Dictionary<string, int>(), 0, 0, 0);
}
