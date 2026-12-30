using Autodesk.Revit.ApplicationServices;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Events;
using Pe.Revit.Failures;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.HostContracts.Run;
using Pe.Shared.RevitData;
using PeSdk.Public.Db;

namespace Pe.Revit.Operations;

public sealed record RunEnvelopeOptions(
    RunMode Mode = RunMode.Read, bool AllowIrreversible = false, string? GroupName = null,
    Action<Document>? BeforePreviewRollback = null, bool SuppressDialogs = false,
    OperationScope? Within = null, OperationMonitor.Window? ExternalWindow = null,
    bool SelfManagedRollback = false);

public sealed class RunEnvelopeContext(Document? document, OperationMonitor.Window window) {
    public Document? Document => document;
    public OperationMonitor.Window Window => window;

    public T CommitPreviewStep<T>(string name, Func<Document, T> work) {
        if (document is null) throw new InvalidOperationException("CommitPreviewStep requires an open Revit document.");
        using var tx = DocumentTx.Begin(document, DocumentSandbox.SandboxTransactionPrefix + name, DocumentTx.RejectErrors);
        var value = work(document);
        document.Regenerate();
        _ = tx.CommitOrThrow();
        return value;
    }

    public void CommitPreviewStep(string name, Action<Document> work) => _ = this.CommitPreviewStep(name, doc => { work(doc); return true; });
}

public static class RunEnvelope {
    public static RunEnvelopeResult<T> Execute<T>(Application application, Document? document, RunEnvelopeOptions options, Func<RunEnvelopeContext, T> work) {
        if (options.AllowIrreversible && options.Mode != RunMode.Commit)
            throw BridgeOperationExceptions.BadRequest("'allowIrreversible' is only valid when mode is 'commit'.");

        bool hasDoc = document is { IsValidObject: true }, isWorkshared = hasDoc && document!.IsWorkshared, isDetached = hasDoc && document!.IsDetached, isReadOnly = hasDoc && document!.IsReadOnly, isModifiable = hasDoc && document!.IsModifiable;
        // FOOTGUN: ExportImage and preview edits on attached workshared models borrow views/elements rollback cannot release and flip VersionGuid with zero IDs.
        if (RunEnvelopePolicy.ValidateDocumentForMode(options.Mode, hasDoc, isWorkshared, isDetached, isReadOnly, isModifiable, options.SelfManagedRollback) is { } refusal)
            throw BridgeOperationExceptions.Conflict(refusal.Message, [BridgeOperationExceptions.Issue("$", refusal.Code, refusal.Message, null)]);

        var decision = RunEnvelopePolicy.DecideOuterTransactionGroup(options.Mode, options.AllowIrreversible, hasDoc, isReadOnly, isModifiable, options.SelfManagedRollback);
        var attachGuards = RunEnvelopePolicy.ShouldAttachIrreversibleGuards(options.AllowIrreversible);
        var dirtyBefore = hasDoc && document!.IsModified;

        OperationMonitor.Attach(application);
        using var ownedWindow = options.ExternalWindow is null ? OperationMonitor.Watch(idsOf: document, within: options.Within) : null;
        var window = options.ExternalWindow ?? ownedWindow!;
        var context = new RunEnvelopeContext(document, window);
        var telemetry = new OperationMonitor.RunGroupTelemetry();
        var blocked = new List<RunIrreversibleGuardEvent>();
        var dialogs = new List<(bool IsError, string Message)>();
        var blockClose = attachGuards ? RunEnvelopePolicy.BlockCloseOfOpenDocuments(application.Documents.Cast<Document>()) : null;

        void Guard(string name, Document? eventDoc, RevitAPIPreEventArgs args) {
            string? err = null;
            if (args.Cancellable) try { args.Cancel(); } catch (Exception ex) { err = $"{ex.GetType().FullName}: {ex.Message}"; }
            blocked.Add(new(name, eventDoc is { IsValidObject: true } ? eventDoc.Title : null, args.Cancellable, args.IsCancelled(), err));
        }
        void OnSave(object? _, DocumentSavingEventArgs a) => Guard("DocumentSaving", a.Document, a);
        void OnSaveAs(object? _, DocumentSavingAsEventArgs a) => Guard("DocumentSavingAs", a.Document, a);
        void OnSync(object? _, DocumentSynchronizingWithCentralEventArgs a) => Guard("DocumentSynchronizingWithCentral", a.Document, a);
        void OnClose(object? _, DocumentClosingEventArgs a) {
            var closing = a.Document;
            if (blockClose?.Invoke(closing) == true) Guard("DocumentClosing", closing, a);
        }

        if (attachGuards) {
            application.DocumentSaving += OnSave;
            application.DocumentSavingAs += OnSaveAs;
            application.DocumentSynchronizingWithCentral += OnSync;
            application.DocumentClosing += OnClose;
        }

        T Invoke() => decision.OpenGroup && document is not null
            ? OperationMonitor.RunEnvelopeGroup(document, options.GroupName ?? $"Pe Run {options.Mode}", decision.AssimilateOnSuccess,
                () => work(context), telemetry, options.Mode == RunMode.Preview ? options.BeforePreviewRollback : null, () => blocked.Count > 0)
            : work(context);

        T Guarded() {
            try { return options.SuppressDialogs ? RevitDialogs.NoModal(dialogs, Invoke) : Invoke(); }
            finally {
                if (attachGuards) {
                    application.DocumentSaving -= OnSave;
                    application.DocumentSavingAs -= OnSaveAs;
                    application.DocumentSynchronizingWithCentral -= OnSync;
                    application.DocumentClosing -= OnClose;
                }
            }
        }

        var result = RunEnvelopeResult<T>.Capture(Guarded, () => (new RunEnvelopeDiagnostics(
            options.Mode, telemetry.Opened, !decision.OpenGroup, decision.SkipReason,
            telemetry.Assimilated, telemetry.RolledBack, window.RecoveryUncertain || telemetry.RecoveryUncertain,
            null, [], [], false, attachGuards, blocked), window.Changes),
            changes => EvaluateRollback(document!, changes, telemetry, window, dirtyBefore), dialogs, options.SelfManagedRollback);
        if (result.Diagnostics.RecoveryUncertain) window.RecoveryUncertain = true;
        return result;
    }

    private static PostRollbackEvaluation EvaluateRollback(
        Document doc, IReadOnlyList<ObservedChange> changes, OperationMonitor.RunGroupTelemetry telemetry, OperationMonitor.Window window, bool dirtyBefore) {
        if (!doc.IsValidObject) return RunEnvelopePolicy.EvaluatePostRollbackChecks(false, false, dirtyBefore, dirtyBefore, [], []);
        var ids = changes.Select(c => c.Ids).OfType<ObservedIds>().ToList();
        var added = ids.SelectMany(c => c.Added).Select(e => e.Id).Distinct().ToList();
        var addedSet = new HashSet<long>(added);
        var surviving = added.Select(id => (id, el: doc.GetElement(id.ToElementId()))).Where(x => x.el is not null).Select(x => (x.id, (string?)x.el!.UniqueId)).ToList();
        var missing = ids.SelectMany(c => c.Deleted).Where(id => !addedSet.Contains(id)).Distinct().Where(id => doc.GetElement(id.ToElementId()) is null).ToList();
        var rolledBack = telemetry.RolledBack == true && !telemetry.RecoveryUncertain && !window.RecoveryUncertain;
        return RunEnvelopePolicy.EvaluatePostRollbackChecks(rolledBack, doc.IsModifiable, dirtyBefore, doc.IsModified, surviving, missing);
    }
}

public sealed class RevitDocumentBinder : ICsDocumentBinder {
    public static readonly RevitDocumentBinder Instance = new();

    public object? BindDocument(CsMemberDocumentKind kind, Type parameterType, object? rawDocument) {
        if (kind == CsMemberDocumentKind.None) return null;
        var doc = rawDocument as Document;
        CsMemberDocumentGate.Require(kind, doc is not null, doc?.IsFamilyDocument == true);
        if (parameterType == typeof(Document)) return doc!;
        if (parameterType == typeof(RevitDocument)) return new RevitDocument(doc!);
        if (parameterType == typeof(ProjectDocument)) return new ProjectDocument(doc!);
        if (parameterType == typeof(FamilyDocument)) return new FamilyDocument(doc!);
        throw new InvalidOperationException($"Unsupported Revit document parameter type '{parameterType.FullName}'.");
    }
}
