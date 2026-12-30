using Autodesk.Revit.ApplicationServices;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Events;
using Pe.Revit.Failures;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.HostContracts.Run;
using Pe.Shared.RevitData;
using PeSdk.Public.Db;
using System.Runtime.ExceptionServices;

namespace Pe.Revit.Operations;

public sealed record RunEnvelopeOptions(
    RunMode Mode = RunMode.Read,
    bool AllowIrreversible = false,
    string? GroupName = null,
    Action<Document>? BeforePreviewRollback = null,
    bool SuppressDialogs = false,
    OperationScope? Within = null,
    OperationMonitor.Window? ExternalWindow = null
);

public sealed class RunEnvelopeContext(
    Document? document,
    OperationMonitor.Window window
) {
    public Document? Document => document;
    public OperationMonitor.Window Window => window;

    public T CommitPreviewStep<T>(string name, Func<Document, T> work) {
        if (document is null)
            throw new InvalidOperationException("CommitPreviewStep requires an open Revit document.");
        using var transaction = DocumentTx.Begin(document, DocumentSandbox.SandboxTransactionPrefix + name, DocumentTx.RejectErrors);
        var value = work(document);
        document.Regenerate();
        _ = transaction.CommitOrThrow();
        return value;
    }

    public void CommitPreviewStep(string name, Action<Document> work) =>
        _ = this.CommitPreviewStep(name, doc => {
            work(doc);
            return true;
        });
}

public sealed record RunEnvelopeResult<T>(
    T? Value,
    RunEnvelopeDiagnostics Diagnostics,
    IReadOnlyList<ObservedChange> Changes,
    IReadOnlyList<(bool IsError, string Message)> Dialogs,
    bool Succeeded,
    string? ViolationCode,
    string? ViolationMessage
);

public static class RunEnvelope {
    public static RunEnvelopeResult<T> Execute<T>(
        Application application,
        Document? document,
        RunEnvelopeOptions options,
        Func<RunEnvelopeContext, T> work
    ) {
        if (application is null) throw new ArgumentNullException(nameof(application));
        if (options is null) throw new ArgumentNullException(nameof(options));
        if (work is null) throw new ArgumentNullException(nameof(work));

        if (options.AllowIrreversible && options.Mode != RunMode.Commit)
            throw BridgeOperationExceptions.BadRequest("'allowIrreversible' is only valid when mode is 'commit'.");

        var hasDocument = document is { IsValidObject: true };
        var isWorkshared = hasDocument && document!.IsWorkshared;
        var isDetached = hasDocument && document!.IsDetached;
        var isReadOnly = hasDocument && document!.IsReadOnly;
        var isModifiable = hasDocument && document!.IsModifiable;

        // FOOTGUN: ExportImage and preview edits on attached workshared models borrow views/elements rollback cannot release and flip VersionGuid with zero IDs.
        if (RunEnvelopePolicy.ValidateDocumentForMode(options.Mode, hasDocument, isWorkshared, isDetached, isReadOnly, isModifiable) is { } refusal)
            throw BridgeOperationExceptions.Conflict(
                refusal.Message,
                [BridgeOperationExceptions.Issue("$", refusal.Code, refusal.Message, null)]
            );

        var decision = RunEnvelopePolicy.DecideOuterTransactionGroup(
            options.Mode,
            options.AllowIrreversible,
            hasDocument,
            isReadOnly,
            isModifiable
        );
        var attachGuards = RunEnvelopePolicy.ShouldAttachIrreversibleGuards(options.AllowIrreversible);
        var dirtyBefore = hasDocument && document!.IsModified;

        OperationMonitor.Attach(application);
        using var ownedWindow = options.ExternalWindow is null
            ? OperationMonitor.Watch(idsOf: document, within: options.Within)
            : null;
        var window = options.ExternalWindow ?? ownedWindow!;
        var context = new RunEnvelopeContext(document, window);
        var groupTelemetry = new OperationMonitor.RunGroupTelemetry();
        var blockedEvents = new List<RunIrreversibleGuardEvent>();
        var dialogs = new List<(bool IsError, string Message)>();

        void HandleGuard(string eventName, Document? eventDoc, RevitAPIPreEventArgs args) {
            string? cancelError = null;
            if (args.Cancellable) {
                try {
                    args.Cancel();
                } catch (Exception ex) {
                    cancelError = $"{ex.GetType().FullName}: {ex.Message}";
                }
            }
            blockedEvents.Add(new RunIrreversibleGuardEvent(
                eventName,
                eventDoc is { IsValidObject: true } ? eventDoc.Title : null,
                args.Cancellable,
                args.IsCancelled(),
                cancelError
            ));
        }

        void OnSaving(object? s, DocumentSavingEventArgs a) => HandleGuard("DocumentSaving", a.Document, a);
        void OnSavingAs(object? s, DocumentSavingAsEventArgs a) => HandleGuard("DocumentSavingAs", a.Document, a);
        void OnSyncing(object? s, DocumentSynchronizingWithCentralEventArgs a) => HandleGuard("DocumentSynchronizingWithCentral", a.Document, a);
        void OnClosing(object? s, DocumentClosingEventArgs a) => HandleGuard("DocumentClosing", a.Document, a);

        if (attachGuards) {
            application.DocumentSaving += OnSaving;
            application.DocumentSavingAs += OnSavingAs;
            application.DocumentSynchronizingWithCentral += OnSyncing;
            application.DocumentClosing += OnClosing;
        }

        T? value = default;
        Exception? workException = null;
        try {
            T InvokeWork() {
                if (decision.OpenGroup && document is not null) {
                    var groupName = options.GroupName ?? options.Mode switch {
                        RunMode.Commit => "Pe Run Commit",
                        RunMode.Preview => "Pe Run Preview",
                        _ => "Pe Run Read Guard"
                    };
                    return OperationMonitor.RunEnvelopeGroup(
                        document,
                        groupName,
                        decision.AssimilateOnSuccess,
                        () => work(context),
                        groupTelemetry,
                        options.Mode == RunMode.Preview ? options.BeforePreviewRollback : null,
                        () => blockedEvents.Count > 0
                    );
                }
                return work(context);
            }

            value = options.SuppressDialogs
                ? RevitDialogs.NoModal(dialogs, InvokeWork)
                : InvokeWork();
        } catch (Exception ex) {
            workException = ex;
        } finally {
            if (attachGuards) {
                application.DocumentSaving -= OnSaving;
                application.DocumentSavingAs -= OnSavingAs;
                application.DocumentSynchronizingWithCentral -= OnSyncing;
                application.DocumentClosing -= OnClosing;
            }
        }

        var changes = window.Changes;
        PostRollbackEvaluation? postRollback = null;
        if (options.Mode == RunMode.Preview && decision.OpenGroup && document is not null) {
            postRollback = EvaluatePreviewRollback(document, changes, groupTelemetry, window, dirtyBefore);
            if (!postRollback.Restored)
                window.RecoveryUncertain = true;
        }

        var readModeMutationBlocked = options.Mode == RunMode.Read
            && changes.Any(c => c.Added > 0 || c.Modified > 0 || c.Deleted > 0);

        string? violationCode = null;
        string? violationMessage = null;

        if (blockedEvents.Count > 0) {
            violationCode = RunEnvelopePolicy.IrreversibleEventBlockedCode;
            var summary = string.Join(", ", blockedEvents.Select(e =>
                string.IsNullOrWhiteSpace(e.DocumentTitle) ? e.EventName : $"{e.EventName}({e.DocumentTitle})"));
            violationMessage = $"Blocked irreversible Revit operation(s) while allowIrreversible is false: {summary}.";
        } else if (readModeMutationBlocked) {
            violationCode = RunEnvelopePolicy.ReadModeMutationBlockedCode;
            violationMessage = "Mode 'read' does not permit model mutations; observed changes were rolled back.";
        } else if (postRollback is { Restored: false }) {
            violationCode = RunEnvelopePolicy.PreviewRollbackUncertainCode;
            violationMessage = string.Join(" ", postRollback.Residue.Select(r => r.Detail));
        }

        var diagnostics = new RunEnvelopeDiagnostics(
            options.Mode,
            decision.OpenGroup && groupTelemetry.Opened,
            !decision.OpenGroup,
            decision.SkipReason,
            groupTelemetry.Assimilated,
            groupTelemetry.RolledBack,
            window.RecoveryUncertain || groupTelemetry.RecoveryUncertain,
            postRollback?.Restored,
            postRollback?.Checks ?? [],
            postRollback?.Residue ?? [],
            readModeMutationBlocked,
            attachGuards,
            blockedEvents
        );

        if (workException is not null && violationCode is null)
            ExceptionDispatchInfo.Capture(workException).Throw();

        var succeeded = workException is null && violationCode is null;
        return new RunEnvelopeResult<T>(
            succeeded ? value : default,
            diagnostics,
            changes,
            dialogs,
            succeeded,
            violationCode,
            violationMessage
        );
    }

    private static PostRollbackEvaluation EvaluatePreviewRollback(
        Document document,
        IReadOnlyList<ObservedChange> changes,
        OperationMonitor.RunGroupTelemetry telemetry,
        OperationMonitor.Window window,
        bool dirtyBefore
    ) {
        if (!document.IsValidObject) {
            return RunEnvelopePolicy.EvaluatePostRollbackChecks(
                rolledBack: false,
                isModifiable: false,
                dirtyBefore: dirtyBefore,
                dirtyAfter: dirtyBefore,
                survivingAdded: [],
                missingDeleted: []
            );
        }

        var observedIds = changes.Select(c => c.Ids).OfType<ObservedIds>().ToList();
        var addedIds = observedIds.SelectMany(c => c.Added).Select(e => e.Id).Distinct().ToList();
        var addedSet = new HashSet<long>(addedIds);
        var deletedIds = observedIds.SelectMany(c => c.Deleted).Where(id => !addedSet.Contains(id)).Distinct().ToList();

        var survivingAdded = new List<(long ElementId, string? UniqueId)>();
        foreach (var id in addedIds) {
            if (document.GetElement(id.ToElementId()) is { } element)
                survivingAdded.Add((id, element.UniqueId));
        }

        var missingDeleted = new List<long>();
        foreach (var id in deletedIds) {
            if (document.GetElement(id.ToElementId()) is null)
                missingDeleted.Add(id);
        }

        var rolledBack = telemetry.RolledBack == true && !telemetry.RecoveryUncertain && !window.RecoveryUncertain;
        return RunEnvelopePolicy.EvaluatePostRollbackChecks(
            rolledBack,
            document.IsModifiable,
            dirtyBefore,
            document.IsModified,
            survivingAdded,
            missingDeleted
        );
    }
}
