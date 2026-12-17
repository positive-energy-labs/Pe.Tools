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
///     Single bounded source-local cache owner keyed by <c>(SourceContentScope, ObservationKey)</c> with one
///     authoritative <c>_latestRevision</c> map per <c>(DocumentKey, DocumentOpenFence)</c>.
///     Replaces the prior split between <c>SessionAcquisition.Geometries</c>, <c>CroppedPictures</c>, and
///     <c>SourceLocalChunkCache</c> so local geometry and memoized <c>PESG</c> bytes share one cap, one LRU,
///     and one revision invalidation source.
/// </summary>
public sealed class SourceGeometryCache<TEntry> {
    private readonly BoundedTriangleCache<(SourceContentScope Scope, ObservationKey Key), TEntry> _entries;
    private readonly Dictionary<(string Key, DocumentOpenFence Fence), long> _latestRevision = new();

    public SourceGeometryCache(long maxTriangles, Func<TEntry, int> cost) {
        if (maxTriangles < 1) throw new ArgumentOutOfRangeException(nameof(maxTriangles), "Capacity must be positive.");
        this._entries = new(maxTriangles, cost ?? throw new ArgumentNullException(nameof(cost)));
    }

    public int Count => this._entries.Count;
    public long RetainedTriangles => this._entries.RetainedTriangles;

    public bool TryGet(SourceContentScope scope, ObservationKey key, out TEntry entry) {
        if (!scope.IsValid || !IsValidKey(key, scope.Basis.Key)) {
            entry = default!;
            return false;
        }
        return this._entries.TryGet((scope, key), out entry);
    }

    public bool Contains(SourceContentScope scope, ObservationKey key) =>
        scope.IsValid && IsValidKey(key, scope.Basis.Key) && this._entries.Contains((scope, key));

    /// <summary>Advances the opening's latest revision (pruning older unpinned revisions once), stores <paramref name="entry" />,
    /// and evicts least-recently-used entries past the triangle cap. Returns true if the stored entry survived eviction.</summary>
    public bool Put(SourceContentScope scope, ObservationKey key, TEntry entry, Func<ISet<SourceContentScope>>? pinnedScopes = null) {
        if (!scope.IsValid || !IsValidKey(key, scope.Basis.Key) || entry is null) return false;
        this.AdvanceRevision(scope, pinnedScopes);
        return this._entries.Put((scope, key), entry);
    }

    /// <summary>Stores without immediately evicting; caller invokes <see cref="Evict" /> after any paired derived entry.</summary>
    public void Store(SourceContentScope scope, ObservationKey key, TEntry entry, Func<ISet<SourceContentScope>>? pinnedScopes = null) {
        if (!scope.IsValid || !IsValidKey(key, scope.Basis.Key) || entry is null) return;
        this.AdvanceRevision(scope, pinnedScopes);
        this._entries.Store((scope, key), entry);
    }

    public void Evict() => this._entries.Evict();

    public void RemoveDocument(string documentKey) {
        if (string.IsNullOrWhiteSpace(documentKey)) return;
        this._entries.RemoveWhere(entry => entry.Scope.Basis.Key == documentKey);
        foreach (var k in this._latestRevision.Keys.Where(k => k.Key == documentKey).ToList())
            this._latestRevision.Remove(k);
    }

    public void PruneOlderRevisions(SourceContentScope current, ISet<SourceContentScope>? pinnedScopes = null) {
        if (!current.IsValid) return;
        this._entries.RemoveWhere(entry =>
            entry.Scope.Basis.Key == current.Basis.Key
            && entry.Scope.Basis.Fence == current.Basis.Fence
            && entry.Scope.Basis.Revision < current.Basis.Revision
            && (pinnedScopes is null || !pinnedScopes.Contains(entry.Scope)));
    }

    private void AdvanceRevision(SourceContentScope scope, Func<ISet<SourceContentScope>>? pinnedScopes) {
        var id = (scope.Basis.Key, scope.Basis.Fence);
        if (!this._latestRevision.TryGetValue(id, out var latest) || scope.Basis.Revision > latest) {
            this._latestRevision[id] = scope.Basis.Revision;
            this.PruneOlderRevisions(scope, pinnedScopes?.Invoke());
        }
    }

    private static bool IsValidKey(ObservationKey key, string expectedDocKey) =>
        key is not null
        && string.Equals(key.SourceDocumentKey, expectedDocKey, StringComparison.Ordinal)
        && !string.IsNullOrWhiteSpace(key.UniqueId);
}

/// <summary>
///     Portable acquisition order for scene context: ranks candidates so focus/query-area elements come first,
///     followed by nearest surrounding context, with deterministic <c>(SourceIndex, ElementId)</c> tie-breaking.
/// </summary>
public static class IncrementalAcquisitionPlanner {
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
}
