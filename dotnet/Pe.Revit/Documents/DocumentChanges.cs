using Pe.Revit.Loader.Documents;
using System.Runtime.CompilerServices;

namespace Pe.Revit.Documents;

/// <summary>
///     The one order of admitted native edits, per opening (ADR 0060). The SDK tracker names an opening by its OpenId:
///     it survives first save and Save As, and a reopen gets a new one. This owner is the only product subscriber to a
///     tracker's <c>Changed</c> for caches: it stamps each admitted change once, before any observer can fail, then
///     hands one plain copy to every observer synchronously on the API turn.
///     <para>
///         A sequence value comes from one process-wide counter, so it names one opening at one point in its edit
///         order: a reopen or a rekey can never present a value an earlier opening already showed. An empty delta
///         (a group rollback that restores geometry with no ids) still advances it.
///     </para>
///     <para>
///         Per-opening product state hangs on <see cref="Opening.Slot{T}" />, so it follows Save As and leaves with the
///         close without any key map, rekey move or collision rule. Parameter Links, the raw operation monitor, script
///         save holds and sync completion status keep their own subscriptions: they are feature reactions, not caches.
///     </para>
/// </summary>
public static class DocumentChanges {
    private static readonly object Sync = new();
    private static readonly Dictionary<string, Opening> Openings = new(StringComparer.Ordinal);
    private static readonly ConditionalWeakTable<IDocumentTracker, List<Action<TrackedDocument, Change>>> Feeds = new();
    private static long _next;

    /// <summary>Feed this tracker's admitted changes into the order. Idempotent per tracker.</summary>
    public static void Wire(IDocumentTracker documents) => _ = FeedOf(documents);

    /// <summary>Run <paramref name="observer" /> synchronously for every change this tracker admits, after it is stamped.</summary>
    public static void Observe(IDocumentTracker documents, Action<TrackedDocument, Change> observer) {
        var feed = FeedOf(documents);
        lock (feed) feed.Add(observer);
    }

    /// <summary>API thread only. The current sequence of <paramref name="document" />'s opening. A document the SDK
    ///     cannot name gets a value no other read will ever see, so nothing can reuse against it.</summary>
    public static long Sequence(Document document) {
        var opening = Of(document);
        if (opening is null) return Interlocked.Increment(ref _next);
        lock (Sync) return opening.Sequence;
    }

    /// <summary>API thread only. This opening's record, minted on first sight; null when the SDK cannot name it.</summary>
    public static Opening? Of(Document document) {
        // Space reads this per tessellated element: a known opening costs one SDK lookup, as KeyOf did before.
        if (!PeDocumentIdentity.TryGetOpenId(document, out var openId)) return null;
        lock (Sync)
            if (Openings.TryGetValue(openId, out var known)) return known;
        return PeDocumentIdentity.TryGetKey(document, out var key) ? Mint(openId, key.Value) : null;
    }

    private static Opening Mint(string openId, string key) {
        lock (Sync) {
            if (!Openings.TryGetValue(openId, out var opening))
                Openings[openId] = opening = new Opening(openId, key, Interlocked.Increment(ref _next));
            return opening;
        }
    }

    private static List<Action<TrackedDocument, Change>> FeedOf(IDocumentTracker documents) {
        List<Action<TrackedDocument, Change>> feed;
        lock (Sync) {
            if (Feeds.TryGetValue(documents, out var existing)) return existing;
            Feeds.Add(documents, feed = []);
        }
        documents.Changed += (tracked, e) => {
            // Stamp first: an observer that throws below must not leave the old sequence current.
            var opening = Mint(tracked.OpenId, tracked.Key.Value);
            long sequence;
            lock (Sync) sequence = opening.Sequence = Interlocked.Increment(ref _next);
            var change = new Change(opening, tracked.Key.Value, sequence,
                e.GetAddedElementIds().Select(id => id.Value()).ToArray(),
                e.GetModifiedElementIds().Select(id => id.Value()).ToArray(),
                e.GetDeletedElementIds().Select(id => id.Value()).ToArray(),
                e.GetTransactionNames().ToArray());
            Action<TrackedDocument, Change>[] observers;
            lock (feed) observers = feed.ToArray();
            List<Exception>? failures = null;
            foreach (var observer in observers) {
                try { observer(tracked, change); } catch (Exception error) { (failures ??= []).Add(error); }
            }
            if (failures is not null) throw new AggregateException("A document change observer failed.", failures);
        };
        documents.Closed += key => {
            lock (Sync)
                foreach (var openId in Openings.Where(pair => pair.Value.Key == key.Value).Select(pair => pair.Key).ToList())
                    _ = Openings.Remove(openId);
        };
        documents.KeyChanged += (tracked, _) => {
            // Same opening, new address: its sequence and slots stay; only close eviction needs the new key.
            lock (Sync)
                if (Openings.TryGetValue(tracked.OpenId, out var opening)) opening.Key = tracked.Key.Value;
        };
        return feed;
    }

    /// <summary>One open lifetime of one document. Holds its sequence and its product-owned per-opening state.</summary>
    public sealed class Opening {
        private readonly Dictionary<Type, object> _slots = [];

        internal Opening(string openId, string key, long sequence) {
            this.OpenId = openId; this.Key = key; this.Sequence = sequence;
        }

        public string OpenId { get; }
        /// <summary>The exact SDK key this opening holds now; it moves on first save and Save As.</summary>
        public string Key { get; internal set; }
        internal long Sequence { get; set; }

        /// <summary>One value per type for this opening, created on first use and dropped with the close.</summary>
        public T Slot<T>(Func<T> create) where T : class {
            lock (this._slots) {
                if (this._slots.TryGetValue(typeof(T), out var value)) return (T)value;
                var created = create();
                this._slots[typeof(T)] = created;
                return created;
            }
        }

        /// <summary>The existing value, without creating one.</summary>
        public T? Find<T>() where T : class {
            lock (this._slots) return this._slots.TryGetValue(typeof(T), out var value) ? (T)value : null;
        }
    }

    /// <summary>One admitted change, copied to plain values on the API turn.</summary>
    public sealed record Change(Opening Opening, string DocumentKey, long Sequence,
        IReadOnlyList<long> Added, IReadOnlyList<long> Modified, IReadOnlyList<long> Deleted,
        IReadOnlyList<string> TransactionNames);
}
