using Pe.Revit.Loader.Documents;
using Pe.Shared.RevitData;

namespace Pe.Revit.Space;

/// <summary>Operation-owned geometry, bound to the SDK opening and revision, sharing session-scoped source-local acquisitions.</summary>
public static class SpaceWorld {
    /// <summary>Retires session acquisition once per document event: SDK close and re-key are the only invalidation routes.</summary>
    public static void Wire(IDocumentTracker documents) {
        // Bind Pe.Space into the host add-in's load context at startup alongside Pe.Revit.Space so
        // Revit test assemblies never split Pe.Space type identity across load contexts.
        System.Runtime.CompilerServices.RuntimeHelpers.RunClassConstructor(typeof(SceneProjector).TypeHandle);
        documents.Closed += key => {
            GeometryLedger.Closed(key.Value);
            SpaceAcquisitionStore.Closed(key.Value);
        };
        documents.KeyChanged += (tracked, oldKey) => {
            GeometryLedger.Renamed(oldKey.Value, tracked.Key.Value);
            // The re-key moved the fence's key epoch, so nothing cached under the old key can be read again.
            SpaceAcquisitionStore.Renamed(oldKey.Value, tracked.Key.Value);
        };
    }

    /// <summary>Explicit whole-model geometry door for scripts and Pods. Cold Chadds costs 220 s and +9.4 GiB;
    /// native geometry remains until document close. Prefer scoped reads for smaller questions.</summary>
    public static World Prepare(Document document) {
        var world = new World(PeDocumentIdentity.KeyOf(document).Value);
        world.BuildAll(document);
        return world;
    }

    /// <summary>
    ///     What one question can touch, and nothing more: every source placement loads only the elements whose bounds meet
    ///     <paramref name="reach" /> (host-frame boxes as 8 corners; default the scope itself), through the /ducts context
    ///     read: one quick filter per placement, ids counted before any load, triangle-less classes never loaded. A verb
    ///     asks this world only inside <paramref name="scope" />; a question outside it refuses unacquired geometry.
    ///     Every source is planned before geometry acquisition; the stamp reports estimated and retained cost.
    ///     <paramref name="curves" /> reads CAD ribbons: a site DWG's ribbons were 2.6 M of a 10 ft Cleremont Sweep's
    ///     2.75 M triangles, and no default question asks for Curve2D.
    /// </summary>
    public static World Prepare(Document document, Aabb scope, IReadOnlyList<XYZ[]>? reach = null, bool curves = false) {
        var world = new World(PeDocumentIdentity.KeyOf(document).Value, scope, curves);
        world.BuildWithin(document, reach ?? [scope.Corners()]);
        return world;
    }

    internal static World SceneSources(Document document) {
        var world = new World(PeDocumentIdentity.KeyOf(document).Value);
        world.InitializeSources(document);
        return world;
    }
}

/// <summary>One operation's source documents, triangles and query indexes.</summary>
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
    /// <summary>The host-frame box this world was read for; null when it holds the whole model.</summary>
    public Aabb? Scope { get; }
    /// <summary>Whether CAD imports were read as Curve2D ribbons. A whole-model world always reads them.</summary>
    public bool Curves { get; }
    public long CurrentEpoch { get; private set; }
    public DateTime BuiltUtc { get; internal set; }
    internal IReadOnlyList<Partition> Partitions => this._partitions;
    internal Document HostDocument => this._partitions[0].Doc;
    private readonly List<DiscoveredUnreadLink> _unread = [];
    /// <summary>Link placements not acquired: unloaded, unavailable on this machine, or nested attached links.</summary>
    internal IReadOnlyList<DiscoveredUnreadLink> Unread => this._unread;

    internal void InitializeSources(Document host) {
        var primary = new Partition(0, host, SourceKind.Host, null, Transform.Identity, PeDocumentIdentity.Observe(host).Revision);
        this._partitions.Add(primary);
        this.CurrentEpoch = primary.SessionScope.Basis.Revision;
        this.HostFence = primary.SessionScope.Basis.Fence;
        var topLevelTransforms = new Dictionary<string, Transform>(StringComparer.Ordinal);
        var topLevelIfc = new Dictionary<string, IfcLinkDiscoveryResult>(StringComparer.Ordinal);
        var discovered = SourceInventory.Discover(this.HostDocumentKey, host,
            doc => ReadDirectLinks(doc, ReferenceEquals(doc, host), topLevelTransforms, topLevelIfc));
        var source = 1;
        foreach (var loaded in discovered.Loaded) {
            var ifcDiscovery = topLevelIfc.TryGetValue(loaded.PlacementChainUniqueId, out var d)
                ? d
                : IfcLinkDiscoveryResult.NotIfc;
            this._partitions.Add(new Partition(source++, loaded.Document, ifcDiscovery.Kind, loaded.LinkInstanceId,
                topLevelTransforms[loaded.PlacementChainUniqueId], null, loaded.PlacementChainUniqueId, ifcDiscovery));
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
        Dictionary<string, Transform> topLevelTransforms,
        Dictionary<string, IfcLinkDiscoveryResult> topLevelIfc
    ) {
        var links = new FilteredElementCollector(doc).OfClass(typeof(RevitLinkInstance)).Cast<RevitLinkInstance>().ToList();
        var nodes = new List<LinkPlacementNode<Document>>(links.Count);
        foreach (var link in links) {
            var type = doc.GetElement(link.GetTypeId()) as RevitLinkType;
            var linked = link.GetLinkDocument();
            var transform = link.GetTotalTransform();
            // An unread or nested placement is disclosed, never silently dropped.
            var state = linked is not null
                ? SceneSourceState.Loaded
                : type?.GetLinkedFileStatus() is LinkedFileStatus.Unloaded or LinkedFileStatus.LocallyUnloaded
                    or LinkedFileStatus.InClosedWorkset ? SceneSourceState.Unloaded : SceneSourceState.Unavailable;
            var attachment = type is { AttachmentType: AttachmentType.Overlay }
                ? LinkAttachmentKind.Overlay
                : LinkAttachmentKind.Attachment;
            var isNestedInHost = isHost && type?.IsNestedLink == true;
            var loadedKey = linked is not null ? PeDocumentIdentity.KeyOf(linked).Value : null;
            if (isHost && !isNestedInHost && linked is not null) {
                topLevelTransforms[link.UniqueId] = transform;
                topLevelIfc[link.UniqueId] = IfcLinkDiscovery.ResolveLink(type, linked);
            }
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

    internal void BuildWithin(Document host, IReadOnlyList<XYZ[]> reach) {
        this.InitializeSources(host);
        this.AcquisitionRequested = true;
        this.Reach = reach.Select(box => (IReadOnlyList<double>)box.SelectMany(p => new[] { p.X, p.Y, p.Z }).ToArray()).ToArray();
        var scope = this.Scope!.Value;
        var asked = this.AskedRegion(scope, this.Curves);
        RegionRebase? rebase = null;
        if (!host.IsModifiable && SpaceAcquisitionStore.TryReuseRegion(this, asked, reach, this.Curves, out rebase)) {
            this.Reused = true;
            this.Rebase = rebase;
            this.Acquisition = new GeometryLedger.Read(this._partitions.Select(ReachPlan.Empty).ToList());
            return;
        }
        this.Rebase = rebase;
        // Plan every source and CAD ribbon reach before geometry acquisition.
        var plans = this._partitions.Select(partition => partition.Plan(reach, scope.Corners())).ToList();
        if (this.Curves) plans = plans.Select(plan => plan.Source.WithImports(plan, scope)).ToList();
        this.Acquisition = new GeometryLedger.Read(plans);
        foreach (var plan in plans) {
            var partition = plan.Source;
            partition.Build(this.CurrentEpoch, partition.Load(plan).Kept, this.Curves);
        }
        this.BuiltUtc = DateTime.UtcNow;
        if (asked.Rules.CoversBox(scope)) {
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

    /// <summary>What these partitions did not read, every deferral folded into one per placement
    /// (<see cref="SpaceCoverage.CollapseDeferrals(IEnumerable{Omission})" />): a slice stop defers tens of thousands.</summary>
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

    /// <summary>Refuses a question this world was not read for: geometry outside its scope was never loaded.</summary>
    internal void Require(Aabb question, Filter? filter = null) {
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
        // Deferrals fold into one counted, bounded gap per placement; each other gap names its one subject.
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

    /// <summary>
    ///     Spells out the gate the verb ran under. A null axis on the filter is replaced by what the
    ///     default actually means: every partition kind in the world, every category the touched
    ///     partitions hold, and the two obstructing kinds. A caller must never have to guess.
    /// </summary>
    private Resolved Resolve(IReadOnlyList<Partition> touched, Filter filter) => new(
        filter.Sources?.ToList() ?? this._partitions.Select(p => p.Kind).Distinct().ToList(),
        filter.Categories?.ToList()
        ?? touched.SelectMany(p => p.Categories).Distinct(StringComparer.OrdinalIgnoreCase)
            .OrderBy(c => c, StringComparer.OrdinalIgnoreCase).ToList(),
        filter.Kinds?.ToList() ?? [PrimKind.Solid, PrimKind.Mesh],
        // Layers are echoed only when they were a gate. Empty means no layer restriction was in
        // force, which the Kinds line already makes decisive: without Curve2D nothing has a layer.
        filter.Layers?.ToList() ?? [],
        filter.Exclusions?.ToList() ?? [], this.QuestionScope ?? this.Scope, this.Reach, this.Curves ? SpaceDetail.MeshWithCurves : this.Detail, this.AcquisitionRequested);
}
