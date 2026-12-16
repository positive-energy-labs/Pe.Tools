using Pe.Revit.Loader.Documents;
using Pe.Shared.RevitData;

namespace Pe.Revit.Space;

/// <summary>Operation-owned geometry, bound to the SDK opening and revision, sharing session-scoped source-local acquisitions.</summary>
public static class SpaceWorld {
    /// <param name="idle">Runs work once on the next Revit idle; the link tripwire runs there after a document opens.</param>
    public static void Wire(IDocumentTracker documents, Action<Action>? idle = null) {
        if (idle is not null) documents.Opened += tracked => Partition.PrewitnessOnIdle(tracked.Resolve(), idle);
        documents.Closed += key => {
            GeometryLedger.Closed(key.Value);
            SessionAcquisition.Closed(key.Value);
            LinkedGeometryStore.Evict(key);
        };
        documents.KeyChanged += (tracked, oldKey) => {
            GeometryLedger.Renamed(oldKey.Value, tracked.Key.Value);
            SessionAcquisition.Renamed(oldKey.Value, tracked.Key.Value);
            // The re-key moved the fence's key epoch, so nothing cached under the old key can be read again.
            LinkedGeometryStore.Evict(oldKey);
        };
    }

    /// <summary>Explicit whole-model geometry door for scripts and Pods. Cold Chadds costs 220 s and +9.4 GiB;
    /// native geometry remains until document close. Prefer scoped reads for smaller questions.</summary>
    public static World Prepare(Document document) {
        var world = new World(PeDocumentIdentity.KeyOf(document).Value, Epoch(document));
        world.BuildAll(document);
        LinkedGeometryStore.Prune();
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
        var world = new World(PeDocumentIdentity.KeyOf(document).Value, Epoch(document), scope, curves);
        world.BuildWithin(document, reach ?? [scope.Corners()]);
        LinkedGeometryStore.Prune();
        return world;
    }

    internal static World SceneSources(Document document) {
        var world = new World(PeDocumentIdentity.KeyOf(document).Value, Epoch(document));
        world.InitializeSources(document);
        return world;
    }

    public static long Epoch(Document document) => PeDocumentIdentity.Observe(document).Revision;

    internal static LinkedGeometryStore.HostPackGeneration? HostGeneration(Document document) {
        var basis = PeDocumentIdentity.Observe(document);
        return new(new(basis.Key, basis.Fence), basis.Revision);
    }

    internal static SourceRevision Revision(Document document, string? version) {
        var wire = PeDocumentIdentity.Observe(document).ToWire();
        return new(RevisionKind.Observed, wire.Revision, version, null, wire.Fence, wire);
    }
}

/// <summary>One operation's source documents, triangles and query indexes.</summary>
public sealed class World {
    private readonly List<Partition> _partitions = [];
    private IReadOnlyList<SourceObservation> _observations = [];
    internal IReadOnlyList<IReadOnlyList<double>>? Reach { get; set; }
    internal string Representation { get; set; } = "native-mesh";
    internal bool AcquisitionRequested { get; set; }
    internal Aabb? QuestionScope { get; set; }
    internal GeometryLedger.Read? Acquisition { get; set; }
    internal DocumentOpenFence HostFence { get; private set; } = new("", "", 0);
    internal SearchedRegion? SearchedRegion { get; set; }
    internal bool Reused { get; set; }
    internal RegionRebase? Rebase { get; set; }
    internal IReadOnlyList<SourceObservation> Observations => this._observations;
    public GeometryCost? GeometryCost => this.Acquisition?.Report();

    internal World(string hostKey, long epoch, Aabb? scope = null, bool curves = true) {
        this.HostDocumentKey = hostKey; this.CurrentEpoch = epoch; this.Scope = scope; this.Curves = curves;
    }
    public string HostDocumentKey { get; }
    /// <summary>The host-frame box this world was read for; null when it holds the whole model.</summary>
    public Aabb? Scope { get; }
    /// <summary>Whether CAD imports were read as Curve2D ribbons. A whole-model world always reads them.</summary>
    public bool Curves { get; }
    public long CurrentEpoch { get; private set; }
    public DateTime BuiltUtc { get; private set; }
    internal IReadOnlyList<Partition> Partitions => this._partitions;
    internal Document HostDocument => this._partitions[0].Doc;
    private readonly List<(long LinkInstanceId, string UniqueId, string Name, SceneSourceState State, Transform Transform)> _unread = [];
    /// <summary>Link placements with no readable document: unloaded, or unavailable on this machine.</summary>
    internal IReadOnlyList<(long LinkInstanceId, string UniqueId, string Name, SceneSourceState State, Transform Transform)> Unread => this._unread;

    internal void InitializeSources(Document host) {
        var hostBasis = PeDocumentIdentity.Observe(host).ToWire();
        this.CurrentEpoch = hostBasis.Revision;
        this.HostFence = hostBasis.Fence;
        this._partitions.Add(new Partition(0, host, SourceKind.Host, null, Transform.Identity, SpaceWorld.HostGeneration(host)));
        var links = new FilteredElementCollector(host).OfClass(typeof(RevitLinkInstance)).Cast<RevitLinkInstance>().ToList();
        var source = 1;
        foreach (var link in links) {
            var linked = link.GetLinkDocument();
            if (linked is null) {
                // An unread placement is disclosed, never silently dropped (Manuella: every link unloaded).
                var type = host.GetElement(link.GetTypeId()) as RevitLinkType;
                var state = type?.GetLinkedFileStatus() is LinkedFileStatus.Unloaded or LinkedFileStatus.LocallyUnloaded
                    or LinkedFileStatus.InClosedWorkset ? SceneSourceState.Unloaded : SceneSourceState.Unavailable;
                this._unread.Add((link.Id.Value(), link.UniqueId, type?.Name ?? link.Name, state, link.GetTotalTransform()));
                continue;
            }
            var kind = linked.Title.IndexOf(".ifc", StringComparison.OrdinalIgnoreCase) >= 0 ? SourceKind.IfcLink : SourceKind.RevitLink;
            this._partitions.Add(new Partition(source++, linked, kind, link.Id.Value(), link.GetTotalTransform(), null, link.UniqueId));
        }
        foreach (var partition in this._partitions)
            partition.Placement = new Placement(this.HostDocumentKey, partition.LinkInstanceUniqueId);
        this._observations = this._partitions.Select(p => new SourceObservation(p.Placement, p.DocumentKey,
            SpaceWorld.Revision(p.Doc, Version(p.Doc)), Matrix(p.Transform), SceneSourceState.Loaded))
            .Concat(this._unread.Select(p => new SourceObservation(new Placement(this.HostDocumentKey, p.UniqueId), null,
                new SourceRevision(RevisionKind.Unavailable, null, null, RevisionUnavailableReason.SourceUnread), Matrix(p.Transform), p.State))).ToArray();
        this.BuiltUtc = DateTime.UtcNow;
    }

    internal void BuildAll(Document host) {
        this.InitializeSources(host);
        this.AcquisitionRequested = true;
        var asked = this.AskedRegion(SessionAcquisition.WholeModelReach, curves: true);
        RegionRebase? rebase = null;
        if (!host.IsModifiable && SessionAcquisition.TryReuseRegion(this, asked, reach: null, curves: true, out var covered, out rebase)) {
            this.Reused = true;
            this.Rebase = rebase;
            this.SearchedRegion = covered;
            this.Acquisition = new GeometryLedger.Read(this._partitions.Select(ReachPlan.Empty).ToList());
            this.BuiltUtc = DateTime.UtcNow;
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
            SessionAcquisition.RecordRegion(recorded, this._observations, entries, wholeModel: true);
        }
    }

    internal void BuildWithin(Document host, IReadOnlyList<XYZ[]> reach) {
        this.InitializeSources(host);
        this.AcquisitionRequested = true;
        this.Reach = reach.Select(box => (IReadOnlyList<double>)box.SelectMany(p => new[] { p.X, p.Y, p.Z }).ToArray()).ToArray();
        var scope = this.Scope!.Value;
        var asked = this.AskedRegion(scope, this.Curves);
        RegionRebase? rebase = null;
        if (!host.IsModifiable && SessionAcquisition.TryReuseRegion(this, asked, reach, this.Curves, out var covered, out rebase)) {
            this.Reused = true;
            this.Rebase = rebase;
            this.SearchedRegion = covered;
            this.Acquisition = new GeometryLedger.Read(this._partitions.Select(ReachPlan.Empty).ToList());
            this.BuiltUtc = DateTime.UtcNow;
            return;
        }
        this.Rebase = rebase;
        // Plan every source and CAD ribbon reach before geometry acquisition.
        var plans = this._partitions.Select(partition => partition.Plan(reach, scope.Corners(), obstacles: true)).ToList();
        if (this.Curves) plans = plans.Select(plan => plan.Source.WithImports(plan, scope)).ToList();
        this.Acquisition = new GeometryLedger.Read(plans);
        foreach (var plan in plans) {
            var partition = plan.Source;
            partition.Build(this.CurrentEpoch, partition.Load(plan).Kept, this.Curves);
        }
        this.BuiltUtc = DateTime.UtcNow;
        if (SessionAcquisition.ReachCoversScope(reach, scope)) {
            var recorded = asked with { Omissions = this.OmissionsFor(this._partitions) };
            this.SearchedRegion = recorded;
            if (!host.IsModifiable) {
                var entries = this._partitions.SelectMany(p => p.SessionEntries).ToArray();
                SessionAcquisition.RecordRegion(recorded, this._observations, entries, wholeModel: false);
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
            this.Representation,
            this.AcquisitionRequested),
        []);

    internal IReadOnlyList<Omission> OmissionsFor(IEnumerable<Partition> partitions) {
        var list = new List<Omission>();
        foreach (var source in this._observations)
            if (source.Availability != SceneSourceState.Loaded)
                list.Add(new Omission(source.Placement, null, CoverageReason.SourceUnread, null));
        foreach (var partition in partitions)
            foreach (var acq in partition.Outcomes) {
                var reason = acq.Outcome switch {
                    AcquisitionOutcome.Partial => CoverageReason.PartialGeometry,
                    AcquisitionOutcome.Failed => CoverageReason.FailedGeometry,
                    AcquisitionOutcome.Deferred => CoverageReason.Deferred,
                    AcquisitionOutcome.Approximate => CoverageReason.Approximate,
                    _ => (CoverageReason?)null
                };
                if (reason is { } gapReason)
                    list.Add(new Omission(acq.Placement, acq.SubjectUniqueId, gapReason, partition.KnownBox(acq.SubjectUniqueId)));
            }
        return list.Distinct().ToArray();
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
        var outcomes = seen.SelectMany(p => p.Outcomes).Where(a => filter.Exclusions is null || !filter.Exclusions.Any(e =>
            e.Placement == a.Placement && e.SubjectUniqueId == a.SubjectUniqueId
            && sources.Any(s => s.Placement == a.Placement && s.DocumentKey == e.DocumentKey))).ToArray();
        var acquisition = outcomes.GroupBy(a => (a.Placement, a.SubjectUniqueId)).Select(g => g.OrderBy(a => a.Outcome switch {
            AcquisitionOutcome.Failed => 0, AcquisitionOutcome.Partial => 1, AcquisitionOutcome.Deferred => 2,
            AcquisitionOutcome.Approximate => 3, _ => 4
        }).First()).ToArray();
        var gaps = sources.Where(s => s.Availability != SceneSourceState.Loaded)
            .Select(s => new CoverageGap(s.Placement, null, CoverageReason.SourceUnread, 1))
            .Concat(outcomes.Where(a => a.Outcome is AcquisitionOutcome.Partial or AcquisitionOutcome.Failed or AcquisitionOutcome.Deferred or AcquisitionOutcome.Approximate)
                .Select(a => new CoverageGap(a.Placement, a.SubjectUniqueId, a.Outcome switch {
                    AcquisitionOutcome.Partial => CoverageReason.PartialGeometry, AcquisitionOutcome.Failed => CoverageReason.FailedGeometry,
                    AcquisitionOutcome.Deferred => CoverageReason.Deferred, _ => CoverageReason.Approximate
                }, 1))).Distinct().ToArray();
        return new SpatialEvidence(this.HostDocumentKey, this.CurrentEpoch, this.BuiltUtc, SpatialEvidence.HostInternalFt,
            Resolve(seen, filter), sources, acquisition, gaps) {
            GeometryCost = this.GeometryCost,
            SearchedRegion = this.AcquisitionRequested ? this.SearchedRegion : null,
            Reused = this.AcquisitionRequested && this.Reused,
            Rebase = this.AcquisitionRequested ? this.Rebase : null
        };
    }

    private static string? Version(Document document) {
        try { using var version = Document.GetDocumentVersion(document); return version.VersionGUID == Guid.Empty ? null : version.VersionGUID.ToString("D"); }
        catch { return null; }
    }

    private static IReadOnlyList<double> Matrix(Transform t) => [
        t.BasisX.X, t.BasisX.Y, t.BasisX.Z, 0, t.BasisY.X, t.BasisY.Y, t.BasisY.Z, 0,
        t.BasisZ.X, t.BasisZ.Y, t.BasisZ.Z, 0, t.Origin.X, t.Origin.Y, t.Origin.Z, 1
    ];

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
        filter.Exclusions?.ToList() ?? [], this.QuestionScope ?? this.Scope, this.Reach, this.Representation, this.AcquisitionRequested);
}
