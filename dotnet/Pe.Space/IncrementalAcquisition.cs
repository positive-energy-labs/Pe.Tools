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

    /// <summary>True only when every prefix key is still retained; recency is left untouched.</summary>
    public bool ContainsAll(IEnumerable<(SourceContentScope Scope, ObservationKey Key)> keys) =>
        this._entries.ContainsAll(keys);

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

/// <summary>Outcome of checking a bounded scene acquisition slice before acquiring the next candidate.</summary>
internal enum SceneSliceStopKind {
    Continue,
    ResumableLimit,
    TerminalExhausted
}

/// <summary>Single owner of bounded scene-slice stopping decisions.</summary>
internal static class SceneSlicePolicy {
    internal const string ResumableLimitReason = "slice-budget";
    internal const string TerminalExhaustedReason = "slice-budget-exhausted";

    internal static SceneSliceStopKind Evaluate(
        int? sliceMaxElements,
        double? sliceMaxMilliseconds,
        int acquiredInSlice,
        int cachedInSlice,
        double uncachedWorkMilliseconds,
        Func<bool> prefixRetained
    ) {
        var elementExceeded = sliceMaxElements is { } maxEl && acquiredInSlice >= maxEl;
        var timeExceeded = sliceMaxMilliseconds is { } maxMs && uncachedWorkMilliseconds >= maxMs;
        if (!elementExceeded && !timeExceeded) return SceneSliceStopKind.Continue;
        // The identical next call starts again at candidate 0, so resuming needs >= 1 newly cached element AND every
        // processed prefix element still retained: then the prefix replays as free warm hits and the call strictly
        // advances. Survival of the newest insertion alone is not enough: the cap can evict an earlier prefix
        // element, and the retry re-acquires it, evicts the next and oscillates forever. The prefix is checked only
        // here, once per stop, never per candidate.
        return cachedInSlice > 0 && prefixRetained()
            ? SceneSliceStopKind.ResumableLimit
            : SceneSliceStopKind.TerminalExhausted;
    }

    internal static string? LimitReason(SceneSliceStopKind stop) => stop switch {
        SceneSliceStopKind.ResumableLimit => ResumableLimitReason,
        SceneSliceStopKind.TerminalExhausted => TerminalExhaustedReason,
        _ => null
    };
}

/// <summary>
///     Two clocks for one bounded scene call, kept apart on purpose. The API hold measures the WHOLE Revit API call
///     (fixed setup and warm replay included) for <c>LongestApiHoldMilliseconds</c>/<c>CumulativeApiHoldMilliseconds</c>.
///     The slice clock is the sum of UNCACHED acquisition work recorded inside the context loop: each miss reports its
///     own elapsed ticks, a warm session hit reports nothing. So neither fixed per-call setup nor replaying warm hits
///     can spend <c>sliceMaxMilliseconds</c>. Misses before the first context check (focus) count toward
///     <c>sliceMaxElements</c> but not toward the slice time, so a cold focus larger than <c>sliceMaxElements</c> still
///     stops the slice. Timestamps are <see cref="System.Diagnostics.Stopwatch" /> ticks so the contract is deterministic.
/// </summary>
internal sealed class SceneSliceClock(int? sliceMaxElements, double? sliceMaxMilliseconds, long ticksPerSecond) {
    private long? _holdStart;
    private bool _contextStarted;
    private long _uncachedWorkTicks;

    internal int? SliceMaxElements { get; } = sliceMaxElements;
    internal double? SliceMaxMilliseconds { get; } = sliceMaxMilliseconds;
    internal int AcquiredInSlice { get; private set; }
    internal int CachedInSlice { get; private set; }
    internal double UncachedWorkMilliseconds => this.Milliseconds(this._uncachedWorkTicks);
    internal int HoldCount { get; private set; }
    internal double LongestHoldMilliseconds { get; private set; }
    internal double CumulativeHoldMilliseconds { get; private set; }

    internal void BeginHold(long now) {
        this._holdStart = now;
        this._contextStarted = false;
        this._uncachedWorkTicks = 0;
        this.AcquiredInSlice = 0;
        this.CachedInSlice = 0;
        this.HoldCount++;
    }

    /// <summary>One uncached acquisition (a session miss or an unsessioned read) and the ticks it spent.</summary>
    internal void RecordMiss(long elapsedTicks, bool cachedInSession) {
        this.AcquiredInSlice++;
        if (cachedInSession) this.CachedInSlice++;
        if (this._contextStarted) this._uncachedWorkTicks += Math.Max(0, elapsedTicks);
    }

    /// <summary>Checked before each context candidate; the first check of a hold opens the slice clock.
    ///     <paramref name="prefixRetained" /> answers whether session memory still holds every element processed so far.</summary>
    internal SceneSliceStopKind Evaluate(Func<bool> prefixRetained) {
        this._contextStarted = true;
        return SceneSlicePolicy.Evaluate(
            this.SliceMaxElements,
            this.SliceMaxMilliseconds,
            this.AcquiredInSlice,
            this.CachedInSlice,
            this.UncachedWorkMilliseconds,
            prefixRetained);
    }

    /// <summary>Ends the hold; idempotent. Returns the full-call hold in milliseconds, or null when no hold was open.</summary>
    internal double? EndHold(long now) {
        if (this._holdStart is not { } start) return null;
        this._holdStart = null;
        this._contextStarted = false;
        var held = this.Milliseconds(now - start);
        if (held > this.LongestHoldMilliseconds) this.LongestHoldMilliseconds = held;
        this.CumulativeHoldMilliseconds += held;
        return held;
    }

    private double Milliseconds(long ticks) => ticks * (1000.0 / ticksPerSecond);
}

/// <summary>Splits one scene call's geometry work by source from the samples <c>SceneBudget</c> already takes: each native
///     call and each per-element private-bytes sample lands on the source open at that moment; each source scope adds its
///     own ticks. No second clock or memory reader. A source entered and never read still reports (zero calls).</summary>
internal sealed class SceneSourceLedger(long startBytes, long ticksPerSecond) {
    private readonly Dictionary<Placement, (long Ticks, int Calls, long Bytes)> _sources = new();
    private Placement? _open;
    private long _lastBytes = startBytes;
    internal long StartBytes { get; } = startBytes;

    internal void Enter(Placement placement) => this.Add(this._open = placement, 0, 0, 0);
    internal void Exit(long elapsedTicks) { if (this._open is { } p) this.Add(p, elapsedTicks, 0, 0); this._open = null; }
    internal void Call() { if (this._open is { } p) this.Add(p, 0, 1, 0); }
    internal void Sample(long bytes) { if (this._open is { } p) this.Add(p, 0, 0, bytes - this._lastBytes); this._lastBytes = bytes; }

    internal IReadOnlyList<SceneSourceWork> Records() => this._sources
        .Select(s => new SceneSourceWork(s.Key, s.Value.Ticks * 1000.0 / ticksPerSecond, s.Value.Calls, s.Value.Bytes)).ToList();

    private void Add(Placement p, long ticks, int calls, long bytes) {
        this._sources.TryGetValue(p, out var v);
        this._sources[p] = (v.Ticks + ticks, v.Calls + calls, v.Bytes + bytes);
    }
}

/// <summary>One ordered context inventory. No native wrappers, session cache lookups or geometry in the cursor.
/// The caller acquires focus once, then consumes each member once, including failures.</summary>
internal sealed class SceneAcquisitionCursor {
    internal readonly record struct Member(Placement Placement, int Source, long ElementId, string UniqueId, Aabb? Bounds);

    private readonly SceneRequest _question;
    private readonly EvidenceBasis _basis;
    private readonly IReadOnlyList<Member> _members;
    private readonly Dictionary<Placement, int> _remaining;
    private int _next;

    internal SceneAcquisitionCursor(SceneRequest request, EvidenceBasis basis, List<Member> context,
        SceneFocusIndex focus, Aabb? crop) {
        this._question = request;
        this._basis = basis;
        this._members = request.ContextRepresentation == SceneContextRepresentation.Overview ? context
            : IncrementalAcquisitionPlanner.OrderCandidates(context, focus, crop,
                static m => m.Bounds!.Value, static _ => false, static m => m.Source, static m => m.ElementId);
        this._remaining = basis.Sources.ToDictionary(s => s.Placement, _ => 0);
        foreach (var member in context) this._remaining[member.Placement]++;
    }

    internal int Remaining => this._members.Count - this._next;
    internal int RemainingAt(Placement placement) => this._remaining[placement];
    internal IEnumerable<Member> Pending => this._members.Skip(this._next);

    internal void RequireSameRead(SceneRequest request, EvidenceBasis now) {
        var before = this._question;
        if (before with {
                ElementIds = request.ElementIds, UniqueIds = request.UniqueIds, LinkedFocus = request.LinkedFocus,
                SliceMaxElements = request.SliceMaxElements, SliceMaxMilliseconds = request.SliceMaxMilliseconds,
                Resume = request.Resume, YieldOnLimit = request.YieldOnLimit, Region = request.Region
            } != request
            || !(before.ElementIds ?? []).SequenceEqual(request.ElementIds ?? [])
            || !(before.UniqueIds ?? []).SequenceEqual(request.UniqueIds ?? [])
            || !(before.LinkedFocus ?? []).SequenceEqual(request.LinkedFocus ?? [])
            || before.Region?.Kind != request.Region?.Kind || before.Region?.UniqueId != request.Region?.UniqueId
            || !(before.Region?.Box ?? []).SequenceEqual(request.Region?.Box ?? [])
            || now.HostDocumentKey != this._basis.HostDocumentKey || now.Fence != this._basis.Fence
            || now.Revision != this._basis.Revision
            || !SourceObservations.HasBasis(now.Sources, now.HostDocumentKey, now.Revision, now.Fence)
            || !SourceObservations.SameSources(this._basis.Sources, now.Sources))
            throw new InvalidOperationException("The scene request or its sources changed. Start a new capture.");
    }

    internal Member Next(CancellationToken cancellation) {
        cancellation.ThrowIfCancellationRequested();
        var member = this._members[this._next++];
        this._remaining[member.Placement]--;
        return member;
    }
}
