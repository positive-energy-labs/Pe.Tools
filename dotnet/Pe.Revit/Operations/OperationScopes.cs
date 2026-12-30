using Pe.Shared.RevitData;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Events;
using Pe.Revit.Extensions.ProjDocument;
using PeSdk.Public.Db;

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
    internal Document? Target => document;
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
    public T Run<T>(string name, Func<T> work) => this.Discarding(this.Document, () =>
        OperationMonitor.Group(this.Document, DocumentSandbox.SandboxTransactionPrefix + name, work, this));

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
        var (documentKey, uniqueId, viewId) = (this.Document.DocumentKeyId(), view.UniqueId, view.Id.Value());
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

public sealed class ModelWrite(Document? document) : OperationScope(document);

public sealed class Navigate(Document? document) : OperationScope(document);

public sealed class Handoff(Document? document) : OperationScope(document) {
    public void Post(Action post) {
        post();
        this.Used = true;
    }
}

public static class OperationMonitor {
    private static readonly object Gate = new();
    private static readonly List<Window> Open = [];
    private static Autodesk.Revit.ApplicationServices.Application? _attached;
    private static long _commits;

    public static long Mark() { lock (Gate) return _commits; }

    public static void RolledBack(Document document, long mark) {
        lock (Gate)
            foreach (var window in Open) window.Settle(document, mark, null);
    }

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
                if (completed && preview == null) throw new InvalidOperationException($"'{name}' recovery is uncertain.", cleanup);
            }
        }
    }

    public sealed class RunGroupTelemetry {
        public bool Opened { get; set; }
        public bool? Assimilated { get; set; }
        public bool? RolledBack { get; set; }
        public bool DocumentValidAfterWork { get; set; }
        public bool RecoveryUncertain { get; set; }
        public string? ErrorMessage { get; set; }
    }

    public static T RunEnvelopeGroup<T>(
        Document document,
        string name,
        bool assimilateOnSuccess,
        Func<T> work,
        RunGroupTelemetry telemetry,
        Action<Document>? beforeRollback = null,
        Func<bool>? forceRollback = null
    ) {
        TransactionGroup? group = null;
        var started = false;
        var completed = false;
        var mark = Mark();
        Exception? cleanup = null;
        try {
            group = new TransactionGroup(document, name);
            var startStatus = group.Start();
            started = startStatus == TransactionStatus.Started;
            telemetry.Opened = started;
            if (!started)
                throw new InvalidOperationException($"'{name}' transaction group could not start ({startStatus}).");
            var value = work();
            telemetry.DocumentValidAfterWork = document.IsValidObject;
            var shouldAssimilate = assimilateOnSuccess && forceRollback?.Invoke() != true;
            if (!shouldAssimilate && beforeRollback is not null && document.IsValidObject)
                beforeRollback(document);
            if (shouldAssimilate) {
                if (!document.IsValidObject) {
                    telemetry.Assimilated = false;
                    telemetry.ErrorMessage = "Document became invalid (closed) while outer TransactionGroup was open.";
                    started = false;
                } else {
                    var assimilateStatus = group.Assimilate();
                    telemetry.Assimilated = assimilateStatus == TransactionStatus.Committed;
                    if (assimilateStatus != TransactionStatus.Committed)
                        throw new InvalidOperationException($"'{name}' transaction group did not commit ({assimilateStatus}).");
                    started = false;
                    lock (Gate)
                        foreach (var window in Open) window.Settle(document, mark, name);
                }
            }
            completed = true;
            return value;
        } finally {
            if (started) {
                if (!document.IsValidObject) {
                    telemetry.RolledBack = false;
                    telemetry.RecoveryUncertain = true;
                    telemetry.ErrorMessage ??= "Document became invalid (closed) before outer TransactionGroup rollback.";
                } else {
                    try {
                        var rollbackStatus = group!.RollBack();
                        telemetry.RolledBack = rollbackStatus == TransactionStatus.RolledBack;
                        if (rollbackStatus != TransactionStatus.RolledBack)
                            throw new InvalidOperationException($"'{name}' rollback was not confirmed ({rollbackStatus}).");
                        RolledBack(document, mark);
                        started = false;
                    } catch (Exception ex) {
                        telemetry.RolledBack = false;
                        telemetry.ErrorMessage ??= ex.Message;
                        cleanup = ex;
                    }
                }
            }
            try {
                group?.Dispose();
            } catch (Exception ex) {
                telemetry.ErrorMessage ??= ex.Message;
                cleanup ??= ex;
            }
            if (cleanup is not null) {
                telemetry.RecoveryUncertain = true;
                lock (Gate)
                    foreach (var window in Open)
                        if (!document.IsValidObject || window.Owns(document)) window.RecoveryUncertain = true;
                Serilog.Log.Error(cleanup, "Failed to settle run transaction group {Name}", name);
                if (completed && assimilateOnSuccess)
                    throw new InvalidOperationException($"'{name}' recovery is uncertain.", cleanup);
            }
        }
    }

    public static bool Raised(DocumentTxResult result) {
        var failures = result.Failures.Select(failure => {
            var ids = failure.FailingElementIds ?? [];
            var uids = failure.FailingElementUniqueIds ?? [];
            var elems = new List<WriteElement>(ids.Count);
            for (var i = 0; i < ids.Count; i++)
                elems.Add(new WriteElement(ids[i], i < uids.Count ? uids[i] : null));
            var fate = failure.ResolutionFate switch {
                FailureResolutionFate.Dismissed => WriteFailureFate.Dismissed,
                FailureResolutionFate.Resolved => WriteFailureFate.Resolved,
                _ => WriteFailureFate.Rejected
            };
            return new WriteFailure(failure.FailureDefinitionId ?? Guid.Empty, failure.Severity, failure.Description, elems, fate, null);
        }).ToList();
        lock (Gate) {
            foreach (var window in Open) window.Failures.AddRange(failures);
            return Open.Count != 0;
        }
    }

    private static ModelStateRef? State(Document? document) {
        try {
            if (document is not { IsValidObject: true }) return null;
            using var version = Document.GetDocumentVersion(document);
            return new(document.CaptureBasis().ToWire(), version.VersionGUID, version.NumberOfSaves);
        } catch (Exception exception) {
            Serilog.Log.Warning(exception, "Model state could not be read for a write record");
            return null;
        }
    }

    public static void Attach(Autodesk.Revit.ApplicationServices.Application application) {
        lock (Gate) {
            if (_attached != null) return;
            application.DocumentChanged += OnDocumentChanged;
            _attached = application;
        }
    }

    public static void Detach() {
        lock (Gate) {
            if (_attached == null) return;
            try { _attached.DocumentChanged -= OnDocumentChanged; }
            catch { }
            _attached = null;
        }
    }

    public static Window Watch(OperationScope? scope = null, Document? idsOf = null, OperationScope? within = null) {
        var window = new Window(scope, idsOf);
        lock (Gate) {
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

    internal static Window? PreviewOf(string openId) {
        lock (Gate) return Open.FirstOrDefault(window => window.PreviewOpenId == openId);
    }

    private static void OnDocumentChanged(object? sender, DocumentChangedEventArgs args) {
        lock (Gate) if (Open.Count == 0) return;
        var document = args.GetDocument();
        var openId = document != null && document.TryGetOpenId(out var id) ? id : null;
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
        var sandbox = DocumentSandbox.IsInsideRollbackSandbox || DocumentSandbox.IsSandboxTransaction(names);
        var title = document?.Title ?? "<unknown>";
        var key = DocumentIdentityExtensions.TryGetDocumentKeyByIdentifier(openId, out var identity) ? identity : null;
        ObservedIds? ids = null;
        List<WriteElement> Live(ICollection<ElementId> elementIds) =>
            elementIds.Select(id => new WriteElement(id.Value(), document!.GetElement(id)?.UniqueId)).ToList();
        lock (Gate) {
            var order = ++_commits;
            foreach (var window in Open) {
                var discarded = window.Scope?.Discards(document) == true;
                window.Add(order, document is not null && window.Owns(document), new ObservedChange(title, names, added, modified, deleted, sandbox || discarded) {
                    // FOOTGUN: Revit supplies distinct document wrappers to separate events. Reference equality misses events on the same document.
                    Ids = document is not null && window.Owns(document)
                        ? ids ??= new ObservedIds(Live(args.GetAddedElementIds()), Live(args.GetModifiedElementIds()),
                            args.GetDeletedElementIds().Select(id => id.Value()).ToList())
                        : null,
                    DocumentKey = key, OpenId = openId
                });
            }
        }
    }

    public sealed class Window : IDisposable {
        private readonly List<(long Order, bool Own, ObservedChange Change)> _changes = [];
        private readonly ModelStateRef? _before;
        internal Window(OperationScope? scope, Document? idsOf) =>
            (this.Scope, this.IdsOf, this._before) = (scope, idsOf, State(idsOf ?? scope?.Target));
        internal List<WriteFailure> Failures { get; } = [];

        public WriteReceipt Receipt(IReadOnlyList<ObservedChange> counted, bool? kept, Func<string, string> summary,
            string? undo = null, string? ungrouped = null) {
            var target = this.IdsOf ?? this.Scope?.Target;
            var after = State(target);
            var feed = this._before is { } before && after is not null
                ? target!.ChangesSince(before.Basis.ToSdk()).ToPortable() : null;
            var own = counted.Where(change => change.Ids != null).ToList();
            var (added, modified, deleted, gap) = WriteReceipts.Net(own.Select(change => change.Ids!), feed);
            var uncertain = this.Unconfirmed || this.Overlapped;
            var others = WriteReceipts.Others(counted.Where(change => change.Ids == null),
                openId => uncertain || openId == null || !DocumentIdentityExtensions.TryGetDocumentKeyByIdentifier(openId, out _) ? null : true);
            List<WriteFailure> failures;
            lock (Gate) failures = this.Failures.ToList();
            var text = summary($"{added.Total} added, {modified.Total} modified, {deleted.Total} deleted");
            foreach (var other in others)
                text += $" Observed commits in '{other.Title}' ({other.DocumentKey}): {string.Join(", ", other.Transactions)}.";
            return new(added, modified, deleted, own.SelectMany(change => change.Transactions).Distinct(StringComparer.Ordinal).ToList(),
                kept, text, gap && target is not null, this._before, after, failures, undo, ungrouped, this.Overlapped, others);
        }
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
            this.PreviewOpenId = document.TryGetOpenId(out var id) ? id : null;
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
        public bool Overlapped { get; internal set; }
        public IReadOnlyList<ObservedChange> Changes { get { lock (Gate) return this._changes.Select(seen => seen.Change).ToList(); } }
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
