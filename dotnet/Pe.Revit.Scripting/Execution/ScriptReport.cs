using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Events;
using Pe.Revit.Compat;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Operations;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.Scripting.Diagnostics;

namespace Pe.Revit.Scripting.Execution;

/// <summary>Observe commits while their document wrappers are live. Never combine ids from different documents.</summary>
internal sealed class ScriptReport(OperationMonitor.Window window, List<ScriptDiagnostic> diagnostics, Document? document) {
    private readonly string? _title = document?.Title;
    private readonly string? _openId = document != null && PeDocumentIdentity.TryGetOpenId(document, out var id) ? id : null;
    private readonly string? _key = document != null && PeDocumentIdentity.TryGetKey(document, out var key) ? key.Value : null;
    private readonly List<(int Before, ScriptFailure Failure)> _raised = [];

    public void OnFailures(object? sender, FailuresProcessingEventArgs args) => this.Observe(args.GetFailuresAccessor(), false);

    public void Observe(FailuresAccessor accessor, bool dismissWarnings) {
        try {
            var before = window.Changes.Count;
            var key = PeDocumentIdentity.TryGetKey(accessor.GetDocument(), out var identity) ? identity.Value : null;
            var transaction = accessor.GetTransactionName();
            foreach (var message in accessor.GetFailureMessages()) {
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
        // Preprocessor and event can both see a failure. Only the next commit can belong to that attempt.
        output.Failures = this._raised.GroupBy(item => (item.Before, item.Failure.DocumentKey, item.Failure.Transaction,
                item.Failure.DefinitionId, item.Failure.Message, Elements: string.Join(",", item.Failure.ElementIds)))
            .Select(group => {
                var (before, failure) = group.First();
                var next = all.ElementAtOrDefault(before);
                // Outcome describes the transaction at commit. A later group rollback changes
                // retention (Changes.Kept), not Revit's decision about the transaction.
                var committed = next != null && next.DocumentKey == failure.DocumentKey && next.Transactions.Contains(failure.Transaction);
                var outcome = window.Unconfirmed || window.Overlapped ? ScriptFailureOutcome.Unknown
                    : committed ? failure.Outcome : ScriptFailureOutcome.RolledBack;
                return failure with { Outcome = outcome };
            }).ToList();
        var target = all.Where(change => change.Ids != null && (!change.Contained || change.RolledBack || window.RecoveryUncertain)).ToList();
        var commits = target.Where(change => !change.RolledBack).ToList();
        var rolled = commits.Count == 0 && target.Count > 0;
        // Keep a preview's ids inspectable. If a script caught an inner group's exception,
        // report only the surviving commits alongside the other documents it edited.
        if (rolled) commits = target;
        HashSet<long> added = [], modified = [], deleted = [];
        foreach (var change in commits) {
            var ids = change.Ids!;
            added.UnionWith(ids.Added);
            modified.UnionWith(ids.Modified.Where(id => !added.Contains(id)));
            foreach (var id in ids.Deleted) {
                modified.Remove(id);
                if (!added.Remove(id)) deleted.Add(id);
            }
        }
        var others = all.Where(change => change.Ids == null && !change.Contained)
            .Select((change, index) => (change, index))
            .GroupBy(item => item.change.OpenId ?? $"unidentified-{item.index}", item => item.change)
            .Select(group => {
                var first = group.First();
                var open = first.OpenId != null && PeDocumentIdentity.TryGetKey(first.OpenId, out _);
                return new ScriptDocumentChange(first.DocumentKey, first.OpenId, first.DocumentTitle,
                    group.SelectMany(c => c.Transactions).ToList(), group.Sum(c => c.Added), group.Sum(c => c.Modified),
                    group.Sum(c => c.Deleted), window.Unconfirmed || window.Overlapped || !open ? null : true);
            }).ToList();

        var names = commits.SelectMany(change => change.Transactions).ToList();
        bool? kept = window.Unconfirmed || window.Overlapped || document is { IsValidObject: false }
            ? null : !rolled && ((!preview && !failed) || commits.Count != 0);
        var counts = $"{added.Count} added, {modified.Count} modified, {deleted.Count} deleted";
        var where = this._title == null ? "the target" : $"'{this._title}'";
        var summary = kept switch {
            null => $"Could not confirm the final state of {where}. Observed {counts}.",
            true when commits.Count != 0 => $"{(failed ? "The script did not finish. " : "")}Committed in {where}: {counts}.",
            false when rolled => $"Changes rolled back in {where}: {counts}.",
            _ => $"No committed element changes observed in {where}."
        };
        foreach (var other in others)
            summary += $" Observed commits in '{other.Title}' ({other.DocumentKey}): {string.Join(", ", other.Transactions)}.";
        foreach (var failure in output.Failures.Where(f => f.Outcome == ScriptFailureOutcome.RolledBack))
            summary += $" Revit rolled back '{failure.Transaction}': {failure.Message}";
        if (window.Overlapped) summary += " Another operation overlapped this run.";
        static ScriptChangedIds Bound(HashSet<long> ids) => new(ids.OrderBy(id => id).Take(2000).ToList(), ids.Count);
        var group = commits.Select(c => c.UndoGroup).Distinct().ToList() is [var single] ? single : null;
        var undo = kept == true ? group?.Name ?? (names.Count == 1 ? names[0] : null) : null;
        var ungrouped = kept == true && undo == null && names.Count > 1 ? "No single undo entry was observed." : null;
        output.Changes = new ScriptChanges(Bound(added), Bound(modified), Bound(deleted), names, kept, summary,
            undo, ungrouped, window.Overlapped, this._key, others, this._openId);
        if (window.RecoveryUncertain)
            diagnostics.Add(ScriptDiagnosticFactory.Error("transaction", summary));
        else if (kept == null || failed || others.Count != 0 || output.Failures.Any(f => f.Outcome == ScriptFailureOutcome.RolledBack))
            diagnostics.Add(ScriptDiagnosticFactory.Warning("transaction", summary));
    }
}
