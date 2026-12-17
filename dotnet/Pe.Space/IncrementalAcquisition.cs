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

/// <summary>
///     Portable acquisition order for one scene slice: <c>Pe.Revit.Space</c>'s scene loop (which owns slice budgets,
///     cancel/resume and the replay prefix) ranks its candidates here so focus is always read first.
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
}
