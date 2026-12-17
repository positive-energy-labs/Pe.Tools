using System.Diagnostics;
using Pe.Shared.RevitData;

namespace Pe.Space;

/// <summary>
///     Source-local validity boundary for cached geometry and encoded <c>PESG</c> chunks.
///     Binds the full SDK <see cref="DocumentBasisRef" /> (key, source, opening fence, revision) and
///     <see cref="OpenWorksets" /> — strictly independent of <see cref="Placement" /> and <c>ToHost</c> transform so
///     matching source-local bytes reuse across placements, while NEVER equating an unsaved element's
///     <see cref="ObservationKey.VersionGuid" /> alone with unchanged content across edits, workset changes, or reopenings.
/// </summary>
public readonly record struct SourceContentScope(DocumentBasisRef Basis, string OpenWorksets) {
    public bool IsValid =>
        this.Basis is { Fence: { } fence } basis
        && !string.IsNullOrWhiteSpace(basis.Key)
        && !string.IsNullOrWhiteSpace(basis.Source)
        && !string.IsNullOrWhiteSpace(fence.IncarnationId)
        && !string.IsNullOrWhiteSpace(fence.OpenId)
        && basis.Revision >= 0
        && this.OpenWorksets is not null;

    /// <summary>
    ///     True only when both scopes are valid and name the exact same source opening, revision, and open worksets.
    ///     A different opening fence, unsaved edit revision (without explicit outside-reach rebase), or workset change
    ///     always returns false even when an element's <see cref="ObservationKey.VersionGuid" /> is unchanged.
    /// </summary>
    public static bool MatchesForReuse(SourceContentScope cached, SourceContentScope current) =>
        cached.IsValid && current.IsValid
        && cached.Basis == current.Basis
        && string.Equals(cached.OpenWorksets, current.OpenWorksets, StringComparison.Ordinal);
}

/// <summary>
///     Bounded source-local cache of encoded <c>PESG</c> chunks keyed by <c>(SourceContentScope, ObservationKey)</c>.
///     Enforces strict basis/opening/workset scoping so matching source-local bytes reuse across placements and
///     resumed slices without re-encoding, while stale revisions or reopened documents never silently hit.
/// </summary>
public sealed class SourceLocalChunkCache {
    private readonly BoundedTriangleCache<(SourceContentScope Scope, ObservationKey Key), EncodedGeometryChunk> _chunks;
    private readonly Dictionary<(string Key, DocumentOpenFence Fence), long> _latestRevision = new();

    public SourceLocalChunkCache(long maxTriangles = 8_000_000) {
        if (maxTriangles < 1) throw new ArgumentOutOfRangeException(nameof(maxTriangles), "Capacity must be positive.");
        this._chunks = new(maxTriangles, c => Math.Max(1, c.Ref.TriangleCount));
    }

    public int Count => this._chunks.Count;
    public long RetainedTriangles => this._chunks.RetainedTriangles;

    public bool TryGet(SourceContentScope scope, ObservationKey key, out EncodedGeometryChunk chunk) {
        if (!scope.IsValid || !IsValidKey(key, scope.Basis.Key)) {
            chunk = null!;
            return false;
        }
        return this._chunks.TryGet((scope, key), out chunk);
    }

    public bool Contains(SourceContentScope scope, ObservationKey key) =>
        scope.IsValid && IsValidKey(key, scope.Basis.Key) && this._chunks.Contains((scope, key));

    public bool Put(SourceContentScope scope, ObservationKey key, EncodedGeometryChunk chunk) {
        if (!scope.IsValid || !IsValidKey(key, scope.Basis.Key) || chunk is null) return false;
        this.AdvanceRevision(scope);
        return this._chunks.Put((scope, key), chunk);
    }

    public void RemoveDocument(string documentKey) {
        if (string.IsNullOrWhiteSpace(documentKey)) return;
        this._chunks.RemoveWhere(entry => entry.Scope.Basis.Key == documentKey);
        foreach (var k in this._latestRevision.Keys.Where(k => k.Key == documentKey).ToList())
            this._latestRevision.Remove(k);
    }

    public void PruneOlderRevisions(SourceContentScope current, ISet<SourceContentScope>? pinnedScopes = null) {
        if (!current.IsValid) return;
        this._chunks.RemoveWhere(entry =>
            entry.Scope.Basis.Key == current.Basis.Key
            && entry.Scope.Basis.Fence == current.Basis.Fence
            && entry.Scope.Basis.Revision < current.Basis.Revision
            && (pinnedScopes is null || !pinnedScopes.Contains(entry.Scope)));
    }

    private void AdvanceRevision(SourceContentScope scope) {
        var id = (scope.Basis.Key, scope.Basis.Fence);
        if (!this._latestRevision.TryGetValue(id, out var latest) || scope.Basis.Revision > latest) {
            this._latestRevision[id] = scope.Basis.Revision;
            this.PruneOlderRevisions(scope);
        }
    }

    private static bool IsValidKey(ObservationKey key, string expectedDocKey) =>
        key is not null
        && string.Equals(key.SourceDocumentKey, expectedDocKey, StringComparison.Ordinal)
        && !string.IsNullOrWhiteSpace(key.UniqueId);
}

/// <summary>One candidate element scheduled for prioritized incremental acquisition.</summary>
public sealed record AcquisitionCandidate<TPayload>(
    int SourceIndex,
    long ElementId,
    Placement Placement,
    SourceContentScope Scope,
    ObservationKey Key,
    Aabb Bounds,
    bool IsFocus,
    TPayload Payload
);

/// <summary>Outcome of acquiring one element's source-local geometry before encoding.</summary>
public sealed record LocalAcquisitionOutcome(
    PrimRow[] Rows,
    Triangle3[] Triangles,
    string Category,
    AcquisitionOutcome Outcome,
    AcquisitionReason Reason,
    GeometryCoordinatePrecision Precision = GeometryCoordinatePrecision.Float32
);

/// <summary>Status returned when one bounded incremental acquisition slice stops or completes.</summary>
public enum AcquisitionSliceStatus {
    Completed,
    Yielded,
    Cancelled,
    Exhausted
}

/// <summary>
///     Resumable prefix state for prioritized incremental acquisition.
///     Retains already-published source-local <c>PESG</c> chunks (keyed by <c>(SourceContentScope, ObservationKey)</c>),
///     already-placed element references, and completed sub-region boxes so cancel/resume continues strictly from
///     the uncovered remainder without re-reading or re-exporting the published prefix.
/// </summary>
public sealed class AcquisitionCheckpoint {
    private readonly Dictionary<(SourceContentScope Scope, ObservationKey Key), EncodedGeometryChunk> _publishedChunks = new();
    private readonly HashSet<(SourceContentScope Scope, ObservationKey Key)> _publishedEmpty = new();
    private readonly Dictionary<(Placement Placement, string SubjectUniqueId), PlacedElementRef> _placedElements = new();
    private readonly List<Aabb> _completedSubRegions = [];

    public IReadOnlyDictionary<(SourceContentScope Scope, ObservationKey Key), EncodedGeometryChunk> PublishedChunks => this._publishedChunks;
    public IReadOnlyDictionary<(Placement Placement, string SubjectUniqueId), PlacedElementRef> PlacedElements => this._placedElements;
    public IReadOnlyList<Aabb> CompletedSubRegions => this._completedSubRegions;

    public bool TryGetPublishedChunk(SourceContentScope scope, ObservationKey key, out EncodedGeometryChunk chunk) {
        if (!scope.IsValid) {
            chunk = null!;
            return false;
        }
        return this._publishedChunks.TryGetValue((scope, key), out chunk!);
    }

    public bool IsPublishedEmpty(SourceContentScope scope, ObservationKey key) =>
        scope.IsValid && this._publishedEmpty.Contains((scope, key));

    public bool IsPlaced(Placement placement, string subjectUniqueId) =>
        this._placedElements.ContainsKey((placement, subjectUniqueId));

    internal void PublishChunk(SourceContentScope scope, ObservationKey key, EncodedGeometryChunk chunk) {
        if (!scope.IsValid) throw new ArgumentException("SourceContentScope must have a valid SDK basis.", nameof(scope));
        this._publishedChunks[(scope, key)] = chunk;
    }

    internal void PublishEmpty(SourceContentScope scope, ObservationKey key) {
        if (!scope.IsValid) throw new ArgumentException("SourceContentScope must have a valid SDK basis.", nameof(scope));
        this._publishedEmpty.Add((scope, key));
    }

    internal void RecordPlaced(Placement placement, PlacedElementRef placed) =>
        this._placedElements[(placement, placed.SubjectUniqueId)] = placed;

    public void RecordCompletedSubRegion(Aabb region) {
        if (!BoxCoverage.IsValid(region)) return;
        if (!BoxCoverage.IsCovered(this._completedSubRegions, region))
            this._completedSubRegions.Add(region);
    }

    /// <summary>Exact uncovered remainder boxes needed to complete <paramref name="targetReach" />.</summary>
    public IReadOnlyList<Aabb> UncoveredRemainder(Aabb targetReach) =>
        BoxCoverage.UncoveredBoxes(this._completedSubRegions, targetReach);
}

/// <summary>Summary of one bounded incremental acquisition slice.</summary>
public sealed record AcquisitionSliceResult(
    AcquisitionSliceStatus Status,
    string? LimitReason,
    int PrefixReusedCount,
    int NewlyAcquiredCount,
    int NewlyExportedChunkCount,
    int RemainingCount,
    IReadOnlyList<EncodedGeometryChunk> NewlyExportedChunks,
    IReadOnlyList<PlacedElementRef> NewlyPlacedElements
);

/// <summary>
///     Single portable owner of prioritized incremental acquisition scheduling, uncovered sub-region planning,
///     and cancel/resume prefix execution. Shared by <c>Pe.Revit.Space</c> and deterministic portable tests.
/// </summary>
public static class IncrementalAcquisitionPlanner {
    /// <summary>
    ///     Orders candidates so the requested focus/query area is always acquired first, followed by nearest
    ///     surrounding context, with deterministic <c>(SourceIndex, ElementId)</c> tie-breaking.
    ///     When <paramref name="focusIndex" /> is null or empty and <paramref name="focusArea" /> is provided, candidates
    ///     overlapping <paramref name="focusArea" /> come first ordered by distance to its center.
    /// </summary>
    public static List<T> OrderCandidates<T>(
        IReadOnlyList<T> candidates,
        SceneFocusIndex? focusIndex,
        Aabb? focusArea,
        Func<T, Aabb> boundsOf,
        Func<T, bool> isFocus,
        Func<T, int> sourceIndexOf,
        Func<T, long> elementIdOf
    ) {
        if (candidates.Count <= 1) return [.. candidates];

        var hasFocusBoxes = focusIndex is { IsEmpty: false };
        var hasValidArea = focusArea is { } area && BoxCoverage.IsValid(area);
        var areaCenter = hasValidArea
            ? new Aabb(
                (focusArea!.Value.MinX + focusArea.Value.MaxX) * 0.5,
                (focusArea.Value.MinY + focusArea.Value.MaxY) * 0.5,
                (focusArea.Value.MinZ + focusArea.Value.MaxZ) * 0.5,
                (focusArea.Value.MinX + focusArea.Value.MaxX) * 0.5,
                (focusArea.Value.MinY + focusArea.Value.MaxY) * 0.5,
                (focusArea.Value.MinZ + focusArea.Value.MaxZ) * 0.5)
            : Aabb.Empty;

        var ranked = new (T Item, int Tier, double DistanceSq, int SourceIndex, long ElementId)[candidates.Count];
        for (var i = 0; i < candidates.Count; i++) {
            var item = candidates[i];
            var box = boundsOf(item);
            var focus = isFocus(item);
            double distSq;
            int tier;
            if (focus) {
                tier = 0;
                distSq = 0;
            } else if (hasFocusBoxes) {
                distSq = focusIndex!.DistanceSquared(box);
                var overlapsArea = hasValidArea && focusArea!.Value.Overlaps(box);
                tier = distSq == 0 || overlapsArea ? 1 : 2;
            } else if (hasValidArea) {
                var overlapsArea = focusArea!.Value.Overlaps(box);
                tier = overlapsArea ? 1 : 2;
                distSq = overlapsArea ? box.DistanceSquared(areaCenter) : box.DistanceSquared(focusArea.Value);
            } else {
                tier = 2;
                distSq = 0;
            }
            ranked[i] = (item, tier, distSq, sourceIndexOf(item), elementIdOf(item));
        }

        Array.Sort(ranked, static (a, b) => {
            var c = a.Tier.CompareTo(b.Tier);
            if (c != 0) return c;
            c = a.DistanceSq.CompareTo(b.DistanceSq);
            if (c != 0) return c;
            c = a.SourceIndex.CompareTo(b.SourceIndex);
            if (c != 0) return c;
            return a.ElementId.CompareTo(b.ElementId);
        });

        var ordered = new List<T>(ranked.Length);
        for (var i = 0; i < ranked.Length; i++) ordered.Add(ranked[i].Item);
        return ordered;
    }

    /// <summary>Returns the exact uncovered axis-aligned remainder boxes needed to finish <paramref name="targetReach" />.</summary>
    public static IReadOnlyList<Aabb> PlanUncoveredRemainder(IReadOnlyList<Aabb> completedSubRegions, Aabb targetReach) =>
        BoxCoverage.UncoveredBoxes(completedSubRegions, targetReach);

    /// <summary>
    ///     Runs one prioritized incremental acquisition slice with clean yielding on budget limits or
    ///     <see cref="CancellationToken" />, retaining the already-published prefix in <paramref name="checkpoint" />
    ///     and <paramref name="chunkCache" /> so resuming never re-reads or re-exports already-published chunks.
    /// </summary>
    public static AcquisitionSliceResult RunSlice<TPayload>(
        IReadOnlyList<AcquisitionCandidate<TPayload>> candidates,
        SceneFocusIndex? focusIndex,
        Aabb? focusArea,
        AcquisitionCheckpoint checkpoint,
        SourceLocalChunkCache chunkCache,
        Func<AcquisitionCandidate<TPayload>, LocalAcquisitionOutcome> acquireLocal,
        Func<AcquisitionCandidate<TPayload>, LocalAcquisitionOutcome, EncodedGeometryChunk>? encodeChunk = null,
        int? sliceMaxElements = null,
        double? sliceMaxMilliseconds = null,
        Aabb? subRegionToComplete = null,
        CancellationToken cancellation = default,
        Func<long>? timestampProvider = null,
        long? ticksPerSecond = null
    ) {
        if (candidates is null) throw new ArgumentNullException(nameof(candidates));
        if (checkpoint is null) throw new ArgumentNullException(nameof(checkpoint));
        if (chunkCache is null) throw new ArgumentNullException(nameof(chunkCache));
        if (acquireLocal is null) throw new ArgumentNullException(nameof(acquireLocal));

        var getTimestamp = timestampProvider ?? Stopwatch.GetTimestamp;
        var freq = ticksPerSecond ?? Stopwatch.Frequency;
        var encode = encodeChunk ?? DefaultEncode;

        var ordered = OrderCandidates(
            candidates,
            focusIndex,
            focusArea,
            static c => c.Bounds,
            static c => c.IsFocus,
            static c => c.SourceIndex,
            static c => c.ElementId);

        var clock = new SceneSliceClock(sliceMaxElements, sliceMaxMilliseconds, freq);
        clock.BeginHold(getTimestamp());

        var prefixReused = 0;
        var newlyAcquired = 0;
        var newlyExported = new List<EncodedGeometryChunk>();
        var newlyPlaced = new List<PlacedElementRef>();
        var retainedKeys = new List<(SourceContentScope Scope, ObservationKey Key)>();

        try {
            for (var i = 0; i < ordered.Count; i++) {
                var candidate = ordered[i];
                var scopeKey = (candidate.Scope, candidate.Key);

                // 1. Check already-published prefix (same exact SourceContentScope + ObservationKey, never VersionGuid alone!).
                if (checkpoint.TryGetPublishedChunk(candidate.Scope, candidate.Key, out var existingChunk)
                    || chunkCache.TryGet(candidate.Scope, candidate.Key, out existingChunk)) {
                    prefixReused++;
                    if (!checkpoint.TryGetPublishedChunk(candidate.Scope, candidate.Key, out _)) {
                        checkpoint.PublishChunk(candidate.Scope, candidate.Key, existingChunk);
                    }
                    retainedKeys.Add(scopeKey);
                    var placedRef = new PlacedElementRef(
                        candidate.ElementId,
                        candidate.Key.UniqueId,
                        existingChunk.Ref.Sha256,
                        AcquisitionOutcome.Acquired,
                        AcquisitionReason.None,
                        candidate.Bounds);
                    if (!checkpoint.PlacedElements.TryGetValue((candidate.Placement, candidate.Key.UniqueId), out var existingPlaced)
                        || existingPlaced != placedRef) {
                        checkpoint.RecordPlaced(candidate.Placement, placedRef);
                        newlyPlaced.Add(placedRef);
                    }
                    continue;
                }
                if (checkpoint.IsPublishedEmpty(candidate.Scope, candidate.Key)) {
                    prefixReused++;
                    retainedKeys.Add(scopeKey);
                    var emptyRef = new PlacedElementRef(
                        candidate.ElementId,
                        candidate.Key.UniqueId,
                        null,
                        AcquisitionOutcome.Empty,
                        AcquisitionReason.None,
                        candidate.Bounds);
                    if (!checkpoint.PlacedElements.TryGetValue((candidate.Placement, candidate.Key.UniqueId), out var existingPlaced)
                        || existingPlaced != emptyRef) {
                        checkpoint.RecordPlaced(candidate.Placement, emptyRef);
                        newlyPlaced.Add(emptyRef);
                    }
                    continue;
                }

                // 2. Check cancellation cleanly BETWEEN chunks (never corrupt or discard the published prefix).
                if (cancellation.IsCancellationRequested) {
                    return new AcquisitionSliceResult(
                        AcquisitionSliceStatus.Cancelled,
                        "cancelled",
                        prefixReused,
                        newlyAcquired,
                        newlyExported.Count,
                        ordered.Count - i,
                        newlyExported,
                        newlyPlaced);
                }

                // 3. Check slice budget before acquiring a new uncached element.
                var stop = clock.Evaluate(() => AreRetained(checkpoint, chunkCache, retainedKeys));
                if (stop != SceneSliceStopKind.Continue) {
                    return new AcquisitionSliceResult(
                        stop == SceneSliceStopKind.ResumableLimit
                            ? AcquisitionSliceStatus.Yielded
                            : AcquisitionSliceStatus.Exhausted,
                        SceneSlicePolicy.LimitReason(stop),
                        prefixReused,
                        newlyAcquired,
                        newlyExported.Count,
                        ordered.Count - i,
                        newlyExported,
                        newlyPlaced);
                }

                // 4. Acquire source-local geometry and publish immutable PESG bytes BEFORE recording placement ref.
                var started = getTimestamp();
                var local = acquireLocal(candidate);
                var elapsed = getTimestamp() - started;
                newlyAcquired++;

                var cached = false;
                string? chunkSha = null;
                var outcome = local.Outcome;
                var reason = local.Reason;

                if (outcome == AcquisitionOutcome.Acquired && reason == AcquisitionReason.None) {
                    if (local.Rows.Length == 0) {
                        outcome = AcquisitionOutcome.Empty;
                        if (candidate.Scope.IsValid) {
                            checkpoint.PublishEmpty(candidate.Scope, candidate.Key);
                            retainedKeys.Add(scopeKey);
                            cached = true;
                        }
                    } else {
                        var encoded = encode(candidate, local);
                        chunkSha = encoded.Ref.Sha256;
                        cached = chunkCache.Put(candidate.Scope, candidate.Key, encoded);
                        if (candidate.Scope.IsValid) {
                            checkpoint.PublishChunk(candidate.Scope, candidate.Key, encoded);
                            retainedKeys.Add(scopeKey);
                            cached = true;
                        }
                        newlyExported.Add(encoded);
                    }
                } else if (outcome == AcquisitionOutcome.Empty && reason == AcquisitionReason.None && candidate.Scope.IsValid) {
                    checkpoint.PublishEmpty(candidate.Scope, candidate.Key);
                    retainedKeys.Add(scopeKey);
                    cached = true;
                }

                clock.RecordMiss(elapsed, cachedInSession: cached);

                var placed = new PlacedElementRef(
                    candidate.ElementId,
                    candidate.Key.UniqueId,
                    chunkSha,
                    outcome,
                    reason,
                    candidate.Bounds);
                checkpoint.RecordPlaced(candidate.Placement, placed);
                newlyPlaced.Add(placed);
            }

            if (subRegionToComplete is { } completedBox) {
                checkpoint.RecordCompletedSubRegion(completedBox);
            }

            return new AcquisitionSliceResult(
                AcquisitionSliceStatus.Completed,
                null,
                prefixReused,
                newlyAcquired,
                newlyExported.Count,
                0,
                newlyExported,
                newlyPlaced);
        } finally {
            clock.EndHold(getTimestamp());
        }
    }

    private static bool AreRetained(
        AcquisitionCheckpoint checkpoint,
        SourceLocalChunkCache chunkCache,
        List<(SourceContentScope Scope, ObservationKey Key)> keys
    ) {
        foreach (var (scope, key) in keys) {
            if (!checkpoint.TryGetPublishedChunk(scope, key, out _)
                && !checkpoint.IsPublishedEmpty(scope, key)
                && !chunkCache.Contains(scope, key))
                return false;
        }
        return true;
    }

    private static EncodedGeometryChunk DefaultEncode<TPayload>(
        AcquisitionCandidate<TPayload> candidate,
        LocalAcquisitionOutcome local
    ) => SpaceGeometryChunkCodec.Encode(
        candidate.Key,
        string.IsNullOrWhiteSpace(local.Category) ? local.Rows[0].Category : local.Category,
        local.Rows,
        local.Triangles,
        local.Precision);
}
