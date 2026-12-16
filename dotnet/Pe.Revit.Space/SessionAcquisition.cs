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
    private const long MaxRetainedTriangles = 4_000_000;

    internal readonly record struct SourceScope(
        string DocumentKey,
        DocumentOpenFence Fence,
        long Revision,
        string Worksets
    );

    internal sealed record LocalGeometry(
        PrimRow[] Rows,
        Tri[] Triangles,
        AcquisitionOutcome Outcome,
        AcquisitionReason Reason,
        Aabb? LocalBounds
    );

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
        IReadOnlyList<SourceObservation> Sources,
        IReadOnlyList<RegionEntry> Entries,
        bool WholeModel
    );

    private sealed class GeometryEntry(SourceScope scope, ObservationKey key, LocalGeometry geometry, long sequence) {
        public readonly SourceScope Scope = scope;
        public readonly ObservationKey Key = key;
        public readonly LocalGeometry Geometry = geometry;
        public long Sequence = sequence;
    }

    private static readonly object Sync = new();
    private static readonly Dictionary<(SourceScope Scope, ObservationKey Key), GeometryEntry> Geometries = new();
    private static readonly Dictionary<(string HostDocumentKey, DocumentOpenFence Fence), List<RecordedRegion>> Regions = new();
    private static long _retainedTriangles;
    private static long _sequence;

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
                entry.Sequence = ++_sequence;
                geometry = entry.Geometry;
                return true;
            }
            geometry = null!;
            return false;
        }
    }

    internal static void Record(SourceScope scope, ObservationKey key, LocalGeometry geometry) {
        if (geometry.Outcome == AcquisitionOutcome.Failed) return;
        lock (Sync) {
            PruneOlderRevisionsForSourceLocked(scope);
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
        }
    }

    internal static void RecordRegion(
        SearchedRegion region,
        IReadOnlyList<SourceObservation> sources,
        IReadOnlyList<RegionEntry> entries,
        bool wholeModel
    ) {
        lock (Sync) {
            var key = (region.HostDocumentKey, region.Fence);
            if (!Regions.TryGetValue(key, out var list)) Regions[key] = list = [];
            // Replace any previously recorded regions that this newer search strictly subsumes.
            var candidate = new RecordedRegion(region, sources, entries, wholeModel);
            list.RemoveAll(existing =>
                existing.Region.Revision <= region.Revision
                && region.StaticGap(existing.Region) is null);
            list.Add(candidate);
            if (list.Count > MaxRegionsPerOpening) list.RemoveAt(0);
        }
    }

    internal static bool TryReuseRegion(
        World world,
        SearchedRegion asked,
        IReadOnlyList<XYZ[]>? reach,
        bool curves,
        out SearchedRegion? covered,
        out RegionRebase? rebase
    ) {
        RecordedRegion? match = null;
        SearchedRegion? matchedRegion = null;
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
                    if (candidate.Region.StaticGap(asked) is not null) continue;
                    if (candidate.Region.Revision == asked.Revision
                        && SearchedRegionExtensions.SameSources(candidate.Sources, world.Observations)) {
                        if (TryGatherLocked(candidate, reachBoxes, wholeModelAsk, curves, out var gathered)) {
                            match = candidate;
                            matchedRegion = candidate.Region;
                            snapshot = gathered;
                            break;
                        }
                        continue;
                    }
                    (rebasable ??= []).Add(candidate);
                }
            }
        }

        if (match is null && rebasable is not null) {
            foreach (var candidate in rebasable) {
                var observed = candidate.Entries.Select(e => new ObservedRegionElement(
                    e.Placement, e.Scope.DocumentKey, e.ElementId, e.Acquisition.SubjectUniqueId, e.Category, e.HostBox)).ToArray();
                var deltas = CollectDeltas(world, candidate);
                var result = candidate.Region.Rebase(candidate.Sources, observed, world.Observations, deltas);

                if (result.Rebase.Kind == RegionRebaseKind.OutsideReach && result.Region is { } rebasedRegion) {
                    lock (Sync) {
                        if (TryGatherLocked(candidate, reachBoxes, wholeModelAsk, curves, out var gathered)) {
                            if (Regions.TryGetValue(key, out var list)) {
                                var index = list.IndexOf(candidate);
                                if (index >= 0) list[index] = candidate with { Region = rebasedRegion, Sources = world.Observations };
                            }
                            match = candidate;
                            matchedRegion = rebasedRegion;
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

        if (match is null || matchedRegion is null || snapshot is null) {
            covered = null;
            rebase = matchedRebase;
            return false;
        }

        AdoptRegionIntoWorld(world, match, snapshot, reachBoxes, wholeModelAsk, curves);
        covered = matchedRegion;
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
            cached.Sequence = ++_sequence;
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
        var sinks = world.Partitions.ToDictionary(p => p.Placement, _ => (Tris: new List<Tri>(), Rows: new List<PrimRow>(), Outcomes: new List<Acquisition>()));

        foreach (var entry in match.Entries) {
            if (!EntryOverlaps(entry.HostBox, reachBoxes, wholeModelAsk)) continue;
            if (!byPlacement.TryGetValue(entry.Placement, out var partition)) continue;
            var bucket = sinks[entry.Placement];
            if (entry.Key is not { } obsKey) {
                bucket.Outcomes.Add(entry.Acquisition);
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
            }
        }

        foreach (var partition in world.Partitions) {
            var bucket = sinks[partition.Placement];
            partition.AdoptReused(bucket.Tris.ToArray(), bucket.Rows.ToArray(), bucket.Outcomes);
        }
    }

    private static SourceChangeDelta[] CollectDeltas(World world, RecordedRegion candidate) {
        var partitionsByPlacement = world.Partitions.ToDictionary(p => p.Placement);
        var currentByPlacement = world.Observations.ToDictionary(s => s.Placement);
        var deltas = new List<SourceChangeDelta>(candidate.Sources.Count);

        foreach (var prior in candidate.Sources) {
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
            var afterBasis = PeDocumentIdentity.Observe(partition.Doc).ToWire();
            var span = new DocumentChangeSpan(priorBasis, afterBasis);

            if (!interval.Complete) {
                deltas.Add(new SourceChangeDelta(prior.Placement, span, Complete: false, [], [], [],
                    "SDK change interval is incomplete or exceeded history bounds."));
                continue;
            }

            if (interval.Changes.Any(c => c.Kind is DocumentChangeKind.Synchronized or DocumentChangeKind.Closed)) {
                deltas.Add(new SourceChangeDelta(prior.Placement, span, Complete: false, [], [], [],
                    "Source document synchronized or closed during the interval."));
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
            if (!Partition.IsObstacleCandidate(element)) continue;
            result.Add(new ChangedElementBox(id, element.UniqueId, element.Category?.Name,
                partition.SceneBounds(element), Readable: true));
        }
        return result.ToArray();
    }

    internal static LocalGeometry ToLocal(LinkedGeometryStore.Geometry geometry, Aabb? localBounds = null) {
        var bounds = localBounds;
        if (bounds is null && geometry.Rows.Length > 0) {
            var b = Aabb.Empty;
            foreach (var row in geometry.Rows) b = Union(b, row.Box);
            bounds = b;
        }
        return new LocalGeometry(
            geometry.Rows.Select(r => r with { Source = 0 }).ToArray(),
            geometry.Triangles.ToArray(),
            geometry.Acquisition.Outcome,
            geometry.Acquisition.Reason,
            bounds);
    }

    internal static (PrimRow[] Rows, Tri[] Triangles) Place(LocalGeometry local, int sourceIndex, Transform transform, bool includeCurves) {
        if (local.Rows.Length == 0) return ([], []);
        var identity = transform.IsIdentity;
        var rows = new List<PrimRow>(local.Rows.Length);
        var tris = new List<Tri>(local.Triangles.Length);
        var start = 0;
        foreach (var row in local.Rows) {
            if (includeCurves || row.Kind != PrimKind.Curve2D) {
                var prim = rows.Count;
                var box = identity ? row.Box : Aabb.Empty;
                for (var i = start; i < start + row.Triangles; i++) {
                    var src = local.Triangles[i];
                    var placed = identity
                        ? new Tri { A = src.A, B = src.B, C = src.C, Prim = prim }
                        : new Tri { A = Point(transform, src.A), B = Point(transform, src.B), C = Point(transform, src.C), Prim = prim };
                    tris.Add(placed);
                    if (!identity) box = box.Include(placed.A).Include(placed.B).Include(placed.C);
                }
                rows.Add(row with { Source = sourceIndex, Box = box });
            }
            start += row.Triangles;
        }
        return (rows.ToArray(), tris.ToArray());
    }

    internal static LinkedGeometryStore.Geometry PlaceForScene(LocalGeometry local, int sourceIndex, Placement placement, Transform transform, string uniqueId) {
        var (rows, tris) = Place(local, sourceIndex, transform, includeCurves: false);
        var outcome = local.Outcome == AcquisitionOutcome.Acquired && rows.Length == 0
            ? AcquisitionOutcome.Empty
            : local.Outcome;
        return new LinkedGeometryStore.Geometry(rows, tris, new Acquisition(placement, uniqueId, outcome, local.Reason));
    }

    /// <summary>True when <paramref name="reach" /> covers the entire axis-aligned <paramref name="scope" /> box,
    /// so recording <paramref name="scope" /> as a <see cref="SearchedRegion" /> never claims unsearched corners.</summary>
    internal static bool ReachCoversScope(IReadOnlyList<XYZ[]>? reach, Aabb scope) {
        if (reach is null) return true;
        if (reach.Count != 1 || reach[0].Length != 8) return false;
        var corners = reach[0];
        // A single box covers scope iff its 8 corners are axis-aligned and match/contain scope.
        var xs = corners.Select(p => p.X).Distinct().ToArray();
        var ys = corners.Select(p => p.Y).Distinct().ToArray();
        var zs = corners.Select(p => p.Z).Distinct().ToArray();
        if (xs.Length > 2 || ys.Length > 2 || zs.Length > 2) return false;
        var box = new Aabb(xs.Min(), ys.Min(), zs.Min(), xs.Max(), ys.Max(), zs.Max());
        return box.Contains(scope);
    }

    internal static SourceScope ScopeOf(Document doc, long? revisionOverride = null) {
        var wire = PeDocumentIdentity.Observe(doc).ToWire();
        return new SourceScope(wire.Key, wire.Fence, revisionOverride ?? wire.Revision, OpenWorksets(doc));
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

    private static string OpenWorksets(Document doc) => !doc.IsWorkshared ? "" : string.Join(",",
        new FilteredWorksetCollector(doc).OfKind(WorksetKind.UserWorkset).Where(w => w.IsOpen)
            .Select(w => w.Id.IntegerValue).OrderBy(id => id));

    private static Vector3 Point(Transform transform, Vector3 v) {
        var p = transform.OfPoint(new XYZ(v.X, v.Y, v.Z));
        return new Vector3((float)p.X, (float)p.Y, (float)p.Z);
    }

    private static Aabb Union(Aabb a, Aabb b) => new(
        Math.Min(a.MinX, b.MinX), Math.Min(a.MinY, b.MinY), Math.Min(a.MinZ, b.MinZ),
        Math.Max(a.MaxX, b.MaxX), Math.Max(a.MaxY, b.MaxY), Math.Max(a.MaxZ, b.MaxZ));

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
        var bounds = Aabb.Empty;
        foreach (var row in geometry.Rows) {
            if (row.Kind != PrimKind.Curve2D) {
                var prim = rows.Count;
                for (var i = start; i < start + row.Triangles; i++) {
                    var t = geometry.Triangles[i];
                    t.Prim = prim;
                    tris.Add(t);
                }
                rows.Add(row);
                bounds = Union(bounds, row.Box);
            }
            start += row.Triangles;
        }
        var outcome = rows.Count > 0 ? geometry.Outcome : geometry.Outcome == AcquisitionOutcome.Acquired ? AcquisitionOutcome.Empty : geometry.Outcome;
        return new LocalGeometry(rows.ToArray(), tris.ToArray(), outcome, geometry.Reason, rows.Count > 0 ? bounds : null);
    }

    private static void StoreLocked(SourceScope scope, ObservationKey key, LocalGeometry geometry) {
        var composite = (scope, key);
        if (Geometries.TryGetValue(composite, out var existing)) {
            _retainedTriangles -= existing.Geometry.Triangles.Length;
        }
        Geometries[composite] = new GeometryEntry(scope, key, geometry, ++_sequence);
        _retainedTriangles += geometry.Triangles.Length;
    }

    private static void PruneOlderRevisionsForSourceLocked(SourceScope current) {
        var referencedScopes = new HashSet<SourceScope>();
        foreach (var list in Regions.Values)
            foreach (var recorded in list)
                foreach (var entry in recorded.Entries)
                    if (entry.Key is not null) referencedScopes.Add(entry.Scope);
        List<(SourceScope Scope, ObservationKey Key)>? stale = null;
        foreach (var key in Geometries.Keys) {
            if (key.Scope.DocumentKey == current.DocumentKey
                && key.Scope.Fence == current.Fence
                && key.Scope.Revision < current.Revision
                && !referencedScopes.Contains(key.Scope)) {
                (stale ??= []).Add(key);
            }
        }
        if (stale is null) return;
        foreach (var key in stale) {
            _retainedTriangles -= Geometries[key].Geometry.Triangles.Length;
            Geometries.Remove(key);
        }
    }

    private static void RemoveDocumentLocked(string documentKey) {
        var geoKeys = Geometries.Keys.Where(k => k.Scope.DocumentKey == documentKey).ToList();
        foreach (var key in geoKeys) {
            _retainedTriangles -= Geometries[key].Geometry.Triangles.Length;
            Geometries.Remove(key);
        }
        var regionKeys = Regions.Keys.Where(k => k.HostDocumentKey == documentKey).ToList();
        foreach (var key in regionKeys) Regions.Remove(key);
        // Also drop host regions that depended on this closed link document as one of their sources.
        foreach (var list in Regions.Values)
            list.RemoveAll(r => r.Sources.Any(s => s.DocumentKey == documentKey));
    }

    private static void EnforceTriangleCapLocked() {
        if (_retainedTriangles <= MaxRetainedTriangles) return;
        foreach (var entry in Geometries.Values.OrderBy(e => e.Sequence).ToList()) {
            if (_retainedTriangles <= MaxRetainedTriangles) break;
            _retainedTriangles -= entry.Geometry.Triangles.Length;
            Geometries.Remove((entry.Scope, entry.Key));
        }
    }
}
