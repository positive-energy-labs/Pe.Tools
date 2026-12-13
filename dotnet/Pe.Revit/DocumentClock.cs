using System.Runtime.CompilerServices;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Tasks;

namespace Pe.Revit;

/// <summary>Single-source change event payload raised by <see cref="DocumentClock.DocumentChanged" />.</summary>
public readonly record struct DocumentClockChange(
    string DocumentKey,
    long Seq,
    bool Uncertain,
    IReadOnlyCollection<long> ChangedIds,
    IReadOnlyCollection<string> TransactionNames
) {
    /// <summary>Total added + modified + deleted ID count reported by Revit (0 on empty rollback; exceeds <see cref="DocumentClock.MaxDeltaIds" /> on overflow).</summary>
    public int TotalReportedIds { get; init; }
}

/// <summary>
///     Single monotonic change clock and change-event fan-out per open Revit document, driven once by
///     <see cref="IDocumentTracker" />. Extracts Revit's added/modified/deleted element IDs and transaction names
///     once per transaction, records bounded per-sequence changed element IDs (plus explicit uncertainty epochs on
///     empty rollback deltas or overflow) and unsaved session-touched IDs so caches never misread Revit's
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
    private static readonly ConditionalWeakTable<IDocumentTracker, object> WiredTrackers = new();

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

    /// <summary>Raised synchronously after each recorded document change (outside the internal clock lock).</summary>
    public static event Action<DocumentClockChange>? DocumentChanged;

    /// <summary>Raised synchronously after a document save boundary is recorded, with the new <c>LastSaveSeq</c>.</summary>
    public static event Action<string, long>? DocumentSaved;

    /// <summary>Raised synchronously after a document close clears its clock state.</summary>
    public static event Action<string>? DocumentClosed;

    /// <summary>Raised synchronously after a document key changes (first save / SaveAs).</summary>
    public static event Action<string, string>? DocumentRenamed;

    private sealed class DocState {
        public long Seq;
        public long LastUncertainSeq;
        public long LastSaveSeq;
        public readonly Queue<ChangeDelta> History = new();
        public readonly HashSet<long> UnsavedTouchedIds = [];
    }

    /// <summary>
    ///     Wires the clock idempotently per <see cref="IDocumentTracker" /> instance.
    ///     Calling from AppCore, SpaceWorld, DocumentCacheMaintenance, SyncDigestStore, or proof tests never double-wires.
    /// </summary>
    public static void Wire(IDocumentTracker documents) {
        if (documents is null) throw new ArgumentNullException(nameof(documents));
        if (!TryClaimOnce(WiredTrackers, documents)) return;

        documents.Changed += (tracked, e) => {
            var doc = tracked.Resolve();
            var key = PeDocumentIdentity.KeyOf(doc).Value;
            var added = e.GetAddedElementIds();
            var modified = e.GetModifiedElementIds();
            var deleted = e.GetDeletedElementIds();
            var rawTxNames = e.GetTransactionNames();
            var txNames = rawTxNames.Count == 0 ? EmptyStrings : rawTxNames.ToArray();
            var total = added.Count + modified.Count + deleted.Count;
            if (total == 0) {
                RecordChange(key, EmptySet, txNames);
                return;
            }
            if (total > MaxDeltaIds) {
                RecordOversizedChange(key, txNames, total);
                return;
            }
            var ids = new long[total];
            var i = 0;
            foreach (var id in added) ids[i++] = id.Value();
            foreach (var id in modified) ids[i++] = id.Value();
            foreach (var id in deleted) ids[i++] = id.Value();
            RecordChange(key, ids, txNames);
        };
        documents.Saved += (tracked, _) => RecordSave(tracked.Key.Value);
        documents.Closed += key => RecordClose(key.Value);
        documents.KeyChanged += (tracked, oldKey) => RecordRename(oldKey.Value, tracked.Key.Value);
    }

    internal static bool TryClaimOnce<TKey>(ConditionalWeakTable<TKey, object> table, TKey key) where TKey : class {
        lock (Sync) {
            if (table.TryGetValue(key, out _)) return false;
            table.Add(key, new object());
            return true;
        }
    }

    public static long Seq(Document document) => Seq(PeDocumentIdentity.KeyOf(document).Value);

    public static long Seq(string documentKey) {
        lock (Sync) return States.TryGetValue(documentKey, out var state) ? state.Seq : 0;
    }

    public static long LastSaveSeq(Document document) => LastSaveSeq(PeDocumentIdentity.KeyOf(document).Value);

    public static long LastSaveSeq(string documentKey) {
        lock (Sync) return States.TryGetValue(documentKey, out var state) ? state.LastSaveSeq : 0;
    }

    public static long LastUncertainSeq(string documentKey) {
        lock (Sync) return States.TryGetValue(documentKey, out var state) ? state.LastUncertainSeq : 0;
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
    public static long RecordChange(
        string documentKey,
        IReadOnlyCollection<long> changedIds,
        IReadOnlyCollection<string>? transactionNames = null
    ) {
        var txNames = CopyTransactionNames(transactionNames);
        DocumentClockChange change;
        lock (Sync) {
            var state = State(documentKey);
            state.Seq++;
            var uncertain = changedIds.Count == 0 || changedIds.Count > MaxDeltaIds;
            if (uncertain) {
                state.LastUncertainSeq = state.Seq;
                Enqueue(state, new ChangeDelta(state.Seq, true, Array.Empty<long>()));
                change = new DocumentClockChange(documentKey, state.Seq, true, EmptySet, txNames) {
                    TotalReportedIds = changedIds.Count
                };
            } else {
                var copy = changedIds is long[] arr ? arr : changedIds.ToArray();
                foreach (var id in copy) state.UnsavedTouchedIds.Add(id);
                Enqueue(state, new ChangeDelta(state.Seq, false, copy));
                change = new DocumentClockChange(documentKey, state.Seq, false, copy, txNames) {
                    TotalReportedIds = copy.Length
                };
            }
        }
        DocumentChanged?.Invoke(change);
        return change.Seq;
    }

    public static long RecordOversizedChange(
        string documentKey,
        IReadOnlyCollection<string>? transactionNames = null,
        int reportedIdCount = MaxDeltaIds + 1
    ) {
        var txNames = CopyTransactionNames(transactionNames);
        var totalReported = reportedIdCount > MaxDeltaIds ? reportedIdCount : MaxDeltaIds + 1;
        DocumentClockChange change;
        lock (Sync) {
            var state = State(documentKey);
            state.Seq++;
            state.LastUncertainSeq = state.Seq;
            Enqueue(state, new ChangeDelta(state.Seq, true, Array.Empty<long>()));
            change = new DocumentClockChange(documentKey, state.Seq, true, EmptySet, txNames) {
                TotalReportedIds = totalReported
            };
        }
        DocumentChanged?.Invoke(change);
        return change.Seq;
    }

    public static void RecordSave(string documentKey) {
        long saveSeq;
        lock (Sync) {
            var state = State(documentKey);
            state.LastSaveSeq = state.Seq;
            state.UnsavedTouchedIds.Clear();
            saveSeq = state.LastSaveSeq;
        }
        DocumentSaved?.Invoke(documentKey, saveSeq);
    }

    public static void RecordClose(string documentKey) {
        lock (Sync) States.Remove(documentKey);
        DocumentClosed?.Invoke(documentKey);
    }

    public static void RecordRename(string oldKey, string newKey) {
        if (string.Equals(oldKey, newKey, StringComparison.OrdinalIgnoreCase)) return;
        lock (Sync) {
            if (States.TryGetValue(oldKey, out var state) && States.Remove(oldKey))
                States[newKey] = state;
        }
        DocumentRenamed?.Invoke(oldKey, newKey);
    }

    internal static void ResetForTests() {
        lock (Sync) States.Clear();
    }

    private static IReadOnlyCollection<string> CopyTransactionNames(IReadOnlyCollection<string>? transactionNames) {
        if (transactionNames is null || transactionNames.Count == 0) return EmptyStrings;
        return transactionNames is string[] arr ? arr : transactionNames.ToArray();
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
    private static readonly IReadOnlyCollection<string> EmptyStrings = Array.Empty<string>();
}
