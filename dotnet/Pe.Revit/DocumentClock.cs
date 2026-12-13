using Pe.Revit.Loader.Documents;
using Pe.Revit.Tasks;

namespace Pe.Revit;

/// <summary>
///     Single monotonic change clock per open Revit document, driven by <see cref="IDocumentTracker" />.
///     Records bounded per-sequence changed element IDs (and explicit uncertainty epochs on empty
///     rollback deltas or overflow) plus unsaved session-touched IDs so caches never misread Revit's
///     second-unsaved-edit <c>VersionGuid</c> stability trap.
///     Note: document identity belongs to the SDK; this lives in <c>Pe.Revit</c> so Space, DocShadow,
///     and sync digests share one clock immediately without forcing a machine-wide SDK bootstrap bump,
///     and can be promoted upstream into <c>IDocumentTracker</c> once proven.
/// </summary>
public static class DocumentClock {
    /// <summary>Bounded delta history retained per open document before falling back to full invalidation.</summary>
    public const int MaxHistoryEntries = 256;
    /// <summary>Maximum changed IDs retained in a single event; larger deltas advance the uncertainty sequence.</summary>
    public const int MaxDeltaIds = 1024;

    private static readonly object Sync = new();
    private static readonly Dictionary<string, DocState> States = new(StringComparer.OrdinalIgnoreCase);

    public readonly record struct ChangeDelta(
        long Seq,
        bool Uncertain,
        IReadOnlyCollection<long> ChangedIds
    );

    public readonly record struct QueryResult(
        long CurrentSeq,
        bool FullInvalidation,
        IReadOnlyCollection<long> ChangedIds
    );

    private sealed class DocState {
        public long Seq;
        public long LastUncertainSeq;
        public long LastSaveSeq;
        public readonly Queue<ChangeDelta> History = new();
        public readonly HashSet<long> UnsavedTouchedIds = [];
    }

    /// <summary>Wires the clock once to the SDK document tracker alongside Space and DocShadow.</summary>
    public static void Wire(IDocumentTracker documents) {
        documents.Changed += (tracked, e) => {
            var doc = tracked.Resolve();
            var key = PeDocumentIdentity.KeyOf(doc).Value;
            var added = e.GetAddedElementIds();
            var modified = e.GetModifiedElementIds();
            var deleted = e.GetDeletedElementIds();
            var total = added.Count + modified.Count + deleted.Count;
            if (total == 0) {
                RecordChange(key, Array.Empty<long>());
                return;
            }
            if (total > MaxDeltaIds) {
                RecordOversizedChange(key);
                return;
            }
            var ids = new long[total];
            var i = 0;
            foreach (var id in added) ids[i++] = id.Value();
            foreach (var id in modified) ids[i++] = id.Value();
            foreach (var id in deleted) ids[i++] = id.Value();
            RecordChange(key, ids);
        };
        documents.Saved += (tracked, _) => RecordSave(tracked.Key.Value);
        documents.Closed += key => RecordClose(key.Value);
        documents.KeyChanged += (tracked, oldKey) => RecordRename(oldKey.Value, tracked.Key.Value);
    }

    public static long Seq(Document document) => Seq(PeDocumentIdentity.KeyOf(document).Value);

    public static long Seq(string documentKey) {
        lock (Sync) return State(documentKey).Seq;
    }

    public static long LastUncertainSeq(string documentKey) {
        lock (Sync) return State(documentKey).LastUncertainSeq;
    }

    /// <summary>
    ///     Returns true if <paramref name="elementId" /> was modified since the last save, or if an
    ///     uncertain change (empty rollback / oversized delta) occurred since the last save.
    ///     Protects against Revit's second-unsaved-edit VersionGuid unchanged footgun.
    /// </summary>
    public static bool IsUnsavedDirty(string documentKey, long elementId) {
        lock (Sync) {
            if (!States.TryGetValue(documentKey, out var state)) return false;
            return state.LastUncertainSeq > state.LastSaveSeq || state.UnsavedTouchedIds.Contains(elementId);
        }
    }

    /// <summary>Returns a snapshot of element IDs touched since the last save (empty if none).</summary>
    public static (bool UncertainSinceSave, IReadOnlyCollection<long> TouchedIds) UnsavedState(string documentKey) {
        lock (Sync) {
            if (!States.TryGetValue(documentKey, out var state))
                return (false, EmptySet);
            var uncertain = state.LastUncertainSeq > state.LastSaveSeq;
            return (uncertain, state.UnsavedTouchedIds.Count == 0 ? EmptySet : new HashSet<long>(state.UnsavedTouchedIds));
        }
    }

    /// <summary>
    ///     Returns all element IDs changed strictly after <paramref name="sinceSeq" />.
    ///     Sets <c>FullInvalidation = true</c> whenever <paramref name="sinceSeq" /> predates retained history,
    ///     exceeds current sequence (e.g. after close/reopen), or crosses an uncertain event (empty rollback / overflow).
    /// </summary>
    public static QueryResult ChangedSince(string documentKey, long sinceSeq) {
        lock (Sync) {
            if (!States.TryGetValue(documentKey, out var state))
                return sinceSeq == 0 ? new(0, false, EmptySet) : new(0, true, EmptySet);
            if (sinceSeq == state.Seq)
                return new(state.Seq, false, EmptySet);
            if (sinceSeq < 0 || sinceSeq > state.Seq || state.LastUncertainSeq > sinceSeq)
                return new(state.Seq, true, EmptySet);
            if (state.History.Count == 0 || state.History.Peek().Seq > sinceSeq + 1)
                return new(state.Seq, true, EmptySet);

            var changed = new HashSet<long>();
            foreach (var entry in state.History) {
                if (entry.Seq <= sinceSeq) continue;
                if (entry.Uncertain) return new(state.Seq, true, EmptySet);
                foreach (var id in entry.ChangedIds) changed.Add(id);
            }
            return new(state.Seq, false, changed);
        }
    }

    /// <summary>Pure deterministic entry point for recording a change delta (empty => uncertain rollback).</summary>
    public static long RecordChange(string documentKey, IReadOnlyCollection<long> changedIds) {
        lock (Sync) {
            var state = State(documentKey);
            state.Seq++;
            var uncertain = changedIds.Count == 0 || changedIds.Count > MaxDeltaIds;
            if (uncertain) {
                state.LastUncertainSeq = state.Seq;
                Enqueue(state, new ChangeDelta(state.Seq, true, Array.Empty<long>()));
            } else {
                var copy = changedIds is long[] arr ? arr : changedIds.ToArray();
                foreach (var id in copy) state.UnsavedTouchedIds.Add(id);
                Enqueue(state, new ChangeDelta(state.Seq, false, copy));
            }
            return state.Seq;
        }
    }

    public static long RecordOversizedChange(string documentKey) {
        lock (Sync) {
            var state = State(documentKey);
            state.Seq++;
            state.LastUncertainSeq = state.Seq;
            Enqueue(state, new ChangeDelta(state.Seq, true, Array.Empty<long>()));
            return state.Seq;
        }
    }

    public static void RecordSave(string documentKey) {
        lock (Sync) {
            var state = State(documentKey);
            state.LastSaveSeq = state.Seq;
            state.UnsavedTouchedIds.Clear();
        }
    }

    public static void RecordClose(string documentKey) {
        lock (Sync) States.Remove(documentKey);
    }

    public static void RecordRename(string oldKey, string newKey) {
        if (string.Equals(oldKey, newKey, StringComparison.OrdinalIgnoreCase)) return;
        lock (Sync) {
            if (States.TryGetValue(oldKey, out var state) && States.Remove(oldKey))
                States[newKey] = state;
        }
    }

    internal static void ResetForTests() {
        lock (Sync) States.Clear();
    }

    private static void Enqueue(DocState state, ChangeDelta delta) {
        state.History.Enqueue(delta);
        while (state.History.Count > MaxHistoryEntries) state.History.Dequeue();
    }

    private static DocState State(string key) {
        if (!States.TryGetValue(key, out var state)) States[key] = state = new DocState();
        return state;
    }

    private static readonly IReadOnlyCollection<long> EmptySet = Array.Empty<long>();
}
