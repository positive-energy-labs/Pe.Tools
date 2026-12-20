using Pe.Revit.Loader.Documents;
using Pe.Shared.RevitData;

namespace Pe.Revit.Space;

/// <summary>
///     Single session-scoped acquisition owner for <c>Pe.Revit.Space</c>, consolidating the prior
///     <c>SessionAcquisition.Geometries</c>, <c>CroppedPictures</c>, and <c>SourceLocalChunkCache</c>
///     into ONE bounded <see cref="SourceGeometryCache{TEntry}" /> with ONE revision source and ONE regions table.
///     Stores only pure managed source-local geometry, lazily memoized <c>PESG</c> chunks on the same entry,
///     and completed <see cref="SearchedRegion" /> records — never Revit <c>Document</c>/<c>Element</c>/<c>World</c> references.
/// </summary>
internal static partial class SpaceAcquisitionStore {
    internal static readonly Aabb WholeModelReach = new(-1e7, -1e7, -1e7, 1e7, 1e7, 1e7);

    private const int MaxRegionsPerOpening = 64;
    // 8M x 40-byte triangles (~320 MB) holds one full warm scene plus headroom so same-order re-reads never self-evict.
    private const long MaxRetainedTriangles = 8_000_000;
    private const long MaxRetainedOverviews = 500_000;

    /// <summary>
    ///     The session keys one bounded scene call's processed prefix (focus, then context candidates in order) needs for
    ///     the identical next call to replay that whole prefix as warm hits. Collected as elements are captured and checked
    ///     only when a slice is about to promise <c>slice-budget</c> (<see cref="SceneSlicePolicy" />).
    /// </summary>
    internal sealed class ReplayPrefix {
        private readonly List<(SourceContentScope Scope, ObservationKey Key)> _keys = [];
        private readonly List<(SourceContentScope Scope, ObservationKey Key)> _overviewKeys = [];
        private bool _unsessioned;

        internal void Add(SourceContentScope scope, ObservationKey key) => this._keys.Add((scope, key));
        internal void AddOverview(SourceContentScope scope, ObservationKey key) => this._overviewKeys.Add((scope, key));
        /// <summary>An element read outside session memory: the next call re-reads it and spends slice budget again.</summary>
        internal void Unsessioned() => this._unsessioned = true;
        /// <summary>True only when every prefix element is live in session memory right now.</summary>
        internal bool Retained() => !this._unsessioned && ArePrefixKeysRetained(this._keys, this._overviewKeys);
    }

    internal sealed record CachedOverview(Vec3 LocalMin, Vec3 LocalMax, Frame3 BoundsFrame, SceneRun? LocalRun);

    internal sealed record LocalGeometry(
        PrimRow[] Rows,
        Tri[] Triangles,
        AcquisitionOutcome Outcome,
        AcquisitionReason Reason
    );

    internal sealed record CapturedGeometry(PrimRow[] Rows, Tri[] Triangles, Acquisition Acquisition) {
        public LocalGeometry? Local { get; init; }
    }

    internal sealed class CachedLocalCapture(LocalGeometry local, bool remembered = false) {
        internal LocalGeometry Local { get; } = local;
        internal bool Remembered { get; } = remembered;
        internal EncodedGeometryChunk? Encoded { get; set; }
    }

    internal sealed record RegionEntry(
        Placement Placement,
        ObservationKey? Key,
        SourceContentScope Scope,
        Acquisition Acquisition,
        long ElementId,
        string? Category,
        Aabb? HostBox
    );

    private readonly record struct Gathered(ObservationKey Key, LocalGeometry Local);

    internal sealed record RecordedRegion(
        SearchedRegion Region,
        IReadOnlyList<RegionEntry> Entries,
        DateTime AcquiredAt
    );

    private static readonly object Sync = new();
    // ONE bounded cache with ONE revision table for both LocalGeometry and lazily memoized PESG chunks.
    private static readonly SourceGeometryCache<CachedLocalCapture> Entries =
        new(MaxRetainedTriangles, entry => entry.Local.Triangles.Length);
    // Lightweight source-local overview bounds/run cache so cold Overview slices >64 resume warm via slice-budget.
    private static readonly SourceGeometryCache<CachedOverview> Overviews =
        new(MaxRetainedOverviews, static _ => 1);
    private static readonly Dictionary<(string HostDocumentKey, DocumentOpenFence Fence), List<RecordedRegion>> Regions = new();

    internal static void Closed(string documentKey) {
        lock (Sync) RemoveDocumentLocked(documentKey);
    }

    internal static void Renamed(string oldKey, string newKey) {
        lock (Sync) RemoveDocumentLocked(oldKey);
    }

    internal static bool Contains(SourceContentScope scope, ObservationKey key) { lock (Sync) return Entries.Contains(scope, key); }
    internal static bool TryGet(SourceContentScope scope, ObservationKey key, out LocalGeometry geometry) => TryGet(scope, key, out geometry, out _, false);
    internal static bool TryGet(SourceContentScope scope, ObservationKey key, out LocalGeometry geometry, out bool remembered, bool allowRemembered) {
        lock (Sync) {
            if (Entries.TryGet(scope, key, out var e) && (allowRemembered || !e.Remembered)) { (geometry, remembered) = (e.Local, e.Remembered); return true; }
            (geometry, remembered) = (null!, false); return false;
        }
    }
    internal static bool RecordRemembered(SourceContentScope scope, ObservationKey key, LocalGeometry geometry, EncodedGeometryChunk encoded) {
        if (geometry.Outcome != AcquisitionOutcome.Acquired || !scope.IsValid) return false;
        lock (Sync) {
            if (Entries.TryGet(scope, key, out var e) && !e.Remembered) return false;
            Entries.Store(scope, key, new CachedLocalCapture(geometry, true) { Encoded = encoded }, CollectPinnedScopesLocked);
            Entries.Evict(); return Entries.Contains(scope, key);
        }
    }

    internal static bool Record(
        SourceContentScope scope,
        ObservationKey key,
        LocalGeometry geometry,
        Action<ObservationKey>? onRecorded = null
    ) {
        if (geometry.Outcome == AcquisitionOutcome.Failed || !scope.IsValid) return false;
        bool stored;
        lock (Sync) {
            Entries.Store(scope, key, new CachedLocalCapture(geometry), CollectPinnedScopesLocked);
            if (key.Representation == RepresentationKind.NativeCurves) {
                var meshKey = key with { Representation = RepresentationKind.NativeMesh };
                if (!Entries.Contains(scope, meshKey)) {
                    var meshGeometry = StripCurves(geometry);
                    if (meshGeometry is not null)
                        Entries.Store(scope, meshKey, new CachedLocalCapture(meshGeometry), CollectPinnedScopesLocked);
                }
            }
            Entries.Evict();
            stored = Entries.Contains(scope, key);
        }
        if (stored) onRecorded?.Invoke(key);
        return stored;
    }

    private static bool ArePrefixKeysRetained(
        IReadOnlyList<(SourceContentScope Scope, ObservationKey Key)> keys,
        IReadOnlyList<(SourceContentScope Scope, ObservationKey Key)> overviewKeys
    ) {
        lock (Sync) return Entries.ContainsAll(keys) && Overviews.ContainsAll(overviewKeys);
    }

    internal static bool TryCaptureOverview(
        Partition partition,
        Element element,
        ReplayPrefix prefix,
        Func<SceneRun?> readLocalRun,
        out Aabb bounds,
        out SceneRun? run,
        out bool hit,
        out bool cachedInSession
    ) {
        hit = false;
        cachedInSession = false;
        var toHost = FrameOf(partition.Transform);
        if (partition.CanUseSession) {
            var scope = partition.SessionScope;
            var key = KeyOf(partition.DocumentKey, element, includeCurves: false);
            CachedOverview? cached;
            lock (Sync) { Overviews.TryGet(scope, key, out cached); }
            if (cached is not null) {
                hit = true;
                cachedInSession = true;
                prefix.AddOverview(scope, key);
                (bounds, run) = PlaceOverview(cached, toHost);
                return true;
            }
            if (!TryReadLocalOverview(element, readLocalRun, out var local)) {
                bounds = default;
                run = null;
                return false;
            }
            lock (Sync) { cachedInSession = Overviews.Put(scope, key, local, CollectPinnedScopesLocked); }
            prefix.AddOverview(scope, key);
            (bounds, run) = PlaceOverview(local, toHost);
            return true;
        }
        prefix.Unsessioned();
        if (partition.SceneBounds(element) is not { } directBox) {
            bounds = default;
            run = null;
            return false;
        }
        bounds = directBox;
        run = Scene.ReadRun(element, partition.Transform);
        return true;
    }

    private static bool TryReadLocalOverview(Element element, Func<SceneRun?> readLocalRun, out CachedOverview overview) {
        try {
            using var bb = element.get_BoundingBox(null);
            if (bb is null) { overview = null!; return false; }
            var min = bb.Min.AsVector();
            var max = bb.Max.AsVector();
            if (!min.IsFinite || !max.IsFinite) { overview = null!; return false; }
            var frame = FrameOf(bb.Transform);
            var localBox = TransformLocalBox(min, max, frame);
            if (!BoxCoverage.IsValid(localBox)) { overview = null!; return false; }
            overview = new CachedOverview(min, max, frame, readLocalRun());
            return true;
        } catch {
            overview = null!;
            return false;
        }
    }

    private static (Aabb Bounds, SceneRun? Run) PlaceOverview(CachedOverview local, Frame3 toHost) {
        var combined = toHost.IsIdentity ? local.BoundsFrame : toHost.Compose(local.BoundsFrame);
        var bounds = TransformLocalBox(local.LocalMin, local.LocalMax, combined);
        var run = local.LocalRun is { } r
            ? (toHost.IsIdentity
                ? r
                : r with {
                    Start = toHost.Point(Vec3.Of(r.Start)).ToArray(),
                    End = toHost.Point(Vec3.Of(r.End)).ToArray(),
                    CrossSectionXAxis = toHost.Vector(Vec3.Of(r.CrossSectionXAxis)).Normalized().ToArray()
                })
            : null;
        return (bounds, run);
    }

    private static Aabb TransformLocalBox(Vec3 min, Vec3 max, Frame3 frame) {
        var box = Aabb.Empty;
        foreach (var x in new[] { min.X, max.X })
        foreach (var y in new[] { min.Y, max.Y })
        foreach (var z in new[] { min.Z, max.Z }) {
            var p = frame.Point(new Vec3(x, y, z));
            box = box.Include(new Vector3((float)p.X, (float)p.Y, (float)p.Z));
        }
        return box;
    }

    /// <summary>Returns the memoized <c>PESG</c> chunk on the single cached capture entry, or encodes and memoizes it once.</summary>
    internal static EncodedGeometryChunk GetOrEncodeChunk(
        SourceContentScope scope,
        ObservationKey key,
        string category,
        LocalGeometry local,
        bool canUseSession
    ) {
        if (canUseSession && scope.IsValid) {
            lock (Sync) {
                if (Entries.TryGet(scope, key, out var existing) && existing.Encoded is { } cached)
                    return cached;
            }
        }
        var encoded = SpaceGeometryChunkCodec.Encode(
            key,
            category,
            local.Rows,
            local.Triangles.Select(t => t.AsTriangle()).ToArray(),
            GeometryCoordinatePrecision.Float32);
        if (canUseSession && scope.IsValid) {
            lock (Sync) {
                if (Entries.TryGet(scope, key, out var existing)) {
                    existing.Encoded ??= encoded;
                    return existing.Encoded;
                }
                var entry = new CachedLocalCapture(local) { Encoded = encoded };
                Entries.Put(scope, key, entry, CollectPinnedScopesLocked);
            }
        }
        return encoded;
    }

    internal static void RecordRegion(
        SearchedRegion region,
        IReadOnlyList<RegionEntry> entries,
        DateTime acquiredAt
    ) {
        lock (Sync) {
            var key = (region.HostDocumentKey, region.Fence);
            if (!Regions.TryGetValue(key, out var list)) Regions[key] = list = [];
            var candidate = new RecordedRegion(region, entries, acquiredAt);
            var regionBasis = region.ToBasis();
            var regionBoxes = region.ToSearchedBoxes();
            list.RemoveAll(existing => SpaceCoverage.Cover(regionBasis, regionBoxes, existing.Region.ToCoverageAsk()).IsCovered);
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
        List<RecordedRegion>? matchedRegions = null;
        RegionRebase? matchedRebase = null;
        Dictionary<(SourceContentScope Scope, ObservationKey Key), Gathered>? snapshot = null;
        List<RecordedRegion>? exactCompatible = null;
        List<RecordedRegion>? rebasable = null;

        var reachBoxes = BuildReachFilterBoxes(asked.Reach, reach);
        var wholeModelAsk = asked.Reach == WholeModelReach;
        var key = (asked.HostDocumentKey, asked.Fence);
        var askedBasis = asked.ToBasis();
        var askedAsk = asked.ToCoverageAsk();

        lock (Sync) {
            if (Regions.TryGetValue(key, out var list)) {
                for (var i = list.Count - 1; i >= 0; i--) {
                    var candidate = list[i];
                    var candBasis = candidate.Region.ToBasis();
                    var candBoxes = candidate.Region.ToSearchedBoxes();
                    var single = SpaceCoverage.Cover(candBasis, candBoxes, askedAsk);
                    if (single.IsCovered && TryGatherLocked([candidate], reachBoxes, wholeModelAsk, curves, out var gathered)) {
                        matchedRegions = [candidate];
                        snapshot = gathered;
                        break;
                    }
                    if (!candidate.Region.Reach.Overlaps(asked.Reach)) continue;
                    var compat = SpaceCoverage.Cover(candBasis, candBoxes, askedAsk with { Box = candidate.Region.Reach });
                    if (compat.IsCovered) (exactCompatible ??= []).Add(candidate);
                    else if (compat.Gap?.RegionGap == RegionGap.IncompleteInterval) (rebasable ??= []).Add(candidate);
                }

                if (matchedRegions is null && exactCompatible is { Count: > 1 }
                    && SpaceCoverage.Cover(askedBasis, exactCompatible.SelectMany(c => c.Region.ToSearchedBoxes()).ToArray(), askedAsk).IsCovered
                    && TryGatherLocked(exactCompatible, reachBoxes, wholeModelAsk, curves, out var unionGathered)) {
                    matchedRegions = exactCompatible;
                    snapshot = unionGathered;
                }
            }
        }

        if (matchedRegions is null && rebasable is not null) {
            var unionPool = new List<RecordedRegion>(exactCompatible ?? []);
            var unionSearchedBoxes = unionPool.SelectMany(c => c.Region.ToSearchedBoxes()).ToList();
            RegionRebase? unionPendingRebase = null;
            foreach (var candidate in rebasable) {
                var observed = candidate.Entries.Select(e => new ObservedRegionElement(
                    e.Placement, e.Scope.Basis.Key, e.ElementId, e.Acquisition.SubjectUniqueId, e.Category, e.HostBox)).ToArray();
                var deltas = RegionDeltas.Collect(world, candidate.Region);
                var result = candidate.Region.Rebase(observed, world.Observations, deltas);

                if (result.Region is { } validated) {
                    var valBasis = validated.ToBasis();
                    var valBoxes = validated.ToSearchedBoxes();
                    if (SpaceCoverage.Cover(valBasis, valBoxes, askedAsk).IsCovered) {
                        lock (Sync) {
                            if (TryGatherLocked([candidate], reachBoxes, wholeModelAsk, curves, out var gathered)) {
                                matchedRegions = [candidate];
                                matchedRebase = result.Rebase;
                                snapshot = gathered;
                                break;
                            }
                        }
                        continue;
                    }
                    if (SpaceCoverage.Cover(valBasis, valBoxes, askedAsk with { Box = validated.Reach }).IsCovered) {
                        unionPool.Add(candidate);
                        unionSearchedBoxes.AddRange(valBoxes);
                        unionPendingRebase ??= result.Rebase;
                        if (SpaceCoverage.Cover(askedBasis, unionSearchedBoxes, askedAsk).IsCovered) {
                            lock (Sync) {
                                if (TryGatherLocked(unionPool, reachBoxes, wholeModelAsk, curves, out var gathered)) {
                                    matchedRegions = unionPool;
                                    matchedRebase = unionPendingRebase;
                                    snapshot = gathered;
                                    break;
                                }
                            }
                        }
                        continue;
                    }
                }

                if (result.Rebase.Kind != RegionRebaseKind.OutsideReach && (matchedRebase is null
                    || (matchedRebase.Kind == RegionRebaseKind.Gap && result.Rebase.Kind != RegionRebaseKind.Gap))) {
                    matchedRebase = result.Rebase;
                }
                lock (Sync) {
                    if (Regions.TryGetValue(key, out var list)) list.Remove(candidate);
                }
            }
        }

        if (matchedRegions is null || snapshot is null) {
            rebase = matchedRebase;
            return false;
        }

        AdoptRegionsIntoWorld(world, matchedRegions, snapshot, reachBoxes, wholeModelAsk, curves);
        world.BuiltUtc = matchedRegions.Max(m => m.AcquiredAt);
        world.SearchedRegion = asked.Rules.CoversBox(asked.Reach) ? asked : null;
        rebase = matchedRebase;
        return true;
    }

    private static bool TryGatherLocked(
        IReadOnlyList<RecordedRegion> candidates,
        Aabb[] reachBoxes,
        bool wholeModelAsk,
        bool curves,
        out Dictionary<(SourceContentScope Scope, ObservationKey Key), Gathered> gathered
    ) {
        gathered = new Dictionary<(SourceContentScope Scope, ObservationKey Key), Gathered>();
        foreach (var candidate in candidates) {
            foreach (var entry in candidate.Entries) {
                if (!EntryOverlaps(entry.HostBox, reachBoxes, wholeModelAsk)) continue;
                if (entry.Key is not { } obsKey) continue;
                if (gathered.ContainsKey((entry.Scope, obsKey))) continue;
                var meshKey = curves ? obsKey : obsKey with { Representation = RepresentationKind.NativeMesh };
                if (Entries.TryGet(entry.Scope, meshKey, out var cached) && !cached.Remembered) gathered[(entry.Scope, obsKey)] = new(meshKey, cached.Local);
                else if (Entries.TryGet(entry.Scope, obsKey, out cached) && !cached.Remembered) gathered[(entry.Scope, obsKey)] = new(obsKey, cached.Local);
                else return false;
            }
        }
        return true;
    }

    private static void AdoptRegionsIntoWorld(
        World world,
        IReadOnlyList<RecordedRegion> matches,
        Dictionary<(SourceContentScope Scope, ObservationKey Key), Gathered> snapshot,
        Aabb[] reachBoxes,
        bool wholeModelAsk,
        bool curves
    ) {
        var byPlacement = world.Partitions.ToDictionary(p => p.Placement);
        var sinks = world.Partitions.ToDictionary(p => p.Placement, _ => (Tris: new List<Tri>(), Rows: new List<PrimRow>(), Outcomes: new List<Acquisition>(), Captured: new List<CapturedElement>()));
        var adopted = new HashSet<(Placement Placement, string SubjectUniqueId)>();

        foreach (var match in matches) {
            foreach (var entry in match.Entries) {
                if (!EntryOverlaps(entry.HostBox, reachBoxes, wholeModelAsk)) continue;
                if (!byPlacement.TryGetValue(entry.Placement, out var partition)) continue;
                if (!adopted.Add((entry.Placement, entry.Acquisition.SubjectUniqueId))) continue;
                var bucket = sinks[entry.Placement];
                if (entry.Key is not { } obsKey) {
                    bucket.Outcomes.Add(entry.Acquisition);
                    bucket.Captured.Add(new CapturedElement(entry.ElementId, entry.Acquisition.SubjectUniqueId, entry.Category, null, null, entry.Acquisition));
                    continue;
                }
                var (foundKey, local) = snapshot[(entry.Scope, obsKey)];
                var placed = Place(local, partition.Source, partition.Transform, includeCurves: curves);
                var added = AppendRows(placed.Rows, placed.Triangles, bucket.Rows, bucket.Tris, curves, sourceIndex: null, out _);
                if (added > 0 || entry.Acquisition.Outcome != AcquisitionOutcome.Acquired) {
                    var outcome = added > 0
                        ? entry.Acquisition
                        : entry.Acquisition with { Outcome = AcquisitionOutcome.Empty, Reason = AcquisitionReason.None };
                    bucket.Outcomes.Add(outcome);
                    bucket.Captured.Add(new CapturedElement(entry.ElementId, outcome.SubjectUniqueId, entry.Category, foundKey, local, outcome));
                }
            }
        }

        foreach (var partition in world.Partitions) {
            var bucket = sinks[partition.Placement];
            partition.AdoptReused(bucket.Tris.ToArray(), bucket.Rows.ToArray(), bucket.Outcomes, bucket.Captured);
        }
    }

    internal static (PrimRow[] Rows, Tri[] Triangles) Place(LocalGeometry local, int sourceIndex, Transform transform, bool includeCurves) {
        if (local.Rows.Length == 0) return ([], []);
        if (transform.IsIdentity && (includeCurves || !local.Rows.Any(r => r.Kind == PrimKind.Curve2D)))
            return (sourceIndex == 0 ? local.Rows : local.Rows.Select(r => r with { Source = sourceIndex }).ToArray(), local.Triangles);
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

    internal static Frame3 FrameOf(Transform t) => t.IsIdentity ? Frame3.Identity
        : new Frame3(t.Origin.AsVector(), t.BasisX.AsVector(), t.BasisY.AsVector(), t.BasisZ.AsVector());

    internal static CapturedGeometry PlaceForScene(LocalGeometry local, int sourceIndex, Placement placement, Transform transform, string uniqueId) {
        var (rows, tris) = Place(local, sourceIndex, transform, includeCurves: false);
        var outcome = local.Outcome == AcquisitionOutcome.Acquired && rows.Length == 0
            ? AcquisitionOutcome.Empty
            : local.Outcome;
        return new CapturedGeometry(rows, tris, new Acquisition(placement, uniqueId, outcome, local.Reason)) { Local = local };
    }

    internal static SourceContentScope ScopeOf(Document doc, long? revisionOverride = null) {
        var wire = PeDocumentIdentity.Observe(doc).ToWire();
        return new SourceContentScope(wire with { Revision = revisionOverride ?? wire.Revision }, OpenWorksets(doc));
    }

    internal static ObservationKey KeyOf(string sourceDocumentKey, Element element, bool includeCurves, bool isIfc = false) {
        var version = element.VersionGuid;
        var versionText = version == Guid.Empty ? "" : version.ToString("D");
        return new ObservationKey(
            sourceDocumentKey,
            element.UniqueId,
            versionText,
            isIfc ? RepresentationKind.IfcMesh : includeCurves ? RepresentationKind.NativeCurves : RepresentationKind.NativeMesh);
    }

    internal static string OpenWorksets(Document doc) => !doc.IsWorkshared ? "" : string.Join(",",
        new FilteredWorksetCollector(doc).OfKind(WorksetKind.UserWorkset).Where(w => w.IsOpen)
            .Select(w => w.Id.IntegerValue).OrderBy(id => id));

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

    private static Aabb InflateForFilter(Aabb box) {
        if (box.MinX <= -1e7 && box.MaxX >= 1e7) return box;
        var magnitude = new[] { box.MinX, box.MinY, box.MinZ, box.MaxX, box.MaxY, box.MaxZ }.Max(Math.Abs);
        return box.Expand(Math.Max(1, magnitude) * Math.Pow(2, -23));
    }

    private static bool EntryOverlaps(Aabb? hostBox, Aabb[] reachBoxes, bool wholeModelAsk) {
        if (hostBox is not { } box) return wholeModelAsk;
        foreach (var target in reachBoxes)
            if (box.Overlaps(target)) return true;
        return false;
    }

    internal static int AppendRows(
        PrimRow[] sourceRows,
        Tri[] sourceTris,
        List<PrimRow> destRows,
        List<Tri> destTris,
        bool includeCurves,
        int? sourceIndex,
        out Aabb? unionBox
    ) {
        unionBox = null;
        var start = 0;
        var added = 0;
        foreach (var row in sourceRows) {
            unionBox = unionBox?.Union(row.Box) ?? row.Box;
            if (includeCurves || row.Kind != PrimKind.Curve2D) {
                var prim = destRows.Count;
                for (var i = start; i < start + row.Triangles; i++) {
                    var tri = sourceTris[i];
                    tri.Prim = prim;
                    destTris.Add(tri);
                }
                destRows.Add(sourceIndex is { } src ? row with { Source = src } : row);
                added++;
            }
            start += row.Triangles;
        }
        return added;
    }

    private static LocalGeometry? StripCurves(LocalGeometry geometry) {
        if (!geometry.Rows.Any(r => r.Kind == PrimKind.Curve2D)) return geometry;
        var rows = new List<PrimRow>();
        var tris = new List<Tri>();
        AppendRows(geometry.Rows, geometry.Triangles, rows, tris, includeCurves: false, sourceIndex: null, out _);
        var outcome = rows.Count > 0 ? geometry.Outcome : geometry.Outcome == AcquisitionOutcome.Acquired ? AcquisitionOutcome.Empty : geometry.Outcome;
        return new LocalGeometry(rows.ToArray(), tris.ToArray(), outcome, geometry.Reason);
    }

    private static ISet<SourceContentScope> CollectPinnedScopesLocked() {
        var pinned = new HashSet<SourceContentScope>();
        foreach (var list in Regions.Values)
            foreach (var recorded in list)
                foreach (var entry in recorded.Entries)
                    if (entry.Key is not null) pinned.Add(entry.Scope);
        return pinned;
    }

    private static void RemoveDocumentLocked(string documentKey) {
        foreach (var token in Pending.Where(kv => kv.Value.Plan.Sources.Values.Any(s => s.DocumentKey == documentKey))
                     .Select(kv => kv.Key).ToList()) Discard(token);
        Entries.RemoveDocument(documentKey);
        Overviews.RemoveDocument(documentKey);
        foreach (var key in Regions.Keys.Where(k => k.HostDocumentKey == documentKey).ToList())
            Regions.Remove(key);
        foreach (var list in Regions.Values)
            list.RemoveAll(r => r.Region.Sources.Any(s => s.DocumentKey == documentKey));
    }
}
