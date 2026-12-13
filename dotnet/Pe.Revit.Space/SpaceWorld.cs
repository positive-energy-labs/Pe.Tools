using System.Threading;
using System.Threading.Tasks;
using Pe.Revit.Loader.Documents;
using Serilog;

namespace Pe.Revit.Space;

/// <summary>Operation-owned geometry. Document change epochs live in <see cref="DocumentClock" />.</summary>
public static class SpaceWorld {
    private const string IdentityPlacement = "0,0,0,1,0,0,0,1,0,0,0,1";
    private static readonly Dictionary<string, long> SavedEpochs = new(StringComparer.OrdinalIgnoreCase);
    private static readonly object SavedSync = new();
    private static int _pruneRunning;

    /// <param name="idle">Runs work once on the next Revit idle; the link tripwire runs there after a document opens.</param>
    public static void Wire(IDocumentTracker documents, Action<Action>? idle = null) {
        // Per-tracker observed sequence so standalone callers (e.g. proof tests wiring only SpaceWorld)
        // still drive DocumentClock while AppCore (which wires DocumentClock first) never double-increments.
        var observedSeq = new Dictionary<string, long>(StringComparer.OrdinalIgnoreCase);
        var observedSync = new object();

        if (idle is not null) documents.Opened += tracked => Partition.PrewitnessOnIdle(tracked.Resolve(), idle);
        documents.Changed += (tracked, change) => {
            var doc = tracked.Resolve();
            var key = OpenKey(doc);
            var current = DocumentClock.Seq(key);
            var alreadyRecorded = false;
            lock (observedSync) {
                observedSeq.TryGetValue(key, out var seen);
                if (current != seen) {
                    observedSeq[key] = current;
                    alreadyRecorded = true;
                }
            }
            if (alreadyRecorded) return;

            var added = change.GetAddedElementIds();
            var modified = change.GetModifiedElementIds();
            var deleted = change.GetDeletedElementIds();
            var total = added.Count + modified.Count + deleted.Count;
            long next;
            if (total == 0) next = DocumentClock.RecordChange(key, Array.Empty<long>());
            else if (total > DocumentClock.MaxDeltaIds) next = DocumentClock.RecordOversizedChange(key);
            else {
                var ids = new long[total];
                var i = 0;
                foreach (var id in added) ids[i++] = id.Value();
                foreach (var id in modified) ids[i++] = id.Value();
                foreach (var id in deleted) ids[i++] = id.Value();
                next = DocumentClock.RecordChange(key, ids);
            }
            lock (observedSync) observedSeq[key] = next;
        };
        documents.Saved += (tracked, _) => {
            var key = tracked.Key.Value;
            DocumentClock.RecordSave(key);
            var seq = DocumentClock.Seq(key);
            lock (SavedSync) SavedEpochs[key] = seq;
            lock (observedSync) observedSeq[key] = seq;
        };
        documents.Closed += key => {
            lock (observedSync) observedSeq.Remove(key.Value);
            lock (SavedSync) SavedEpochs.Remove(key.Value);
            DocumentClock.RecordClose(key.Value);
            GeometryLedger.Closed(key.Value);
            LinkedGeometryStore.Evict(key);
        };
        documents.KeyChanged += (tracked, oldKey) => {
            // First save or SaveAs: the open document is the same, so its change state follows the new key.
            DocumentClock.RecordRename(oldKey.Value, tracked.Key.Value);
            var doc = tracked.Resolve();
            if (!doc.IsModified) DocumentClock.RecordSave(tracked.Key.Value);
            var seq = DocumentClock.Seq(tracked.Key.Value);
            lock (observedSync) {
                observedSeq.Remove(oldKey.Value);
                observedSeq[tracked.Key.Value] = seq;
            }
            lock (SavedSync) {
                if (SavedEpochs.TryGetValue(oldKey.Value, out var saved)) {
                    SavedEpochs.Remove(oldKey.Value);
                    SavedEpochs[tracked.Key.Value] = doc.IsModified ? saved : seq;
                } else if (!doc.IsModified) {
                    SavedEpochs[tracked.Key.Value] = seq;
                }
            }
            GeometryLedger.Renamed(oldKey.Value, tracked.Key.Value);
            // The re-key moved the fence's key epoch, so nothing cached under the old key can be read again.
            LinkedGeometryStore.Evict(oldKey);
        };
    }

    /// <summary>The one key for in-memory state of an open document: the key the tracker's Closed and KeyChanged
    /// events carry (DocumentCacheKeyProofTests). A loaded link has one too, so its state leaves with its last host.</summary>
    internal static string OpenKey(Document document) => PeDocumentIdentity.KeyOf(document).Value;

    /// <summary>Explicit whole-model geometry door for scripts and Pods. Cold Chadds costs 220 s and +9.4 GiB;
    /// native geometry remains until document close. Prefer scoped reads for smaller questions.</summary>
    public static World Prepare(Document document) {
        var world = new World(PeDocumentIdentity.KeyOf(document).Value, Epoch(document));
        world.BuildAll(document);
        SchedulePrune();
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
        SchedulePrune();
        return world;
    }

    internal static World SceneSources(Document document) {
        var world = new World(PeDocumentIdentity.KeyOf(document).Value, Epoch(document));
        world.InitializeSources(document);
        return world;
    }

    public static long Epoch(Document document) => DocumentClock.Seq(document);

    /// <summary>The host pack generation of this exact open now: SDK key, full fence and change epoch (ADR 0060). A key
    ///     survives a reopen and its fence does not, so a reopen never reads the old open's packs.</summary>
    internal static LinkedGeometryStore.HostPackGeneration? HostGeneration(Document document) =>
        LinkedGeometryStore.OpenLifetime.Of(document) is { } lifetime ? new(lifetime, Epoch(document)) : null;

    /// <summary>
    ///     Resolves the host geometry store for an open saved document. Clean saved hosts use <see cref="LinkedGeometryStore.ForHost" />.
    ///     When unsaved edits exist and <see cref="DocumentClock" /> has exact per-element dirty tracking since the last save,
    ///     reuses the saved-baseline store for untouched elements while callers bypass it for dirty elements via
    ///     <see cref="DocumentClock.IsUnsavedDirty" />.
    /// </summary>
    internal static LinkedGeometryStore? HostStore(Document doc, LinkedGeometryStore.HostPackGeneration generation) {
        try {
            if (doc.IsModifiable) return null;
            var key = OpenKey(doc);
            var currentEpoch = Epoch(doc);
            if (!doc.IsModified) {
                var store = LinkedGeometryStore.ForHost(doc, generation);
                if (store is not null && generation.Epoch == currentEpoch) {
                    lock (SavedSync) SavedEpochs[key] = currentEpoch;
                }
                return store;
            }

            long savedEpoch;
            lock (SavedSync) SavedEpochs.TryGetValue(key, out savedEpoch);
            // Only reuse clean-element baseline when DocumentClock has actively tracked edits since save
            // and no uncertain delta (empty rollback / >1024 IDs) occurred since save.
            if (currentEpoch <= savedEpoch || DocumentClock.UnsavedState(key).UncertainSinceSave) return null;
            using var loaded = Document.GetDocumentVersion(doc);
            if (loaded.VersionGUID == Guid.Empty || loaded.NumberOfSaves < 1) return null;
            var baseline = generation with { Epoch = savedEpoch };
            return LinkedGeometryStore.Host(baseline,
                $"{doc.Application.VersionNumber}|{doc.Application.VersionBuild}||{PeDocumentIdentity.SourceOf(doc).Value}|{loaded.VersionGUID:D}|{loaded.NumberOfSaves}|{IdentityPlacement}");
        } catch (Exception ex) {
            Log.Debug(ex, "Host geometry cache identity unavailable; extracting current geometry");
            return null;
        }
    }

    private static void SchedulePrune() {
        if (Interlocked.CompareExchange(ref _pruneRunning, 1, 0) != 0) return;
        _ = Task.Run(() => {
            try { LinkedGeometryStore.Prune(); }
            finally { Interlocked.Exchange(ref _pruneRunning, 0); }
        });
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
    private readonly List<(long LinkInstanceId, string UniqueId, string Name, SceneSourceState State, IReadOnlyList<double> ToHost)> _unread = [];
    /// <summary>Link placements with no readable document: unloaded, or unavailable on this machine.</summary>
    internal IReadOnlyList<(long LinkInstanceId, string UniqueId, string Name, SceneSourceState State, IReadOnlyList<double> ToHost)> Unread => this._unread;

    internal void InitializeSources(Document host) {
        this._partitions.Add(new Partition(0, host, SourceKind.Host, null, Transform.Identity, SpaceWorld.HostGeneration(host)));
        List<RevitLinkInstance> links;
        using (var collector = new FilteredElementCollector(host))
            links = collector.OfClass(typeof(RevitLinkInstance)).Cast<RevitLinkInstance>().ToList();
        var source = 1;
        foreach (var link in links) {
            var linked = link.GetLinkDocument();
            if (linked is null) {
                // An unread placement is disclosed, never silently dropped (Manuella: every link unloaded).
                var type = host.GetElement(link.GetTypeId()) as RevitLinkType;
                var state = type?.GetLinkedFileStatus() is LinkedFileStatus.Unloaded or LinkedFileStatus.LocallyUnloaded
                    or LinkedFileStatus.InClosedWorkset ? SceneSourceState.Unloaded : SceneSourceState.Unavailable;
                using var xf = link.GetTotalTransform();
                this._unread.Add((link.Id.Value(), link.UniqueId, type?.Name ?? link.Name, state, Matrix(xf)));
                continue;
            }
            var kind = linked.Title.IndexOf(".ifc", StringComparison.OrdinalIgnoreCase) >= 0 ? SourceKind.IfcLink : SourceKind.RevitLink;
            this._partitions.Add(new Partition(source++, linked, kind, link.Id.Value(), link.GetTotalTransform(), null, link.UniqueId));
        }
        foreach (var partition in this._partitions)
            partition.Placement = new Placement(this.HostDocumentKey, partition.LinkInstanceUniqueId);
        this._observations = this._partitions.Select(p => new SourceObservation(p.Placement, p.DocumentKey,
            new SourceRevision(RevisionKind.Observed, SpaceWorld.Epoch(p.Doc), Version(p.Doc), null), Matrix(p.Transform), SceneSourceState.Loaded))
            .Concat(this._unread.Select(p => new SourceObservation(new Placement(this.HostDocumentKey, p.UniqueId), null,
                new SourceRevision(RevisionKind.Unavailable, null, null, RevisionUnavailableReason.SourceUnread), p.ToHost, p.State))).ToArray();
        this.BuiltUtc = DateTime.UtcNow;
    }

    internal void BuildAll(Document host) {
        this.InitializeSources(host);
        this.AcquisitionRequested = true;
        var plans = this._partitions.Select(p => {
            using var collector = new FilteredElementCollector(p.Doc).WhereElementIsNotElementType();
            return ReachPlan.Empty(p) with { Keep = collector.ToElementIds().ToArray() };
        }).ToList();
        this.Acquisition = new GeometryLedger.Read(plans);
        foreach (var plan in plans) plan.Source.Build(this.CurrentEpoch, plan.Source.Load(plan).Kept);
        this.BuiltUtc = DateTime.UtcNow;
    }

    internal void BuildWithin(Document host, IReadOnlyList<XYZ[]> reach) {
        this.InitializeSources(host);
        this.AcquisitionRequested = true;
        this.Reach = reach.Select(box => (IReadOnlyList<double>)box.SelectMany(p => new[] { p.X, p.Y, p.Z }).ToArray()).ToArray();
        var scope = this.Scope!.Value;
        // Plan every source and CAD ribbon reach before geometry acquisition.
        var plans = this._partitions.Select(partition => partition.Plan(reach, scope.Corners(), obstacles: true)).ToList();
        if (this.Curves) plans = plans.Select(plan => plan.Source.WithImports(plan, scope)).ToList();
        this.Acquisition = new GeometryLedger.Read(plans);
        foreach (var plan in plans) {
            var partition = plan.Source;
            partition.Build(this.CurrentEpoch, partition.Load(plan).Kept, this.Curves);
        }
        this.BuiltUtc = DateTime.UtcNow;
    }

    /// <summary>The RevitLinkInstance element id for a partition source ordinal, or null for the host partition.</summary>
    public long? LinkInstanceIdOf(int source) {
        if ((uint)source < (uint)this._partitions.Count && this._partitions[source].Source == source)
            return this._partitions[source].LinkInstanceId;
        foreach (var partition in this._partitions)
            if (partition.Source == source) return partition.LinkInstanceId;
        return null;
    }

    /// <summary>Refuses a question this world was not read for: geometry outside its scope or sparse reach was never loaded.</summary>
    internal void Require(Aabb question, Filter? filter = null) {
        if (this.Scope is { } scope && !scope.Contains(question))
            throw new ArgumentException($"The question {question} lies outside the scope {scope} this Space world was read for.");
        if (this.Reach is not null)
            this.RequireCoveredByReach([question]);
        if (!this.Curves && filter?.Kinds?.Contains(PrimKind.Curve2D) == true)
            throw new ArgumentException("This Space world was read without CAD ribbons; prepare one with curves for a Curve2D question.");
    }

    /// <summary>Refuses a multi-part question (e.g. sweep segments or batch probe columns) unless every part is covered by this world's scope and prepared reach.</summary>
    internal void Require(IReadOnlyList<Aabb> parts, Filter? filter = null) {
        if (this.Scope is { } scope) {
            foreach (var part in parts) {
                if (!scope.Contains(part))
                    throw new ArgumentException($"The question {part} lies outside the scope {scope} this Space world was read for.");
            }
        }
        if (this.Reach is not null)
            this.RequireCoveredByReach(parts);
        if (!this.Curves && filter?.Kinds?.Contains(PrimKind.Curve2D) == true)
            throw new ArgumentException("This Space world was read without CAD ribbons; prepare one with curves for a Curve2D question.");
    }

    private void RequireCoveredByReach(IReadOnlyList<Aabb> parts) {
        if (this.Reach is null) return;
        if (this.Reach.Count == 0)
            throw new ArgumentException("This Space world was prepared with an empty reach; no geometry was loaded.");

        var reachBoxes = new List<Aabb>(this.Reach.Count);
        foreach (var coords in this.Reach) {
            if (coords.Count < 3) continue;
            double minX = double.PositiveInfinity, minY = double.PositiveInfinity, minZ = double.PositiveInfinity;
            double maxX = double.NegativeInfinity, maxY = double.NegativeInfinity, maxZ = double.NegativeInfinity;
            for (var i = 0; i + 2 < coords.Count; i += 3) {
                var x = coords[i];
                var y = coords[i + 1];
                var z = coords[i + 2];
                if (x < minX) minX = x; if (x > maxX) maxX = x;
                if (y < minY) minY = y; if (y > maxY) maxY = y;
                if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
            }
            if (minX <= maxX) reachBoxes.Add(new Aabb(minX, minY, minZ, maxX, maxY, maxZ));
        }

        if (reachBoxes.Count == 0)
            throw new ArgumentException("This Space world has no valid prepared reach boxes; no geometry was loaded.");

        const double Tol = 1e-6;
        foreach (var part in parts) {
            if (part.MinX > part.MaxX) continue; // empty AABB
            var covered = false;
            foreach (var rb in reachBoxes) {
                if (rb.MinX - Tol <= part.MinX && rb.MaxX + Tol >= part.MaxX
                    && rb.MinY - Tol <= part.MinY && rb.MaxY + Tol >= part.MaxY
                    && rb.MinZ - Tol <= part.MinZ && rb.MaxZ + Tol >= part.MaxZ) {
                    covered = true;
                    break;
                }
            }
            if (!covered)
                throw new ArgumentException($"The question {part} is not covered by the prepared sparse reach of this Space world.");
        }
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
            Resolve(seen, filter), sources, acquisition, gaps) { GeometryCost = this.GeometryCost };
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
