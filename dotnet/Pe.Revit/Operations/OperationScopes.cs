using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Events;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Tasks;
using Pe.Revit.Loader.Documents;

namespace Pe.Revit.Operations;

// A handler's effect is the scope type in its signature. No scope parameter = Read.
// Signature rule (OpRegistry.Define): (request[, document][, scope][, CancellationToken]).
// The runner (Pe.Revit.Global OpRunner) hands the scope in and reads it back with the change monitor to state
// what the call touched. Only the scope the runner supplied contributes scope facts to that verdict.

/// <summary>What a temporary change sets on a view; named on the answer when its undo does not hold.</summary>
[Flags]
public enum ViewTemporary { Crop = 1, ScopeBox = 2, AnnotationCrop = 4, SheetFilter = 8, Phase = 16, PhaseFilter = 32 }

public static class ViewTemporaryCodes {
    /// <summary>The wire codes of `Touched.restoreFailed.views[].left`: crop, scopeBox, annotationCrop, sheetFilter, phase, phaseFilter.</summary>
    public static List<string> Codes(this ViewTemporary what) =>
        Enum.GetValues(typeof(ViewTemporary)).Cast<ViewTemporary>().Where(flag => what.HasFlag(flag))
            .Select(flag => char.ToLowerInvariant(flag.ToString()[0]) + flag.ToString().Substring(1)).ToList();
}

/// <summary>One temporary change a <see cref="SessionWrite" /> made, and whether its undo committed.</summary>
public sealed record ScopeRestore(string DocumentKey, string UniqueId, long ViewId, ViewTemporary What, bool Held);

/// <summary>
///     What a scope did, as plain facts with no Revit type in them, so the runner's statement of `touched` is
///     tested without Revit. <see cref="Own" /> holds the names of the set and undo transactions of the scope's
///     temporaries: expected commits, not writes.
/// </summary>
public sealed record ScopeFacts(bool Used, IReadOnlyCollection<string> Own, IReadOnlyList<ScopeRestore> Restores,
    bool Undiscarded = false) {
    public static readonly ScopeFacts None = new(false, [], []);
}

/// <summary>What the runner hands a handler, whatever its effect. <see cref="Document" /> is null for an op that needs none.</summary>
public abstract class OperationScope(Document? document) {
    private readonly List<Document> _discarding = [];
    protected Document Document => document
        ?? throw new InvalidOperationException("This operation has no document, so its scope cannot open a transaction.");

    /// <summary>True once the handler asked the scope for anything.</summary>
    public bool Used { get; protected set; }
    /// <summary>Names of the set and undo transactions of the scope's temporaries: expected commits, not writes.</summary>
    public HashSet<string> Own { get; } = new(StringComparer.Ordinal);
    public List<ScopeRestore> Restores { get; } = [];
    /// <summary>A rollback that did not roll back, or a disposable document still open when the handler returned.</summary>
    protected bool RollbackFailed { get; set; }
    protected List<Document> Disposables { get; } = [];
    protected bool IsOpDocument(Document other) => document is not null && document.Equals(other);
    /// <summary>True when <paramref name="changed" /> is the op's own document; false once that document is closed.</summary>
    public bool IsFor(Document changed) => document is { IsValidObject: true } && document.Equals(changed);
    public ScopeFacts Facts() => new(this.Used, this.Own.ToList(), this.Restores.ToList(),
        this.RollbackFailed || this.Disposables.Any(owned => owned.IsValidObject));
    /// <summary>
    ///     True while the scope is discarding what is committed in <paramref name="changed" />. Read by the change
    ///     monitor on the API thread. Compared with Document.Equals: Revit hands each event its own wrapper, so
    ///     ReferenceEquals is always false (spike A fact 4, fresh Revit 2025, spike/kernel2-a 55cfb68c).
    /// </summary>
    public bool Discards(Document? changed) => changed is not null && this._discarding.Any(document => document.Equals(changed));

    protected T Discarding<T>(Document document, Func<T> work) {
        this.Used = true;
        this._discarding.Add(document);
        try { return work(); } finally { _ = this._discarding.Remove(document); }
    }

    /// <summary>Marks a discard interval only. The caller owns rollback and must report any failure.</summary>
    internal T DiscardingInternal<T>(Document document, Func<T> work) => this.Discarding(document, work);

    internal void MarkRollbackFailed() => this.RollbackFailed = true;
}

public sealed class TransactRead(Document? document) : OperationScope(document) {
    /// <summary>Run in a rollback group. Check Facts().Undiscarded before claiming restoration.
    /// Cleanup failures preserve the result (or the original exception) so callers can report residue.</summary>
    public T Run<T>(string name, Func<T> work) => this.Discarding(this.Document, () =>
        OperationMonitor.Group(this.Document, DocumentSandbox.TransactionNamePrefix + name, work, this));

    /// <summary>
    ///     <paramref name="work" /> may commit only in <paramref name="owned" />, a document the handler opened and
    ///     discards. No transaction is opened here: LoadFamily and EditFamily refuse one. The op's own document is
    ///     never disposable, and the runner reads <paramref name="owned" /> back after the handler returns: if it is
    ///     still open, what was committed in it was not discarded.
    /// </summary>
    public T InDisposable<T>(Document owned, string name, Func<T> work) {
        if (owned is null) throw new ArgumentNullException(nameof(owned));
        if (this.IsOpDocument(owned)) throw new ArgumentException($"'{name}' cannot discard the operation's own document.", nameof(owned));
        this.Disposables.Add(owned);
        return this.Discarding(owned, work);
    }
}

public sealed class SessionWrite(Document? document) : OperationScope(document) {
    private void Commit(string name, Action apply) {
        this.Used = true;
        using var transaction = new Transaction(this.Document, name);
        if (transaction.Start() != TransactionStatus.Started)
            throw new InvalidOperationException($"'{name}' transaction could not start.");
        apply();
        if (transaction.Commit() != TransactionStatus.Committed)
            throw new InvalidOperationException(
                $"'{name}' transaction did not commit (a Revit failure/warning likely rolled it back).");
    }

    /// <summary>Commits one transaction. Views and session state only.</summary>
    public T Commit<T>(string name, Func<T> work) {
        T result = default!;
        this.Commit(name, () => result = work());
        return result;
    }

    /// <summary>
    ///     Sets a temporary change on <paramref name="view" />, uses it, and undoes it, each in its own committed
    ///     transaction ("PE temporary {name}", "PE restore {name}"): a crop write does not render until committed.
    ///     A failed undo never replaces the result. It is recorded for the runner, and <paramref name="whenLeft" />
    ///     lets the result say so too.
    /// </summary>
    public T Temporarily<T>(View view, ViewTemporary what, string name, Action set, Func<T> use, Action undo,
        Func<T, T>? whenLeft = null) {
        // Read before the change: a failed undo can leave the view in a state that cannot be asked.
        var (documentKey, uniqueId, viewId) = (PeDocumentIdentity.KeyOf(this.Document).Value, view.UniqueId, view.Id.Value());
        void Record(bool held) => this.Restores.Add(new ScopeRestore(documentKey, uniqueId, viewId, what, held));
        _ = this.Own.Add($"PE temporary {name}");
        _ = this.Own.Add($"PE restore {name}");
        this.Commit($"PE temporary {name}", set);
        T result;
        try {
            result = use();
        } catch {
            Record(this.TryUndo(name, undo));
            throw;
        }

        var held = this.TryUndo(name, undo);
        Record(held);
        return held || whenLeft is null ? result : whenLeft(result);
    }

    private bool TryUndo(string name, Action undo) {
        try {
            this.Commit($"PE restore {name}", undo);
            return true;
        } catch (Exception exception) {
            Serilog.Log.Warning(exception, "'PE restore {Name}' did not hold; the view keeps its temporary state.", name);
            return false;
        }
    }
}

public sealed class ModelWrite(Document? document) : OperationScope(document) {
    public T Transact<T>(string name, Func<T> work) {
        this.Used = true;
        using var sandbox = DocumentSandbox.BeginCommit(this.Document, name);
        var result = work();
        sandbox.Complete();
        return result;
    }
}

/// <summary>Changes the active view or selection without a transaction.</summary>
public sealed class Navigate(Document? document) : OperationScope(document);

/// <summary>Hands control to Revit. The posted command runs after the operation returns.</summary>
public sealed class Handoff(Document? document) : OperationScope(document) {
    public void Post(Action post) {
        post();
        this.Used = true;
    }
}

/// <summary>One committed change. Contained marks sandbox churn or commits the scope was discarding.</summary>
public sealed record ObservedChange(
    string DocumentTitle, IReadOnlyList<string> Transactions, int Added, int Modified, int Deleted, bool Contained) {
    /// <summary>The commit's element ids. Kept only by a window that named this commit's document in <see cref="OperationMonitor.Watch" />.</summary>
    public ObservedIds? Ids { get; init; }
    public string? DocumentKey { get; init; }
    public string? OpenId { get; init; }
    public (long Mark, string Name)? UndoGroup { get; init; }
    /// <summary>A transaction group that held this commit was rolled back afterwards (<see cref="OperationMonitor.RolledBack" />), so it is not in the document.</summary>
    public bool RolledBack { get; init; }
}

/// <summary>Every element id of one commit, as Revit reported it.</summary>
public sealed record ObservedIds(IReadOnlyList<long> Added, IReadOnlyList<long> Modified, IReadOnlyList<long> Deleted);

/// <summary>
///     The one DocumentChanged subscription for op calls and script runs. Subscribed once per process, in API
///     context, and never removed: Revit refuses event changes outside API context, and an op may finish off it.
///     A call opens a <see cref="Window" /> and closes it from any thread.
/// </summary>
public static class OperationMonitor {
    private static readonly object Gate = new();
    private static readonly List<Window> Open = [];
    private static Autodesk.Revit.ApplicationServices.Application? _attached;
    private static long _commits;

    /// <summary>A point in the order of the commits Revit reported, for <see cref="RolledBack" />.</summary>
    public static long Mark() { lock (Gate) return _commits; }

    /// <summary>
    ///     Tells every open window that a transaction group on <paramref name="document" /> was rolled back, so no
    ///     commit seen there since <paramref name="mark" /> is in the document. The one who rolled back says so:
    ///     Revit's own TransactionGroupRolledBack event names no element and no commit (fresh Revit 2025, spike
    ///     b4bd4100, 2026-11-18), and a script's own nested group may roll back less than the run.
    /// </summary>
    public static void RolledBack(Document document, long mark) {
        lock (Gate)
            foreach (var window in Open) window.Settle(document, mark, null);
    }

    /// <summary>One explicit group. The monitor can attribute its exact range even inside a larger preview.</summary>
    public static T Group<T>(Document document, string name, Func<T> work, TransactRead? preview = null) {
        TransactionGroup? group = null;
        var started = false;
        var completed = false;
        var mark = Mark();
        Exception? cleanup = null;
        try {
            group = new TransactionGroup(document, name);
            started = group.Start() == TransactionStatus.Started;
            if (!started) throw new InvalidOperationException($"'{name}' transaction group could not start.");
            var value = work();
            if (preview == null) {
                if (group.Assimilate() != TransactionStatus.Committed)
                    throw new InvalidOperationException($"'{name}' transaction group did not commit.");
                started = false;
                lock (Gate)
                    foreach (var window in Open) window.Settle(document, mark, name);
            }
            completed = true;
            return value;
        } catch when (!started) {
            preview?.MarkRollbackFailed();
            throw;
        } finally {
            if (started) {
                try {
                    if (group!.RollBack() != TransactionStatus.RolledBack)
                        throw new InvalidOperationException($"'{name}' rollback was not confirmed.");
                    RolledBack(document, mark);
                } catch (Exception ex) { cleanup = ex; }
            }
            try { group?.Dispose(); } catch (Exception ex) { cleanup ??= ex; }
            if (cleanup != null) {
                preview?.MarkRollbackFailed();
                lock (Gate)
                    foreach (var window in Open)
                        if (!document.IsValidObject || window.Owns(document)) window.RecoveryUncertain = true;
                Serilog.Log.Error(cleanup, "Failed to settle transaction group {Name}", name);
                // A TransactRead caller needs its result and failed scope to report an incident.
                // Never mask a body exception. An explicit assimilating group has no scope to read.
                if (completed && preview == null) throw new InvalidOperationException($"'{name}' recovery is uncertain.", cleanup);
            }
        }
    }

    public static void Attach(Autodesk.Revit.ApplicationServices.Application application) {
        lock (Gate) {
            if (_attached != null) return;
            application.DocumentChanged += OnDocumentChanged;
            _attached = application;
        }
    }

    /// <summary>
    ///     Starts collecting changes. <paramref name="scope" /> is the call's scope, null for a Read. A window given
    ///     <paramref name="idsOf" /> also keeps the element ids of every commit in that document; an op call keeps counts only.
    ///     <paramref name="within" /> is the scope of the op this window is opened inside (a script run inside its
    ///     scripting.execute call): that op's window is the same call, so neither marks the other as overlapped.
    /// </summary>
    public static Window Watch(OperationScope? scope = null, Document? idsOf = null, OperationScope? within = null) {
        var window = new Window(scope, idsOf);
        lock (Gate) {
            // Concurrent calls may target the same document. Never assign a shared commit to just one.
            foreach (var other in Open) {
                // Its own op's window: no second call, but what that op already overlapped may be in this one too.
                if (within is not null && ReferenceEquals(other.Scope, within)) {
                    window.Overlapped |= other.Overlapped;
                    continue;
                }
                window.Overlapped = true;
                other.Overlapped = true;
            }
            Open.Add(window);
        }
        return window;
    }

    // A script preview can edit another open document. Only the target opening is temporary.
    // Observers run on the API thread and must invalidate or re-read if recovery is uncertain.
    internal static Window? PreviewOf(string openId) {
        lock (Gate) return Open.FirstOrDefault(window => window.PreviewOpenId == openId);
    }

    private static void OnDocumentChanged(object? sender, DocumentChangedEventArgs args) {
        lock (Gate) if (Open.Count == 0) return;
        var document = args.GetDocument();
        var openId = document != null && PeDocumentIdentity.TryGetOpenId(document, out var id) ? id : null;
        // A raw group rollback carries neither a range nor element ids. A known group's
        // RolledBack notification supplies its exact range after RollBack returns.
        if (args.Operation == UndoOperation.TransactionGroupRolledBack) {
            lock (Gate) {
                var order = ++_commits;
                foreach (var window in Open)
                    window.NoteRollback(order, document != null && window.Owns(document), openId);
            }
            return;
        }
        int added = args.GetAddedElementIds().Count, modified = args.GetModifiedElementIds().Count,
            deleted = args.GetDeletedElementIds().Count;
        if (added == 0 && modified == 0 && deleted == 0) return;
        var names = args.GetTransactionNames().ToList();
        var sandbox = DocumentSandbox.RollbackScopeActive || DocumentSandbox.IsSandboxTransaction(names);
        var title = document?.Title ?? "<unknown>";
        var key = PeDocumentIdentity.TryGetKey(openId, out var identity) ? identity : null;
        ObservedIds? ids = null;
        static List<long> Values(ICollection<ElementId> elementIds) => elementIds.Select(id => id.Value()).ToList();
        lock (Gate) {
            var order = ++_commits;
            foreach (var window in Open) {
                var discarded = window.Scope?.Discards(document) == true;
                window.Add(order, document is not null && window.Owns(document), new ObservedChange(title, names, added, modified, deleted, sandbox || discarded) {
                    // Document.Equals, never ReferenceEquals: Revit hands each event its own wrapper.
                    Ids = window.IdsOf is { IsValidObject: true } wanted && document is not null && wanted.Equals(document)
                        ? ids ??= new ObservedIds(Values(args.GetAddedElementIds()), Values(args.GetModifiedElementIds()), Values(args.GetDeletedElementIds()))
                        : null,
                    DocumentKey = key, OpenId = openId
                });
            }
        }
    }

    public sealed class Window : IDisposable {
        // Own: the commit was in the window's own document, told while the event's wrapper was alive. No
        // wrapper from an event is kept: a document a script closes leaves one that must not be asked anything.
        private readonly List<(long Order, bool Own, ObservedChange Change)> _changes = [];
        internal Window(OperationScope? scope, Document? idsOf) => (this.Scope, this.IdsOf) = (scope, idsOf);
        public OperationScope? Scope { get; }
        internal Document? IdsOf { get; }
        private readonly List<(long Order, bool Own)> _rollbacks = [];
        internal string? PreviewOpenId { get; private set; }
        private HashSet<(TrackedDocument, Action<TrackedDocument>)>? _onFailure;
        internal void OnPreviewFailure(TrackedDocument tracked, Action<TrackedDocument> refresh) =>
            (this._onFailure ??= []).Add((tracked, refresh));

        public T Preview<T>(Func<T> work) {
            var document = this.IdsOf ?? throw new InvalidOperationException("A preview requires its observed document.");
            var scope = new TransactRead(document);
            this.PreviewOpenId = PeDocumentIdentity.TryGetOpenId(document, out var id) ? id : null;
            try { return scope.Run("Script preview", work); }
            finally {
                this.PreviewOpenId = null;
                this.RecoveryUncertain |= scope.Facts().Undiscarded;
                if (this.RecoveryUncertain && this._onFailure != null)
                    foreach (var (tracked, refresh) in this._onFailure) {
                        try { refresh(tracked); }
                        catch (Exception ex) { Serilog.Log.Warning(ex, "Failed to refresh document state after uncertain preview"); }
                    }
                this._onFailure = null;
            }
        }

        public bool RecoveryUncertain { get; internal set; }
        public bool Unconfirmed { get { lock (Gate) return this.RecoveryUncertain || this._rollbacks.Count != 0; } }
        /// <summary>Another window was open at some point in this one's life, so its changes may be another call's.</summary>
        public bool Overlapped { get; internal set; }
        public IReadOnlyList<ObservedChange> Changes { get { lock (Gate) return this._changes.Select(seen => seen.Change).ToList(); } }
        /// <summary>The window's own document: the one it keeps ids of, or its scope's. Document.Equals, never ReferenceEquals.</summary>
        internal bool Owns(Document document) =>
            (this.IdsOf is { IsValidObject: true } wanted && wanted.Equals(document)) || this.Scope?.IsFor(document) == true;
        internal void Add(long order, bool own, ObservedChange change) => this._changes.Add((order, own, change));
        internal void NoteRollback(long order, bool own, string? openId) {
            if (this._changes.Any(item => !item.Change.Contained && (own ? item.Own : item.Change.OpenId == openId)))
                this._rollbacks.Add((order, own));
        }
        internal void Settle(Document document, long mark, string? undoGroup) {
            if (!this.Owns(document)) return;
            if (undoGroup == null) this._rollbacks.RemoveAll(item => item.Own && item.Order > mark);
            for (var index = 0; index < this._changes.Count; index++) {
                var (order, own, change) = this._changes[index];
                if (order > mark && own)
                    this._changes[index] = (order, own, undoGroup == null
                        ? change with { Contained = true, RolledBack = true }
                        : change with { UndoGroup = (mark, undoGroup) });
            }
        }
        public void Dispose() { lock (Gate) _ = Open.Remove(this); }
    }
}
