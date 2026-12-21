using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Events;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Tasks;
using Pe.Revit.Loader.Documents;

namespace Pe.Revit.Operations;


[Flags]
public enum ViewTemporary { Crop = 1, ScopeBox = 2, AnnotationCrop = 4, SheetFilter = 8, Phase = 16, PhaseFilter = 32 }

public static class ViewTemporaryCodes {
    public static List<string> Codes(this ViewTemporary what) =>
        Enum.GetValues(typeof(ViewTemporary)).Cast<ViewTemporary>().Where(flag => what.HasFlag(flag))
            .Select(flag => char.ToLowerInvariant(flag.ToString()[0]) + flag.ToString().Substring(1)).ToList();
}

public sealed record ScopeRestore(string DocumentKey, string UniqueId, long ViewId, ViewTemporary What, bool Held);

public sealed record ScopeFacts(bool Used, IReadOnlyCollection<string> Own, IReadOnlyList<ScopeRestore> Restores,
    bool Undiscarded = false) {
    public static readonly ScopeFacts None = new(false, [], []);
}

public abstract class OperationScope(Document? document) {
    private readonly List<Document> _discarding = [];
    protected Document Document => document
        ?? throw new InvalidOperationException("This operation has no document, so its scope cannot open a transaction.");

    public bool Used { get; protected set; }
    public HashSet<string> Own { get; } = new(StringComparer.Ordinal);
    public List<ScopeRestore> Restores { get; } = [];
    protected bool RollbackFailed { get; set; }
    protected List<Document> Disposables { get; } = [];
    protected bool IsOpDocument(Document other) => document is not null && document.Equals(other);
    public bool IsFor(Document changed) => document is { IsValidObject: true } && document.Equals(changed);
    public ScopeFacts Facts() => new(this.Used, this.Own.ToList(), this.Restores.ToList(),
        this.RollbackFailed || this.Disposables.Any(owned => owned.IsValidObject));
    public bool Discards(Document? changed) => changed is not null && this._discarding.Any(document => document.Equals(changed));

    protected T Discarding<T>(Document document, Func<T> work) {
        this.Used = true;
        this._discarding.Add(document);
        try { return work(); } finally { _ = this._discarding.Remove(document); }
    }

    internal T DiscardingInternal<T>(Document document, Func<T> work) => this.Discarding(document, work);

    internal void MarkRollbackFailed() => this.RollbackFailed = true;
}

public sealed class TransactRead(Document? document) : OperationScope(document) {
    public T Run<T>(string name, Func<T> work) => this.Discarding(this.Document, () => {
        using var group = new TransactionGroup(this.Document, DocumentSandbox.TransactionNamePrefix + name);
        if (group.Start() != TransactionStatus.Started)
            throw new InvalidOperationException($"'{name}' rollback group could not start.");
        try { return work(); } finally { this.RollbackFailed |= group.RollBack() != TransactionStatus.RolledBack; }
    });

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

    public T Commit<T>(string name, Func<T> work) {
        T result = default!;
        this.Commit(name, () => result = work());
        return result;
    }

    public T Temporarily<T>(View view, ViewTemporary what, string name, Action set, Func<T> use, Action undo,
        Func<T, T>? whenLeft = null) {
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

public sealed class Navigate(Document? document) : OperationScope(document);

public sealed class Handoff(Document? document) : OperationScope(document) {
    public void Post(Action post) {
        post();
        this.Used = true;
    }
}

public sealed record ObservedChange(
    string DocumentTitle, IReadOnlyList<string> Transactions, int Added, int Modified, int Deleted, bool Contained) {
    public ObservedIds? Ids { get; init; }
    public bool Discarded { get; init; }
    public bool RolledBack { get; init; }
}

public sealed record ObservedIds(IReadOnlyList<long> Added, IReadOnlyList<long> Modified, IReadOnlyList<long> Deleted);

public static class OperationMonitor {
    private static readonly object Gate = new();
    private static readonly List<Window> Open = [];
    private static Autodesk.Revit.ApplicationServices.Application? _attached;
    private static long _commits;

    public static long Mark() { lock (Gate) return _commits; }

    public static void RolledBack(Document document, long mark) {
        lock (Gate)
            foreach (var window in Open) window.RollBack(document, mark);
    }

    public static void Attach(Autodesk.Revit.ApplicationServices.Application application) {
        lock (Gate) {
            if (_attached != null) return;
            _attached = application;
        }
        application.DocumentChanged += OnDocumentChanged;
    }

    public static Window Watch(OperationScope? scope = null, Document? idsOf = null, OperationScope? within = null) {
        var window = new Window(scope, idsOf);
        lock (Gate) {
            // TODO: 2026-12-21 Attribute commits on the API thread before relying on overlapping calls to detect unauthorized writes.
            foreach (var other in Open) {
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

    private static void OnDocumentChanged(object? sender, DocumentChangedEventArgs args) {
        int added = args.GetAddedElementIds().Count, modified = args.GetModifiedElementIds().Count,
            deleted = args.GetDeletedElementIds().Count;
        if (added == 0 && modified == 0 && deleted == 0) return;
        var names = args.GetTransactionNames().ToList();
        var sandbox = DocumentSandbox.RollbackScopeActive || DocumentSandbox.IsSandboxTransaction(names);
        var document = args.GetDocument();
        var title = document?.Title ?? "<unknown>";
        ObservedIds? ids = null;
        static List<long> Values(ICollection<ElementId> elementIds) => elementIds.Select(id => id.Value()).ToList();
        lock (Gate) {
            var order = ++_commits;
            foreach (var window in Open) {
                var discarded = window.Scope?.Discards(document) == true;
                window.Add(order, document is not null && window.Owns(document), new ObservedChange(title, names, added, modified, deleted, sandbox || discarded) {
                    // FOOTGUN: Revit supplies distinct document wrappers to separate events. Reference equality misses events on the same document.
                    Ids = window.IdsOf is { } wanted && document is not null && wanted.Equals(document)
                        ? ids ??= new ObservedIds(Values(args.GetAddedElementIds()), Values(args.GetModifiedElementIds()), Values(args.GetDeletedElementIds()))
                        : null,
                    Discarded = discarded
                });
            }
        }
    }

    public sealed class Window : IDisposable {
        private readonly List<(long Order, bool Own, ObservedChange Change)> _changes = [];
        internal Window(OperationScope? scope, Document? idsOf) => (this.Scope, this.IdsOf) = (scope, idsOf);
        public OperationScope? Scope { get; }
        internal Document? IdsOf { get; }
        public bool Overlapped { get; internal set; }
        public IReadOnlyList<ObservedChange> Changes { get { lock (Gate) return this._changes.Select(seen => seen.Change).ToList(); } }
        internal bool Owns(Document document) =>
            (this.IdsOf is { IsValidObject: true } wanted && wanted.Equals(document)) || this.Scope?.IsFor(document) == true;
        internal void Add(long order, bool own, ObservedChange change) => this._changes.Add((order, own, change));
        internal void RollBack(Document document, long mark) {
            if (!this.Owns(document)) return;
            for (var index = 0; index < this._changes.Count; index++) {
                var (order, own, change) = this._changes[index];
                if (order > mark && own)
                    this._changes[index] = (order, own, change with { Contained = true, RolledBack = true });
            }
        }
        public void Dispose() { lock (Gate) _ = Open.Remove(this); }
    }
}
