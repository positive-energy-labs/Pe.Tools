using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Public.Ui;
using Pe.Revit.Public.Wire;
using Pe.Shared.RevitData;

namespace Pe.Revit.Space;

public static class SpaceWorld {
    public static IDisposable Wire(IUiDocumentTracker documents) {
        SceneProjector.EnsureInitialized();
        Action<DocsCloseResult> onClosed = closed => {
            GeometryLedger.Closed(closed.DocumentKeyId);
            SpaceAcquisitionStore.Closed(closed.DocumentKeyId);
            IfcLinkSource.InvalidateDocument(closed.DocumentKeyId);
        };
        Action<DocumentLineageEvent> onLineage = lineage => {
            if (lineage.RemovedOpenIds is null || lineage.Document is not { } next) return;
            foreach (var oldKey in lineage.RemovedOpenIds) {
                GeometryLedger.Renamed(oldKey, next.Key.Id);
                SpaceAcquisitionStore.Renamed(oldKey, next.Key.Id);
                IfcLinkSource.InvalidateDocument(oldKey);
            }
        };
        documents.Closed += onClosed;
        documents.LineageChanged += onLineage;
        return new Unwire(() => {
            documents.Closed -= onClosed;
            documents.LineageChanged -= onLineage;
        });
    }

    private sealed class Unwire(Action dispose) : IDisposable {
        private int _disposed;
        public void Dispose() {
            if (Interlocked.Exchange(ref this._disposed, 1) == 0) dispose();
        }
    }

    public static World Prepare(Document document) {
        var world = new World(document.DocumentKeyId());
        world.BuildAll(document);
        return world;
    }

    public static World Prepare(Document document, Aabb scope, IReadOnlyList<XYZ[]>? reach = null, bool curves = false) {
        var world = new World(document.DocumentKeyId(), scope, curves);
        world.BuildWithin(document, reach ?? [scope.Corners()]);
        return world;
    }

    public static World PrepareBuilding(Document document, Aabb around, IReadOnlyCollection<BuiltInCategory> categories) {
        const double nearFt = 10, farthestFt = 400, belowFt = 20, aboveFt = 60;
        var walls = SceneSources(document).Partitions.SelectMany(p => p.Boxes(BuiltInCategory.OST_Walls)).ToList();
        var limit = around.Expand(farthestFt);
        var building = around;
        for (var grew = true; grew;) {
            grew = false;
            foreach (var wall in walls.ToList()) {
                if (!HorizontalSlice.OverlapsXy(building.Expand(nearFt), wall)) continue;
                building = building.Union(wall);
                grew = walls.Remove(wall);
            }
        }
        var scope = new Aabb(Math.Max(building.MinX, limit.MinX) - nearFt, Math.Max(building.MinY, limit.MinY) - nearFt, building.MinZ - belowFt,
            Math.Min(building.MaxX, limit.MaxX) + nearFt, Math.Min(building.MaxY, limit.MaxY) + nearFt, building.MaxZ + aboveFt);
        var world = new World(document.DocumentKeyId(), scope, curves: false);
        world.BuildWithin(document, [scope.Corners()], categories);
        return world;
    }

    internal static World SceneSources(Document document) {
        var world = new World(document.DocumentKeyId());
        world.InitializeSources(document);
        return world;
    }
}

public sealed record WorldSource(int Index, string Name, Document Document, long? LinkInstanceId, Transform Transform);

public sealed record WorldElement(int Source, Element Element, string Category, Aabb Box, ArraySegment<Tri> Triangles);

public sealed record WorldFound(int Source, Element Element, Aabb? Box, AcquisitionOutcome? Outcome);

public sealed class World {
    private readonly List<Partition> _partitions = [];
    private IReadOnlyList<SourceObservation> _observations = [];
    internal IReadOnlyList<IReadOnlyList<double>>? Reach { get; set; }
    internal SpaceDetail Detail { get; set; } = SpaceDetail.Mesh;
    internal bool AcquisitionRequested { get; set; }
    internal Aabb? QuestionScope { get; set; }
    internal GeometryLedger.Read? Acquisition { get; set; }
    internal DocumentOpenFence HostFence { get; private set; } = new("", "", 0);
    internal SearchedRegion? SearchedRegion { get; set; }
    internal bool Reused { get; set; }
    internal RegionRebase? Rebase { get; set; }
    internal IReadOnlyList<SourceObservation> Observations => this._observations;
    internal EvidenceBasis EvidenceBasis => new(this.HostDocumentKey, this.HostFence, this.CurrentEpoch, this._observations);
    public GeometryCost? GeometryCost => this.Acquisition?.Report();

    internal World(string hostKey, Aabb? scope = null, bool curves = true) {
        this.HostDocumentKey = hostKey; this.Scope = scope; this.Curves = curves;
    }
    public string HostDocumentKey { get; }
    public Aabb? Scope { get; }
    public bool Curves { get; }
    public long CurrentEpoch { get; private set; }
    public DateTime BuiltUtc { get; internal set; }
    internal IReadOnlyList<Partition> Partitions => this._partitions;
    internal Document HostDocument => this._partitions[0].Doc;
    private readonly List<DiscoveredUnreadLink> _unread = [];
    internal IReadOnlyList<DiscoveredUnreadLink> Unread => this._unread;

    private bool _chosenCategories;
    public IReadOnlyList<WorldSource> Sources => this._partitions.Select(p => new WorldSource(p.Source, p.Doc.Title, p.Doc, p.LinkInstanceId, p.Transform)).ToList();
    public IReadOnlyList<string> UnreadLinks => this._unread.Select(link => link.Name).ToList();
    public int UnreadElements => this._partitions.Sum(p => p.Outcomes.Count(o => o.Outcome is AcquisitionOutcome.Failed or AcquisitionOutcome.Partial));
    public IEnumerable<WorldElement> Elements() => this._partitions.SelectMany(p => p.Prims.Select((row, i) => new WorldElement(p.Source,
        p.Doc.GetElement(row.ElementId.ToElementId()), row.Category, row.Box, new(p.Tris, p.Starts[i], p.Starts[i + 1] - p.Starts[i]))));

    public IEnumerable<WorldFound> Found(IReadOnlyCollection<BuiltInCategory> categories) => this._partitions.SelectMany(p => p.Found(categories, this.Scope!.Value));

    internal void InitializeSources(Document host) {
        var primary = new Partition(0, host, SourceKind.Host, null, Transform.Identity, host.CaptureBasis().Revision);
        this._partitions.Add(primary);
        this.CurrentEpoch = primary.SessionScope.Basis.Revision;
        this.HostFence = primary.SessionScope.Basis.Fence;
        var topLevelTransforms = new Dictionary<string, Transform>(StringComparer.Ordinal);
        var discovered = SourceInventory.Discover(this.HostDocumentKey, host,
            doc => ReadDirectLinks(doc, ReferenceEquals(doc, host), topLevelTransforms));
        var source = 1;
        foreach (var loaded in discovered.Loaded) {
            var kind = loaded.Document.Title.IndexOf(".ifc", StringComparison.OrdinalIgnoreCase) >= 0 ? SourceKind.IfcLink : SourceKind.RevitLink;
            this._partitions.Add(new Partition(source++, loaded.Document, kind, loaded.LinkInstanceId,
                topLevelTransforms[loaded.PlacementChainUniqueId], null, loaded.PlacementChainUniqueId));
        }
        this._unread.AddRange(discovered.Unread);
        foreach (var partition in this._partitions)
            partition.Placement = new Placement(this.HostDocumentKey, partition.LinkInstanceUniqueId);
        this._observations = this._partitions.Select(p => new SourceObservation(p.Placement, p.DocumentKey,
            Revision(p.SessionScope.Basis, Version(p.Doc)), SpaceAcquisitionStore.FrameOf(p.Transform).ToMatrix(), SceneSourceState.Loaded, p.SessionScope.OpenWorksets))
            .Concat(SourceInventory.UnreadObservations(this.HostDocumentKey, this._unread)).ToArray();
        this.BuiltUtc = DateTime.UtcNow;
    }

    private static IReadOnlyList<LinkPlacementNode<Document>> ReadDirectLinks(
        Document doc,
        bool isHost,
        Dictionary<string, Transform> topLevelTransforms
    ) {
        var links = new FilteredElementCollector(doc).OfClass(typeof(RevitLinkInstance)).Cast<RevitLinkInstance>().ToList();
        var nodes = new List<LinkPlacementNode<Document>>(links.Count);
        foreach (var link in links) {
            var type = doc.GetElement(link.GetTypeId()) as RevitLinkType;
            var linked = link.GetLinkDocument();
            var transform = link.GetTotalTransform();
            var state = linked is not null
                ? SceneSourceState.Loaded
                : type?.GetLinkedFileStatus() is LinkedFileStatus.Unloaded or LinkedFileStatus.LocallyUnloaded
                    or LinkedFileStatus.InClosedWorkset ? SceneSourceState.Unloaded : SceneSourceState.Unavailable;
            var attachment = type is { AttachmentType: AttachmentType.Overlay }
                ? LinkAttachmentKind.Overlay
                : LinkAttachmentKind.Attachment;
            var isNestedInHost = isHost && type?.IsNestedLink == true;
            var loadedKey = linked is not null ? linked.DocumentKeyId() : null;
            if (isHost && !isNestedInHost && linked is not null)
                topLevelTransforms[link.UniqueId] = transform;
            nodes.Add(new LinkPlacementNode<Document>(
                link.Id.Value(), link.UniqueId, type?.Name ?? link.Name, state, attachment,
                SpaceAcquisitionStore.FrameOf(transform), linked, loadedKey, isNestedInHost));
        }
        return nodes;
    }

    internal void BuildAll(Document host) {
        this.InitializeSources(host);
        this.AcquisitionRequested = true;
        var asked = this.AskedRegion(SpaceAcquisitionStore.WholeModelReach, curves: true);
        RegionRebase? rebase = null;
        if (!host.IsModifiable && SpaceAcquisitionStore.TryReuseRegion(this, asked, reach: null, curves: true, out rebase)) {
            this.Reused = true;
            this.Rebase = rebase;
            this.Acquisition = new GeometryLedger.Read(this._partitions.Select(ReachPlan.Empty).ToList());
            return;
        }
        this.Rebase = rebase;
        var plans = this._partitions.Select(p => p.PlanAll()).ToList();
        this.Acquisition = new GeometryLedger.Read(plans);
        foreach (var plan in plans) plan.Source.Build(this.CurrentEpoch, plan.Source.Load(plan).Kept);
        this.BuiltUtc = DateTime.UtcNow;
        var recorded = asked with { Omissions = this.OmissionsFor(this._partitions) };
        this.SearchedRegion = recorded;
        if (!host.IsModifiable) {
            var entries = this._partitions.SelectMany(p => p.SessionEntries).ToArray();
            SpaceAcquisitionStore.RecordRegion(recorded, entries, this.BuiltUtc);
        }
    }

    internal void BuildWithin(Document host, IReadOnlyList<XYZ[]> reach, IReadOnlyCollection<BuiltInCategory>? only = null) {
        this.InitializeSources(host);
        this._chosenCategories = only is not null;
        this.AcquisitionRequested = true;
        this.Reach = reach.Select(box => (IReadOnlyList<double>)box.SelectMany(p => new[] { p.X, p.Y, p.Z }).ToArray()).ToArray();
        var scope = this.Scope!.Value;
        var asked = this.AskedRegion(scope, this.Curves);
        RegionRebase? rebase = null;
        if (only is null && !host.IsModifiable && SpaceAcquisitionStore.TryReuseRegion(this, asked, reach, this.Curves, out rebase)) {
            this.Reused = true;
            this.Rebase = rebase;
            this.Acquisition = new GeometryLedger.Read(this._partitions.Select(ReachPlan.Empty).ToList());
            return;
        }
        this.Rebase = rebase;
        var plans = this._partitions.Select(partition => partition.Plan(reach, scope.Corners(), only)).ToList();
        if (this.Curves) plans = plans.Select(plan => plan.Source.WithImports(plan, scope)).ToList();
        this.Acquisition = new GeometryLedger.Read(plans);
        foreach (var plan in plans) {
            var partition = plan.Source;
            partition.Build(this.CurrentEpoch, partition.Load(plan).Kept, this.Curves, partsOfEmpty: only is not null);
        }
        this.BuiltUtc = DateTime.UtcNow;
        if (only is null && asked.Rules.CoversBox(scope)) {
            var recorded = asked with { Omissions = this.OmissionsFor(this._partitions) };
            this.SearchedRegion = recorded;
            if (!host.IsModifiable) {
                var entries = this._partitions.SelectMany(p => p.SessionEntries).ToArray();
                SpaceAcquisitionStore.RecordRegion(recorded, entries, this.BuiltUtc);
            }
        }
    }

    internal SearchedRegion AskedRegion(Aabb reach, bool curves) => new(
        this.HostDocumentKey,
        this.HostFence,
        this.CurrentEpoch,
        reach,
        new Resolved(
            this._partitions.Select(p => p.Kind).Distinct().ToList(),
            [],
            curves ? [PrimKind.Solid, PrimKind.Mesh, PrimKind.Curve2D] : [PrimKind.Solid, PrimKind.Mesh],
            [],
            [],
            this.QuestionScope ?? this.Scope,
            this.Reach,
            curves ? SpaceDetail.MeshWithCurves : this.Detail,
            this.AcquisitionRequested),
        [], this._observations);

    internal IReadOnlyList<Omission> OmissionsFor(IEnumerable<Partition> partitions) {
        var list = new List<Omission>(SourceInventory.UnreadOmissions(this._observations));
        foreach (var partition in partitions)
            foreach (var acq in partition.Outcomes) {
                if (SpatialEvidenceRules.ToCoverageReason(acq.Outcome) is { } gapReason)
                    list.Add(new Omission(acq.Placement, acq.SubjectUniqueId, gapReason,
                        gapReason == CoverageReason.PartialGeometry ? null : partition.KnownBox(acq.SubjectUniqueId)));
            }
        return SpaceCoverage.CollapseDeferrals(list);
    }

    internal void Require(Aabb question, Filter? filter = null) {
        if (this._chosenCategories)
            throw new InvalidOperationException("This Space world holds only chosen categories, so it cannot answer a general question.");
        if (this.Scope is { } scope && !scope.Contains(question))
            throw new ArgumentException($"The question {question} lies outside the scope {scope} this Space world was read for.");
        if (!this.Curves && filter?.Kinds?.Contains(PrimKind.Curve2D) == true)
            throw new ArgumentException("This Space world was read without CAD ribbons; prepare one with curves for a Curve2D question.");
    }

    internal SpatialEvidence EvidenceFor(IEnumerable<Partition> touched, Filter filter) {
        var seen = touched as IReadOnlyList<Partition> ?? touched.ToList();
        var sources = this._observations;
        var outcomes = seen.SelectMany(p => p.Outcomes.Select(a => (Partition: p, Acquisition: a)))
            .Where(x => filter.Exclusions is null || !filter.Exclusions.Any(e =>
                e.Placement == x.Acquisition.Placement && e.SubjectUniqueId == x.Acquisition.SubjectUniqueId
                && sources.Any(s => s.Placement == x.Acquisition.Placement && s.DocumentKey == e.DocumentKey))).ToArray();
        var acquisition = SpatialEvidenceRules.DeduplicateAcquisitions(outcomes.Select(x => x.Acquisition));
        var gaps = SpaceCoverage.CollapseDeferrals(SourceInventory.UnreadCoverageGaps(sources)
            .Concat(outcomes.Select(x => (x.Partition, x.Acquisition, Reason: SpatialEvidenceRules.ToCoverageReason(x.Acquisition.Outcome)))
                .Where(x => x.Reason is not null)
                .Select(x => new CoverageGap(x.Acquisition.Placement, x.Acquisition.SubjectUniqueId, x.Reason!.Value, 1,
                    x.Reason == CoverageReason.Deferred ? x.Partition.KnownBox(x.Acquisition.SubjectUniqueId) : null))));
        return new SpatialEvidence(this.HostDocumentKey, this.CurrentEpoch, this.BuiltUtc, SpatialEvidence.HostInternalFt,
            Resolve(seen, filter), sources, acquisition, gaps) {
            GeometryCost = this.GeometryCost,
            SearchedRegion = this.AcquisitionRequested ? this.SearchedRegion : null,
            Reused = this.AcquisitionRequested && this.Reused,
            Rebase = this.AcquisitionRequested ? this.Rebase : null
        };
    }

    private static SourceRevision Revision(DocumentBasisRef basis, string? version) =>
        new(RevisionKind.Observed, basis.Revision, version, null, basis.Fence, basis);

    private static string? Version(Document document) {
        try { using var version = Document.GetDocumentVersion(document); return version.VersionGUID == Guid.Empty ? null : version.VersionGUID.ToString("D"); }
        catch { return null; }
    }

    private Resolved Resolve(IReadOnlyList<Partition> touched, Filter filter) => new(
        filter.Sources?.ToList() ?? this._partitions.Select(p => p.Kind).Distinct().ToList(),
        filter.Categories?.ToList()
        ?? touched.SelectMany(p => p.Categories).Distinct(StringComparer.OrdinalIgnoreCase)
            .OrderBy(c => c, StringComparer.OrdinalIgnoreCase).ToList(),
        filter.Kinds?.ToList() ?? [PrimKind.Solid, PrimKind.Mesh],
        filter.Layers?.ToList() ?? [],
        filter.Exclusions?.ToList() ?? [], this.QuestionScope ?? this.Scope, this.Reach, this.Curves ? SpaceDetail.MeshWithCurves : this.Detail, this.AcquisitionRequested);
}
