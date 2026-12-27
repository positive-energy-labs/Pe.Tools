using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Events;
using Pe.Revit.Compat;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Operations;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Rehearsal;
using Pe.Shared.Scripting.Diagnostics;

namespace Pe.Revit.Scripting.Execution;

internal sealed class ScriptReport(OperationMonitor.Window window, List<ScriptDiagnostic> diagnostics, Document? document) {
    private readonly string? _title = document?.Title;
    private readonly bool _attachedToCentral = document is { IsWorkshared: true, IsDetached: false };
    private readonly List<(int Before, ScriptFailure Failure)> _raised = [];

    public void OnFailures(object? sender, FailuresProcessingEventArgs args) =>
        this.Observe(args.GetFailuresAccessor(), false);

    public void Observe(FailuresAccessor accessor, bool dismissWarnings, FailureMessageAccessor? only = null) {
        try {
            var before = window.Changes.Count;
            var key = PeDocumentIdentity.TryGetKey(accessor.GetDocument(), out var identity) ? identity.Value : null;
            var transaction = accessor.GetTransactionName();
            foreach (var message in only is null ? accessor.GetFailureMessages() : [only]) {
                var ids = new SortedSet<long>();
                try {
                    ids.UnionWith(message.GetFailingElementIds().Select(id => id.Value()));
                    ids.UnionWith(message.GetAdditionalElementIds().Select(id => id.Value()));
                } catch (Exception ex) {
                    diagnostics.Add(ScriptDiagnosticFactory.Warning("transaction", $"Incomplete failure ids: {ex.Message}"));
                }
                var outcome = dismissWarnings && message.GetSeverity() == FailureSeverity.Warning
                    ? ScriptFailureOutcome.Dismissed : ScriptFailureOutcome.Committed;
                this._raised.Add((before, new ScriptFailure(message.GetDescriptionText(), message.GetSeverity().ToString(),
                    message.GetFailureDefinitionId().Guid.ToString(), [.. ids], transaction, outcome, key)));
            }
        } catch (Exception ex) {
            diagnostics.Add(ScriptDiagnosticFactory.Warning("transaction", $"Could not read a Revit failure: {ex.Message}"));
        }
    }

    public void Finish(ScriptOutputSink output, bool preview, bool failed) {
        var all = window.Changes;
        output.Failures = this._raised.GroupBy(item => (item.Before, item.Failure.DocumentKey, item.Failure.Transaction,
                item.Failure.DefinitionId, item.Failure.Message, Elements: string.Join(",", item.Failure.ElementIds)))
            .Select(group => {
                var (before, failure) = group.First();
                var next = all.ElementAtOrDefault(before);
                // FOOTGUN: Revit emits no DocumentChanged for a commit without element changes, so its warning can appear rolled back.
                var committed = next != null && next.DocumentKey == failure.DocumentKey && next.Transactions.Contains(failure.Transaction);
                var outcome = window.Unconfirmed || window.Overlapped ? ScriptFailureOutcome.Unknown
                    : committed ? failure.Outcome : ScriptFailureOutcome.RolledBack;
                return failure with { Outcome = outcome };
            }).ToList();
        var target = all.Where(change => change.Ids != null && (!change.Contained || change.RolledBack || window.RecoveryUncertain)).ToList();
        var commits = target.Where(change => !change.RolledBack).ToList();
        var rolled = commits.Count == 0 && target.Count > 0;
        if (rolled) commits = target;
        var foreign = all.Where(change => change.Ids == null && !change.Contained);

        var names = commits.SelectMany(change => change.Transactions).ToList();
        var kept = WriteReceipts.Kept(window.Unconfirmed || window.Overlapped || document is { IsValidObject: false },
            rolled, commits.Count != 0, !preview && !failed);
        var where = this._title == null ? "the target" : $"'{this._title}'";
        var group = commits.Select(c => c.UndoGroup).Distinct().ToList() is [var single] ? single : null;
        var undo = kept == true ? group?.Name ?? (names.Count == 1 ? names[0] : null) : null;
        var ungrouped = kept == true && undo == null && names.Count > 1 ? "No single undo entry was observed." : null;
        var undone = target.Any(change => change.RolledBack) || output.Failures.Any(f => f.Outcome == ScriptFailureOutcome.RolledBack);
        var summary = (output.Changes = window.Receipt([.. commits, .. foreign], kept, counts => {
            var text = kept switch {
                null => $"Could not confirm the final state of {where}. Observed {counts}.",
                true when commits.Count != 0 => $"{(failed ? "The script did not finish. " : "")}Committed in {where}: {counts}.",
                false when rolled => $"Changes rolled back in {where}: {counts}.",
                _ => $"No committed element changes observed in {where}."
            };
            foreach (var failure in output.Failures.Where(f => f.Outcome == ScriptFailureOutcome.RolledBack))
                text += $" Revit rolled back '{failure.Transaction}': {failure.Message}";
            if (window.Overlapped) text += " Another operation overlapped this run.";
            return text + RehearsalPolicy.ReservationNote(this._attachedToCentral, kept, failed, undone);
        }, undo, ungrouped)).Summary;
        if (window.RecoveryUncertain)
            diagnostics.Add(ScriptDiagnosticFactory.Error("transaction", summary));
        else if (kept == null || failed || output.Changes.OtherDocuments is { Count: > 0 } || output.Failures.Any(f => f.Outcome == ScriptFailureOutcome.RolledBack))
            diagnostics.Add(ScriptDiagnosticFactory.Warning("transaction", summary));
    }
}
