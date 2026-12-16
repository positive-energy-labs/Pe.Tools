using Pe.Revit.Loader.Documents;
using Pe.Shared.RevitData;

namespace Pe.Revit.Space;

/// <summary>
///     Session-scoped shared acquisition memory held alongside <see cref="GeometryLedger" />.
///     Stores only pure managed, source-local element geometry and completed <see cref="SearchedRegion" /> records
///     (never Revit <c>Document</c>, <c>Element</c>, <c>World</c>, or <c>Partition</c> references, so operation
///     worlds remain immediately collectable). Placements live separately and are applied on read.
///     Durable host-side persistence belongs to J4; this store never writes through the Revit pack writer.
/// </summary>
internal static class SessionAcquisition {
    internal static readonly Aabb WholeModelReach = new(-1e7, -1e7, -1e7, 1e7, 1e7, 1e7);

    // Bounded in-memory caps so repeated whole-model scripts cannot grow session RAM without limit.
    private const int MaxRegionsPerOpening = 64;
    // One scene may acquire 2 x its 3M triangle cap (SceneBudget.Mesh), all recorded here as whole captures.
    // The cap holds one full warm scene plus headroom, so a re-read (radius 10 -> 12) never evicts what it is
    // about to reuse: LRU under a too-small cap evicts exactly the next element a same-order re-read asks for.
    // 8M x 40-byte triangles is about 320 MB of managed arrays.
    private const long MaxRetainedTriangles = 8_000_000;
    // Strictly separate bounded cap for cropped straddler picture captures (never replayable offline,
    // never evicts whole-element Geometries). Exceeds SceneRequest maxTriangles (3M) so one valid cropped element fits.
    private const long MaxRetainedCroppedTriangles = 4_000_000;

    internal readonly record struct SourceScope(DocumentBasisRef Basis, string Worksets);

    /// <summary>Key for picture-only cropped straddler captures. Never enters whole-element Geometries or offline replay.</summary>
    internal readonly record struct CroppedPictureKey(
        SourceScope Scope,
        Placement Placement,
        Frame3 Transform,
        Aabb Crop,
        string UniqueId,
        string VersionGuid
    );

    internal sealed record LocalGeometry(
        PrimRow[] Rows,
        Tri[] Triangles,
        AcquisitionOutcome Outcome,
        AcquisitionReason Reason
    );

    /// <summary>One element's geometry in host coordinates for this operation. <see cref="Local" /> is the whole,
    ///     source-local capture it was placed from, or null when the read was cropped or could not use session memory
    ///     (such an element is never replayable offline).</summary>
    internal sealed record CapturedGeometry(PrimRow[] Rows, Tri[] Triangles, Acquisition Acquisition) {
        public LocalGeometry? Local { get; init; }
    }

    internal sealed record RegionEntry(
        Placement Placement,
        ObservationKey? Key,
        SourceScope Scope,
        Acquisition Acquisition,
        long ElementId,
        string? Category,
        Aabb? HostBox
    );

    internal sealed record RecordedRegion(
        SearchedRegion Region,
        IReadOnlyList<RegionEntry> Entries,
        DateTime AcquiredAt
    );

    private sealed class GeometryEntry {
        public readonly SourceScope Scope;
        public readonly ObservationKey Key;
        public readonly LocalGeometry Geometry;
        public readonly LinkedListNode<GeometryEntry> Node;

        public GeometryEntry(SourceScope scope, ObservationKey key, LocalGeometry geometry) {
            (this.Scope, this.Key, this.Geometry) = (scope, key, geometry);
            this.Node = new LinkedListNode<GeometryEntry>(this);
        }
    }

    private sealed class CroppedPictureEntry {
        public readonly CroppedPictureKey Key;
        public readonly CapturedGeometry Geometry;
        public readonly LinkedListNode<CroppedPictureEntry> Node;

        public CroppedPictureEntry(CroppedPictureKey key, CapturedGeometry geometry) {
            (this.Key, this.Geometry) = (key, geometry);
            this.Node = new LinkedListNode<CroppedPictureEntry>(this);
        }
    }

    private static readonly object Sync = new();
    private static readonly Dictionary<(SourceScope Scope, ObservationKey Key), GeometryEntry> Geometries = new();
    // Least recently used first. Touch, store and evict are all O(1); a dense IFC records ~40k elements per scene.
    private static readonly LinkedList<GeometryEntry> Recency = new();
    private static readonly Dictionary<CroppedPictureKey, CroppedPictureEntry> CroppedPictures = new();
    private static readonly LinkedList<CroppedPictureEntry> CroppedRecency = new();
    // Newest revision recorded per source opening; older revisions are pruned only when this advances.
    private static readonly Dictionary<(string Key, DocumentOpenFence Fence), long> LatestRevision = new();
    private static readonly Dictionary<(string HostDocumentKey, DocumentOpenFence Fence), List<RecordedRegion>> Regions = new();
    private static long _retainedTriangles;
    private static long _retainedCroppedTriangles;

    internal static void Closed(string documentKey) {
        lock (Sync) {
            RemoveDocumentLocked(documentKey);
        }
    }

    internal static void Renamed(string oldKey, string newKey) {
        // KeyChanged moves the SDK fence's KeyEpoch, so no entry under the old fence can ever match again.
        // Evicting oldKey immediately avoids stale retention.
        lock (Sync) {
            RemoveDocumentLocked(oldKey);
        }
    }

    internal static bool TryGet(SourceScope scope, ObservationKey key, out LocalGeometry geometry) {
        lock (Sync) {
            if (Geometries.TryGetValue((scope, key), out var entry)) {
                TouchLocked(entry);
                geometry = entry.Geometry;
                return true;
            }
            geometry = null!;
            return false;
        }
    }

    internal static bool Record(SourceScope scope, ObservationKey key, LocalGeometry geometry) {
        if (geometry.Outcome == AcquisitionOutcome.Failed) return false;
        lock (Sync) {
            AdvanceRevisionLocked(scope);
            StoreLocked(scope, key, geometry);
            // A NativeCurves capture for a non-curve-bearing element (or its solid/mesh subset) also satisfies
            // NativeMesh reads for the same source revision without re-reading Revit.
            if (key.Representation == RepresentationKind.NativeCurves) {
                var meshKey = key with { Representation = RepresentationKind.NativeMesh };
                if (!Geometries.ContainsKey((scope, meshKey))) {
                    var meshGeometry = StripCurves(geometry);
                    if (meshGeometry is not null) StoreLocked(scope, meshKey, meshGeometry);
                }
            }
            EnforceTriangleCapLocked();
            return Geometries.ContainsKey((scope, key));
        }
    }

    internal static bool TryGetCroppedPicture(CroppedPictureKey key, out CapturedGeometry geometry) {
        lock (Sync) {
            if (CroppedPictures.TryGetValue(key, out var entry)) {
                TouchCroppedLocked(entry);
                geometry = entry.Geometry;
                return true;
            }
            geometry = null!;
            return false;
        }
    }

    internal static bool RecordCroppedPicture(CroppedPictureKey key, CapturedGeometry geometry) {
        if (geometry.Acquisition.Outcome == AcquisitionOutcome.Failed) return false;
        // Picture-only invariant: never retain a whole LocalGeometry on a cropped capture.
        var pictureOnly = geometry.Local is null ? geometry : geometry with { Local = null };
        lock (Sync) {
            AdvanceRevisionLocked(key.Scope);
            StoreCroppedLocked(key, pictureOnly);
            EnforceCroppedTriangleCapLocked();
            return CroppedPictures.ContainsKey(key);
        }
    }

    internal static void RecordRegion(
        SearchedRegion region,
        IReadOnlyList<RegionEntry> entries,
        DateTime acquiredAt
    ) {
        lock (Sync) {
            var key = (region.HostDocumentKey, region.Fence);
            if (!Regions.TryGetValue(key, out var list)) Regions[key] = list = [];
            // Replace any previously recorded regions that this newer search strictly subsumes.
            var candidate = new RecordedRegion(region, entries, acquiredAt);
            list.RemoveAll(existing => region.CoverageGap(existing.Region) is null);
            list.Add(candidate);
            if (list.Count > MaxRegionsPerOpening) list.RemoveAt(0);
        }
    }

    internal static bool TryReuseRegion(
        World world,
        SearchedRegion asked,
        IReadOnlyList<XYZ[]>? reach,
        bool curves,
        out RegionRebase? rebase
    ) {
        RecordedRegion? match = null;
        RegionRebase? matchedRebase = null;
        Dictionary<(SourceScope Scope, ObservationKey Key), LocalGeometry>? snapshot = null;
        List<RecordedRegion>? rebasable = null;

        var reachBoxes = BuildReachFilterBoxes(asked.Reach, reach);
        var wholeModelAsk = asked.Reach == WholeModelReach;
        var key = (asked.HostDocumentKey, asked.Fence);

        lock (Sync) {
            if (Regions.TryGetValue(key, out var list)) {
                for (var i = list.Count - 1; i >= 0; i--) {
                    var candidate = list[i];
                    var gap = candidate.Region.CoverageGap(asked);
                    if (gap is null && TryGatherLocked(candidate, reachBoxes, wholeModelAsk, curves, out var gathered)) {
                        match = candidate;
                        snapshot = gathered;
                        break;
                    }
                    if (gap != RegionGap.IncompleteInterval) continue;
                    (rebasable ??= []).Add(candidate);
                }
            }
        }

        if (match is null && rebasable is not null) {
            foreach (var candidate in rebasable) {
                var observed = candidate.Entries.Select(e => new ObservedRegionElement(
                    e.Placement, e.Scope.Basis.Key, e.ElementId, e.Acquisition.SubjectUniqueId, e.Category, e.HostBox)).ToArray();
                var deltas = CollectDeltas(world, candidate);
                var result = candidate.Region.Rebase(observed, world.Observations, deltas);

                if (result.Region is { } validated && validated.CoverageGap(asked) is null) {
                    lock (Sync) {
                        if (TryGatherLocked(candidate, reachBoxes, wholeModelAsk, curves, out var gathered)) {
                            // Keep entries and their region at capture time. Every validation spans
                            // the original reading to now, including repeat hits after an earlier rebase.
                            match = candidate;
                            matchedRebase = result.Rebase;
                            snapshot = gathered;
                            break;
                        }
                    }
                    continue;
                }

                if (matchedRebase is null
                    || (matchedRebase.Kind == RegionRebaseKind.Gap && result.Rebase.Kind != RegionRebaseKind.Gap)) {
                    matchedRebase = result.Rebase;
                }
                lock (Sync) {
                    if (Regions.TryGetValue(key, out var list)) list.Remove(candidate);
                }
            }
        }

        if (match is null || snapshot is null) {
            rebase = matchedRebase;
            return false;
        }

        AdoptRegionIntoWorld(world, match, snapshot, reachBoxes, wholeModelAsk, curves);
        world.BuiltUtc = match.AcquiredAt;
        world.SearchedRegion = asked.Rules.CoversBox(asked.Reach) ? asked : null;
        rebase = matchedRebase;
        return true;
    }

    private static bool TryGatherLocked(
        RecordedRegion candidate,
        Aabb[] reachBoxes,
        bool wholeModelAsk,
        bool curves,
        out Dictionary<(SourceScope Scope, ObservationKey Key), LocalGeometry> gathered
    ) {
        gathered = new Dictionary<(SourceScope Scope, ObservationKey Key), LocalGeometry>();
        foreach (var entry in candidate.Entries) {
            if (!EntryOverlaps(entry.HostBox, reachBoxes, wholeModelAsk)) continue;
            if (entry.Key is not { } obsKey) continue;
            var lookupKey = curves ? obsKey : obsKey with { Representation = RepresentationKind.NativeMesh };
            if (!Geometries.TryGetValue((entry.Scope, lookupKey), out var cached)
                && !Geometries.TryGetValue((entry.Scope, obsKey), out cached)) {
                return false;
            }
            TouchLocked(cached);
            gathered[(entry.Scope, obsKey)] = cached.Geometry;
        }
        return true;
    }

    private static void AdoptRegionIntoWorld(
        World world,
        RecordedRegion match,
        Dictionary<(SourceScope Scope, ObservationKey Key), LocalGeometry> snapshot,
        Aabb[] reachBoxes,
        bool wholeModelAsk,
        bool curves
    ) {
        var byPlacement = world.Partitions.ToDictionary(p => p.Placement);
        var sinks = world.Partitions.ToDictionary(p => p.Placement, _ => (Tris: new List<Tri>(), Rows: new List<PrimRow>(), Outcomes: new List<Acquisition>(), Captured: new List<CapturedElement>()));

        foreach (var entry in match.Entries) {
            if (!EntryOverlaps(entry.HostBox, reachBoxes, wholeModelAsk)) continue;
            if (!byPlacement.TryGetValue(entry.Placement, out var partition)) continue;
            var bucket = sinks[entry.Placement];
            if (entry.Key is not { } obsKey) {
                bucket.Outcomes.Add(entry.Acquisition);
                bucket.Captured.Add(new CapturedElement(entry.ElementId, entry.Acquisition.SubjectUniqueId, entry.Category, null, null, entry.Acquisition));
                continue;
            }
            var local = snapshot[(entry.Scope, obsKey)];
            var placed = Place(local, partition.Source, partition.Transform, includeCurves: curves);
            var added = 0;
            var start = 0;
            foreach (var row in placed.Rows) {
                if (curves || row.Kind != PrimKind.Curve2D) {
                    var prim = bucket.Rows.Count;
                    for (var i = start; i < start + row.Triangles; i++) {
                        var tri = placed.Triangles[i];
                        tri.Prim = prim;
                        bucket.Tris.Add(tri);
                    }
                    bucket.Rows.Add(row);
                    added++;
                }
                start += row.Triangles;
            }
            if (added > 0 || entry.Acquisition.Outcome != AcquisitionOutcome.Acquired) {
                var outcome = added > 0
                    ? entry.Acquisition
                    : entry.Acquisition with { Outcome = AcquisitionOutcome.Empty, Reason = AcquisitionReason.None };
                bucket.Outcomes.Add(outcome);
                bucket.Captured.Add(new CapturedElement(entry.ElementId, outcome.SubjectUniqueId, entry.Category, obsKey, local, outcome));
            }
        }

        foreach (var partition in world.Partitions) {
            var bucket = sinks[partition.Placement];
            partition.AdoptReused(bucket.Tris.ToArray(), bucket.Rows.ToArray(), bucket.Outcomes, bucket.Captured);
        }
    }

    private static SourceChangeDelta[] CollectDeltas(World world, RecordedRegion candidate) {
        var partitionsByPlacement = world.Partitions.ToDictionary(p => p.Placement);
        var currentByPlacement = world.Observations.ToDictionary(s => s.Placement);
        var deltas = new List<SourceChangeDelta>(candidate.Region.Sources.Count);

        foreach (var prior in candidate.Region.Sources) {
            if (prior.Availability != SceneSourceState.Loaded) continue;
            if (!partitionsByPlacement.TryGetValue(prior.Placement, out var partition)
                || !currentByPlacement.TryGetValue(prior.Placement, out var current)
                || prior.Revision.Basis is not { } priorBasis
                || current.Revision.Basis is not { } currentBasis) {
                deltas.Add(new SourceChangeDelta(prior.Placement, null, Complete: false, [], [], [],
                    "Missing loaded source document or SDK basis."));
                continue;
            }

            if (priorBasis == currentBasis) {
                deltas.Add(new SourceChangeDelta(prior.Placement, new DocumentChangeSpan(priorBasis, currentBasis),
                    Complete: true, [], [], []));
                continue;
            }

            var interval = PeDocumentIdentity.ChangesSince(partition.Doc, priorBasis.ToSdk());
            var afterSdk = PeDocumentIdentity.Observe(partition.Doc);
            var span = new DocumentChangeSpan(priorBasis, afterSdk.ToWire());
            var opacity = DocumentIntervalPolicy.CheckInterval(interval, priorBasis.ToSdk(), afterSdk);
            if (opacity.IsOpaque) {
                deltas.Add(new SourceChangeDelta(prior.Placement, span, Complete: false, [], [], [], opacity.Reason));
                continue;
            }

            var addedIds = new HashSet<long>();
            var modifiedIds = new HashSet<long>();
            var deletedIds = new HashSet<long>();
            foreach (var change in interval.Changes) {
                foreach (var id in change.Added) addedIds.Add(id);
                foreach (var id in change.Modified) modifiedIds.Add(id);
                foreach (var id in change.Deleted) deletedIds.Add(id);
            }

            var added = ReadChangedBoxes(partition, addedIds, deletedIds);
            var modified = ReadChangedBoxes(partition, modifiedIds, deletedIds);
            deltas.Add(new SourceChangeDelta(prior.Placement, span, Complete: true, added, modified, deletedIds.ToArray()));
        }

        return deltas.ToArray();
    }

    private static ChangedElementBox[] ReadChangedBoxes(Partition partition, HashSet<long> ids, HashSet<long> deletedIds) {
        if (ids.Count == 0) return [];
        var result = new List<ChangedElementBox>(ids.Count);
        foreach (var id in ids) {
            var element = partition.Doc.GetElement(id.ToElementId());
            if (element is null) {
                if (deletedIds.Contains(id)) continue;
                result.Add(new ChangedElementBox(id, null, null, null, Readable: false));
                continue;
            }
            var subject = element switch {
                Level => ChangeSubject.Level,
                ElementType => ChangeSubject.ElementType,
                ImportInstance => ChangeSubject.Import,
                _ => ChangeSubject.Obstacle
            };
            if (subject is ChangeSubject.Level or ChangeSubject.ElementType) {
                result.Add(new ChangedElementBox(id, element.UniqueId, null, null, true, subject));
                continue;
            }
            if (!Partition.IsObstacleCandidate(element)) continue;
            result.Add(new ChangedElementBox(id, element.UniqueId, element.Category?.Name,
                partition.SceneBounds(element), true, subject));
        }
        return result.ToArray();
    }

    /// <summary>The one placement law for every Revit path (cold capture, warm session hit, scene): source-local rows and
    ///     triangles go through <see cref="Frame3.PlaceRows" />, exactly as offline replay places them, so reflected winding,
    ///     row boxes and float32 vertex precision have one owner. Curve2D rows are dropped unless <paramref name="includeCurves" />.</summary>
    internal static (PrimRow[] Rows, Tri[] Triangles) Place(LocalGeometry local, int sourceIndex, Transform transform, bool includeCurves) {
        if (local.Rows.Length == 0) return ([], []);
        var triangles = new Triangle3[local.Triangles.Length];
        for (var i = 0; i < triangles.Length; i++) triangles[i] = local.Triangles[i].AsTriangle();
        var placed = FrameOf(transform).PlaceRows(local.Rows, triangles, sourceIndex, PlacementPrecision.PackedFloat32, includeCurves);
        var tris = new Tri[placed.Triangles.Length];
        for (var i = 0; i < tris.Length; i++) {
            var t = placed.Triangles[i];
            tris[i] = new Tri { A = Triangle3.Pack(t.A), B = Triangle3.Pack(t.B), C = Triangle3.Pack(t.C), Prim = t.Prim };
        }
        return (placed.Rows, tris);
    }

    /// <summary>A Revit transform as the portable rigid frame <see cref="Pe.Space" /> places with.</summary>
    internal static Frame3 FrameOf(Transform t) => t.IsIdentity ? Frame3.Identity
        : new Frame3(t.Origin.AsVector(), t.BasisX.AsVector(), t.BasisY.AsVector(), t.BasisZ.AsVector());

    internal static CapturedGeometry PlaceForScene(LocalGeometry local, int sourceIndex, Placement placement, Transform transform, string uniqueId) {
        var (rows, tris) = Place(local, sourceIndex, transform, includeCurves: false);
        var outcome = local.Outcome == AcquisitionOutcome.Acquired && rows.Length == 0
            ? AcquisitionOutcome.Empty
            : local.Outcome;
        return new CapturedGeometry(rows, tris, new Acquisition(placement, uniqueId, outcome, local.Reason)) { Local = local };
    }

    internal static SourceScope ScopeOf(Document doc, long? revisionOverride = null) {
        var wire = PeDocumentIdentity.Observe(doc).ToWire();
        return new SourceScope(wire with { Revision = revisionOverride ?? wire.Revision }, OpenWorksets(doc));
    }

    internal static ObservationKey KeyOf(string sourceDocumentKey, Element element, bool includeCurves) {
        var version = element.VersionGuid;
        var versionText = version == Guid.Empty ? "" : version.ToString("D");
        return new ObservationKey(
            sourceDocumentKey,
            element.UniqueId,
            versionText,
            includeCurves ? RepresentationKind.NativeCurves : RepresentationKind.NativeMesh);
    }

    internal static CroppedPictureKey CroppedKeyOf(
        SourceScope scope,
        Placement placement,
        Transform transform,
        Aabb crop,
        Element element
    ) {
        var version = element.VersionGuid;
        var versionText = version == Guid.Empty ? "" : version.ToString("D");
        return new CroppedPictureKey(scope, placement, FrameOf(transform), crop, element.UniqueId, versionText);
    }

    // A closed workset can change join geometry without changing the element version.
    internal static string OpenWorksets(Document doc) => !doc.IsWorkshared ? "" : string.Join(",",
        new FilteredWorksetCollector(doc).OfKind(WorksetKind.UserWorkset).Where(w => w.IsOpen)
            .Select(w => w.Id.IntegerValue).OrderBy(id => id));

    private static Vector3 Point(Transform transform, Vector3 v) {
        var p = transform.OfPoint(new XYZ(v.X, v.Y, v.Z));
        return new Vector3((float)p.X, (float)p.Y, (float)p.Z);
    }

    private static Aabb[] BuildReachFilterBoxes(Aabb scope, IReadOnlyList<XYZ[]>? reach) {
        if (reach is null || reach.Count == 0) return [InflateForFilter(scope)];
        var boxes = new Aabb[reach.Count];
        for (var i = 0; i < reach.Count; i++) {
            var b = Aabb.Empty;
            foreach (var p in reach[i]) b = b.Include(new Vector3((float)p.X, (float)p.Y, (float)p.Z));
            boxes[i] = InflateForFilter(b);
        }
        return boxes;
    }

    // Match Partition.Intersecting's float-ulp tolerance so boundary-touching elements are never dropped on reuse.
    private static Aabb InflateForFilter(Aabb box) {
        if (box.MinX <= -1e7 && box.MaxX >= 1e7) return box;
        var magnitude = new[] { box.MinX, box.MinY, box.MinZ, box.MaxX, box.MaxY, box.MaxZ }.Max(Math.Abs);
        var pad = Math.Max(1, magnitude) * Math.Pow(2, -23);
        return box.Expand(pad);
    }

    private static bool EntryOverlaps(Aabb? hostBox, Aabb[] reachBoxes, bool wholeModelAsk) {
        if (hostBox is not { } box) return wholeModelAsk;
        foreach (var target in reachBoxes)
            if (box.Overlaps(target)) return true;
        return false;
    }

    private static LocalGeometry? StripCurves(LocalGeometry geometry) {
        if (!geometry.Rows.Any(r => r.Kind == PrimKind.Curve2D)) return geometry;
        var rows = new List<PrimRow>();
        var tris = new List<Tri>();
        var start = 0;
        foreach (var row in geometry.Rows) {
            if (row.Kind != PrimKind.Curve2D) {
                var prim = rows.Count;
                for (var i = start; i < start + row.Triangles; i++) {
                    var t = geometry.Triangles[i];
                    t.Prim = prim;
                    tris.Add(t);
                }
                rows.Add(row);
            }
            start += row.Triangles;
        }
        var outcome = rows.Count > 0 ? geometry.Outcome : geometry.Outcome == AcquisitionOutcome.Acquired ? AcquisitionOutcome.Empty : geometry.Outcome;
        return new LocalGeometry(rows.ToArray(), tris.ToArray(), outcome, geometry.Reason);
    }

    private static void StoreLocked(SourceScope scope, ObservationKey key, LocalGeometry geometry) {
        if (Geometries.TryGetValue((scope, key), out var existing)) RemoveLocked(existing);
        var entry = new GeometryEntry(scope, key, geometry);
        Geometries[(scope, key)] = entry;
        Recency.AddLast(entry.Node);
        _retainedTriangles += geometry.Triangles.Length;
    }

    private static void TouchLocked(GeometryEntry entry) {
        Recency.Remove(entry.Node);
        Recency.AddLast(entry.Node);
    }

    private static void RemoveLocked(GeometryEntry entry) {
        Geometries.Remove((entry.Scope, entry.Key));
        Recency.Remove(entry.Node);
        _retainedTriangles -= entry.Geometry.Triangles.Length;
    }

    private static void AdvanceRevisionLocked(SourceScope scope) {
        var source = (scope.Basis.Key, scope.Basis.Fence);
        if (!LatestRevision.TryGetValue(source, out var latest) || scope.Basis.Revision > latest) {
            LatestRevision[source] = scope.Basis.Revision;
            PruneOlderRevisionsForSourceLocked(scope);
        }
    }

    private static void StoreCroppedLocked(CroppedPictureKey key, CapturedGeometry geometry) {
        if (CroppedPictures.TryGetValue(key, out var existing)) RemoveCroppedLocked(existing);
        var entry = new CroppedPictureEntry(key, geometry);
        CroppedPictures[key] = entry;
        CroppedRecency.AddLast(entry.Node);
        _retainedCroppedTriangles += geometry.Triangles.Length;
    }

    private static void TouchCroppedLocked(CroppedPictureEntry entry) {
        CroppedRecency.Remove(entry.Node);
        CroppedRecency.AddLast(entry.Node);
    }

    private static void RemoveCroppedLocked(CroppedPictureEntry entry) {
        CroppedPictures.Remove(entry.Key);
        CroppedRecency.Remove(entry.Node);
        _retainedCroppedTriangles -= entry.Geometry.Triangles.Length;
    }

    private static void PruneOlderRevisionsForSourceLocked(SourceScope current) {
        var referencedScopes = new HashSet<SourceScope>();
        foreach (var list in Regions.Values)
            foreach (var recorded in list)
                foreach (var entry in recorded.Entries)
                    if (entry.Key is not null) referencedScopes.Add(entry.Scope);
        List<(SourceScope Scope, ObservationKey Key)>? stale = null;
        foreach (var key in Geometries.Keys) {
            if (key.Scope.Basis.Key == current.Basis.Key
                && key.Scope.Basis.Fence == current.Basis.Fence
                && key.Scope.Basis.Revision < current.Basis.Revision
                && !referencedScopes.Contains(key.Scope)) {
                (stale ??= []).Add(key);
            }
        }
        if (stale is not null)
            foreach (var key in stale) RemoveLocked(Geometries[key]);

        List<CroppedPictureKey>? staleCropped = null;
        foreach (var key in CroppedPictures.Keys) {
            if (key.Scope.Basis.Key == current.Basis.Key
                && key.Scope.Basis.Fence == current.Basis.Fence
                && key.Scope.Basis.Revision < current.Basis.Revision) {
                (staleCropped ??= []).Add(key);
            }
        }
        if (staleCropped is not null)
            foreach (var key in staleCropped) RemoveCroppedLocked(CroppedPictures[key]);
    }

    private static void RemoveDocumentLocked(string documentKey) {
        foreach (var entry in Geometries.Values.Where(e => e.Scope.Basis.Key == documentKey).ToList()) RemoveLocked(entry);
        foreach (var entry in CroppedPictures.Values.Where(e => e.Key.Scope.Basis.Key == documentKey || e.Key.Placement.HostDocumentKey == documentKey).ToList())
            RemoveCroppedLocked(entry);
        foreach (var source in LatestRevision.Keys.Where(k => k.Key == documentKey).ToList()) LatestRevision.Remove(source);
        var regionKeys = Regions.Keys.Where(k => k.HostDocumentKey == documentKey).ToList();
        foreach (var key in regionKeys) Regions.Remove(key);
        // Also drop host regions that depended on this closed link document as one of their sources.
        foreach (var list in Regions.Values)
            list.RemoveAll(r => r.Region.Sources.Any(s => s.DocumentKey == documentKey));
    }

    private static void EnforceTriangleCapLocked() {
        while (_retainedTriangles > MaxRetainedTriangles && Recency.First is { } oldest) RemoveLocked(oldest.Value);
    }

    private static void EnforceCroppedTriangleCapLocked() {
        while (_retainedCroppedTriangles > MaxRetainedCroppedTriangles && CroppedRecency.First is { } oldest)
            RemoveCroppedLocked(oldest.Value);
    }
}
