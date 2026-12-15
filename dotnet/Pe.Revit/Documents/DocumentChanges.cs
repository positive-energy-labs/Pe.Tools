using Pe.Revit.Loader.Documents;
using Autodesk.Revit.DB.Events;
using Serilog;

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
    private static Subscription? _active;
    private static long _next;

    /// <summary>AppCore owns the only change source from startup through shutdown.</summary>
    public static Subscription Wire(IDocumentTracker documents) => new(documents);

    /// <summary>API thread only. Without observation or SDK identity, no two reads share a basis.</summary>
    public static long Sequence(Document document) {
        lock (Sync) return Of(document)?.Sequence ?? Interlocked.Increment(ref _next);
    }

    public static Opening? Of(Document document) {
        lock (Sync) {
            if (_active is null || !PeDocumentIdentity.TryGetOpenId(document, out var id)) return null;
            return _active?.Lookup(id);
        }
    }

    // Tests borrow the API turn from the running payload. Keep its handlers in place, but discard
    // every opening before the first unobserved edit. Only the original, still-live owner can resume.
    internal static IDisposable SuspendForTest() {
        return Subscription.PauseActive();
    }

    public sealed class Subscription : IDisposable {
        private readonly IDocumentTracker _documents;
        private readonly Dictionary<string, Opening> _openings = new(StringComparer.Ordinal);
        private readonly List<Registration> _observers = [];
        private bool _disposed;

        internal Subscription(IDocumentTracker documents) {
            lock (Sync) {
                if (_active is not null) throw new InvalidOperationException("Document changes already wired.");
                this._documents = documents;
                try {
                    documents.Changed += this.OnChanged;
                    documents.Closed += this.OnClosed;
                    documents.KeyChanged += this.OnKeyChanged;
                    _active = this;
                } catch {
                    this.Dispose();
                    throw;
                }
            }
        }

        public bool IsActiveFor(IDocumentTracker documents) {
            lock (Sync) return ReferenceEquals(_active, this) && ReferenceEquals(documents, this._documents);
        }

        /// <summary>Each registration owns its callback and any companion event handlers until either is disposed.</summary>
        public IDisposable Observe(Action<TrackedDocument, Change> observer, Action? detach = null) {
            lock (Sync) {
                if (this._disposed) throw new ObjectDisposedException(nameof(Subscription));
                var registration = new Registration(this, observer, detach);
                this._observers.Add(registration);
                return registration;
            }
        }

        private sealed class Registration(Subscription owner, Action<TrackedDocument, Change> observer, Action? detach) : IDisposable {
            public void Deliver(TrackedDocument tracked, Change change) {
                lock (Sync)
                    if (_active != owner || !owner._observers.Contains(this)) return;
                observer(tracked, change);
            }

            public void Dispose() {
                lock (Sync)
                    if (owner._observers.Remove(this)) detach?.Invoke();
            }
        }

        public void Dispose() {
            lock (Sync) {
                if (this._disposed) return;
                this._disposed = true;
                if (_active == this) _active = null;
                this._openings.Clear();
                this._documents.Changed -= this.OnChanged;
                this._documents.Closed -= this.OnClosed;
                this._documents.KeyChanged -= this.OnKeyChanged;
                foreach (var observer in this._observers.ToArray()) {
                    try { observer.Dispose(); }
                    catch (Exception error) { Log.Warning(error, "Failed to detach document observer"); }
                }
            }
        }

        internal static IDisposable PauseActive() {
            lock (Sync) {
                var current = _active ?? throw new InvalidOperationException("No running payload.");
                current._openings.Clear();
                _active = null;
                return new Resume(current);
            }
        }

        // A subscription still active here was wired during the pause and leaked by its test. Dispose it and
        // restore the original before failing that test, so later tests never read a tracker Revit does not feed.
        private sealed class Resume(Subscription paused) : IDisposable {
            private bool _done;
            public void Dispose() {
                Subscription? leaked;
                lock (Sync) {
                    if (this._done || paused._disposed) return;
                    leaked = _active;
                    try { leaked?.Dispose(); }
                    finally {
                        _active = paused;
                        this._done = true;
                    }
                }
                if (leaked is not null) throw new InvalidOperationException("Dispose the test subscription before resuming.");
            }
        }

        internal Opening? Lookup(string id) {
            if (_active != this) return null;
            // Space calls this per element. The SDK can already name a link or background family
            // before our payload tracker admits it, so never scan the payload roster here.
            if (this._openings.TryGetValue(id, out var known)) return known;
            if (!PeDocumentIdentity.TryGetKey(id, out var key)) return null;
            this.Evict(null);
            return this._openings[id] = new Opening(id, key, Interlocked.Increment(ref _next));
        }

        // A payload close can precede the bridge census. Sweep again on the next mint or edit.
        // A delayed close at a reused key must never drop the new opening's pending sync record.
        private void Evict(string? closedKey) {
            var authority = PeDocumentIdentity.KeysAvailable;
            foreach (var pair in this._openings.Where(p => authority
                ? !PeDocumentIdentity.TryGetKey(p.Key, out _)
                : p.Value.Key == closedKey).ToArray())
                this._openings.Remove(pair.Key);
        }

        private void OnClosed(DocumentKey key) {
            lock (Sync)
                if (_active == this) this.Evict(key.Value);
        }

        private void OnKeyChanged(TrackedDocument tracked, DocumentKey previous) {
            lock (Sync)
                if (_active == this && this._openings.TryGetValue(tracked.OpenId, out var opening))
                    opening.Key = tracked.Key.Value;
        }

        private void OnChanged(TrackedDocument tracked, DocumentChangedEventArgs e) {
            Opening opening;
            long sequence;
            Registration[] observers;
            lock (Sync) {
                if (_active != this) return;
                this.Evict(null);
                sequence = Interlocked.Increment(ref _next);
                if (!this._openings.TryGetValue(tracked.OpenId, out opening!))
                    this._openings[tracked.OpenId] = opening = new Opening(tracked.OpenId, tracked.Key.Value, sequence);
                opening.Sequence = sequence;
                observers = this._observers.ToArray();
            }

            Change change;
            try {
                change = new Change(opening, tracked.Key.Value, sequence,
                    e.GetAddedElementIds().Select(id => id.Value()).ToArray(),
                    e.GetModifiedElementIds().Select(id => id.Value()).ToArray(),
                    e.GetDeletedElementIds().Select(id => id.Value()).ToArray(),
                    e.GetTransactionNames().ToArray());
            } catch (Exception error) {
                Log.Warning(error, "Could not copy document change {Sequence}", sequence);
                change = new Change(opening, tracked.Key.Value, sequence, [], [], [], [], Lost: true);
            }
            // The SDK invokes Changed as one multicast delegate. Never interrupt later subscribers.
            foreach (var observer in observers) {
                try { observer.Deliver(tracked, change); }
                catch (Exception error) { Log.Warning(error, "Observer failed for document change {Sequence}", sequence); }
            }
        }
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
        IReadOnlyList<string> TransactionNames, bool Lost = false);
}
