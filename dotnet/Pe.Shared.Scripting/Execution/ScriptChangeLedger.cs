using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Pe.Shared.HostContracts.Scripting;

namespace Pe.Shared.Scripting.Execution;

public sealed record ScriptCommit(
    IReadOnlyList<string> Transactions, IReadOnlyList<long> Added, IReadOnlyList<long> Modified, IReadOnlyList<long> Deleted);

public sealed record ScriptRaisedFailure(
    string Message, string Severity, string DefinitionId, IReadOnlyList<long> ElementIds, string Transaction,
    int CommitsBefore, bool Dismissed = false);

public sealed record ScriptFencedCommit(string Document, IReadOnlyList<string> Transactions, int Elements);

public sealed record ScriptOpenedDocumentCommit(string Document, IReadOnlyList<string> Transactions);

public sealed record ScriptUndo(string? Undo = null, string? Ungrouped = null, bool RolledBack = false);

public static class ScriptChangeLedger {
    public const int IdCap = 2000;

    // FOOTGUN: With a transaction group open on its document, Revit refuses Save, SaveAs and SynchronizeWithCentral.
    private static readonly HashSet<string> RefusedInGroup = new(StringComparer.Ordinal) { "Save", "SaveAs", "SynchronizeWithCentral" };

    // TODO: 2026-12-21 Bind save calls to symbols if stream.Save ungroups a run or a library save escapes source detection.
    public static string? GroupRefusal(ScriptSourceSet sources) => sources.Files
        .SelectMany(file => CSharpSyntaxTree.ParseText(file.Content).GetRoot().DescendantNodes().OfType<InvocationExpressionSyntax>())
        .Select(call => call.Expression is MemberAccessExpressionSyntax member ? member.Name.Identifier.ValueText : null)
        .FirstOrDefault(name => name is not null && RefusedInGroup.Contains(name));

    public static List<string> StartedNotCommitted(ScriptSourceSet sources, IEnumerable<string> committed) => sources.Files
        .SelectMany(file => CSharpSyntaxTree.ParseText(file.Content).GetRoot().DescendantNodes().OfType<ObjectCreationExpressionSyntax>())
        .Where(creation => creation.Type.ToString().EndsWith("Transaction", StringComparison.Ordinal))
        .Select(creation => creation.ArgumentList?.Arguments.ElementAtOrDefault(1)?.Expression)
        .OfType<LiteralExpressionSyntax>().Where(literal => literal.Token.Value is string)
        .Select(literal => literal.Token.ValueText)
        .Distinct(StringComparer.Ordinal).Except(committed, StringComparer.Ordinal).ToList();

    public static string LeakedWords(string document, IReadOnlyList<string> candidates) =>
        $"The script ended with a transaction still open on '{document}', and the run could not end it: Revit ends a transaction only through the script's own Transaction object. "
        + (candidates.Count == 0 ? "Revit does not name the open transaction. "
            : $"Revit does not name it; the script's source starts {Quoted(candidates)}, which did not commit. ")
        + "What that transaction changed is not committed, and Revit discards it when the run returns. "
        + "Start every transaction in a `using` block, so that a throw ends it.";

    // FOOTGUN: Revit emits no DocumentChanged for a commit without element changes, so its warning can appear rolled back.
    public static List<ScriptFailure> Failures(
        ScriptPermissionMode mode, IReadOnlyList<IReadOnlyList<string>> committed, IReadOnlyList<ScriptRaisedFailure> raised) => raised
        .GroupBy(failure => (failure.Transaction, failure.CommitsBefore, failure.DefinitionId, failure.Message, Elements: string.Join(",", failure.ElementIds)))
        .Select(group => group.First() with { Dismissed = group.Any(failure => failure.Dismissed) })
        .Select(failure => new ScriptFailure(failure.Message, failure.Severity, failure.DefinitionId, failure.ElementIds.ToList(),
            failure.Transaction,
            mode == ScriptPermissionMode.ReadOnly ? ScriptFailureOutcome.RolledBack
            : failure.Dismissed ? ScriptFailureOutcome.Dismissed
            : committed.ElementAtOrDefault(failure.CommitsBefore)?.Contains(failure.Transaction, StringComparer.Ordinal) == true
                ? ScriptFailureOutcome.Committed
                : ScriptFailureOutcome.RolledBack))
        .ToList();

    public static List<ScriptFailure> FencedFailures(IReadOnlyList<ScriptFencedCommit> fenced) => fenced
        .Select(commit => new ScriptFailure(
            $"A script changes only the document it runs on. This run committed {Quoted(commit.Transactions)} in '{commit.Document}' " +
            $"({commit.Elements} element{(commit.Elements == 1 ? "" : "s")}), and that was rolled back: nothing changed there. " +
            $"To change '{commit.Document}', run the script on it.",
            "Error", "", [], string.Join(", ", commit.Transactions), ScriptFailureOutcome.RolledBack))
        .ToList();

    public static string FencedWords(IReadOnlyList<ScriptFencedCommit> fenced) {
        if (fenced.Count == 0) return "";
        var documents = fenced.Select(commit => commit.Document).Distinct(StringComparer.Ordinal).Select(title => $"'{title}'");
        return $"The run also committed {fenced.Count} transaction{(fenced.Count == 1 ? "" : "s")} in {string.Join(", ", documents)}, " +
               $"which it was not run on. {(fenced.Count == 1 ? "That was" : "Those were")} rolled back: a script changes only the document it runs on.";
    }

    public static string? SaveRefusedWords(string? targetHold, IReadOnlyList<string> siblings) {
        if (targetHold is null && siblings.Count == 0) return null;
        var holds = new List<string>();
        if (targetHold is not null) holds.Add($"its own document ({targetHold})");
        if (siblings.Count != 0)
            holds.Add($"every other open document ({string.Join(", ", siblings.Select(title => $"'{title}'"))}), so that a script changes only the document it runs on");
        return "Revit refuses Save, SaveAs and synchronize on a document that has a transaction or a transaction group open. "
               + $"This run holds one on {string.Join(", and one on ", holds)}."
               + (targetHold is null ? "" : " To save the run's own document, use a NoTransaction script whose own source calls Save.")
               + (siblings.Count == 0 ? "" : " To save another document, run the script on it.");
    }

    private static string Quoted(IReadOnlyList<string> names) =>
        names.Count == 0 ? "a transaction" : string.Join(", ", names.Select(name => $"'{name}'"));

    public static ScriptChanges Changes(
        ScriptPermissionMode mode, IReadOnlyList<ScriptCommit> targetCommits, IReadOnlyList<ScriptFailure> raisedFailures, ScriptUndo undo,
        bool overlapped = false, IReadOnlyList<ScriptFencedCommit>? fenced = null, bool failed = false,
        string? targetDocument = null, IReadOnlyList<ScriptOpenedDocumentCommit>? openedDocumentCommits = null) {
        HashSet<long> added = [], modified = [], deleted = [];
        foreach (var commit in targetCommits) {
            foreach (var id in commit.Added) { _ = added.Add(id); }
            foreach (var id in commit.Modified) { if (!added.Contains(id)) _ = modified.Add(id); }
            foreach (var id in commit.Deleted) { if (!added.Remove(id)) { _ = modified.Remove(id); _ = deleted.Add(id); } }
        }

        var kept = mode != ScriptPermissionMode.ReadOnly && !undo.RolledBack && !(failed && mode == ScriptPermissionMode.WriteTransaction);
        var transactions = mode == ScriptPermissionMode.ReadOnly ? [] : targetCommits.SelectMany(commit => commit.Transactions).ToList();
        static ScriptChangedIds Bound(HashSet<long> ids) => new(ids.OrderBy(id => id).Take(IdCap).ToList(), ids.Count);
        var grouped = kept && added.Count + modified.Count + deleted.Count != 0;
        var entry = !grouped ? null : undo.Undo ?? (targetCommits.Count == 1 ? targetCommits[0].Transactions.FirstOrDefault() : null);
        var ungrouped = grouped && entry is null ? undo.Ungrouped ?? "the run was not grouped." : null;
        return new ScriptChanges(Bound(added), Bound(modified), Bound(deleted), transactions, kept,
            Summary(mode, added.Count, modified.Count, deleted.Count, targetCommits.Count, raisedFailures, entry, ungrouped, undo.RolledBack, failed,
                targetDocument is null ? "the run's document" : $"'{targetDocument}'")
            + (failed && openedDocumentCommits is { Count: > 0 } ? " " + OpenedDocumentWords(openedDocumentCommits) : "")
            + (fenced is { Count: > 0 } ? " " + FencedWords(fenced) : "")
            + (overlapped ? " Another call ran at the same time; these may include its changes." : ""),
            entry, ungrouped, overlapped);
    }

    private static string OpenedDocumentWords(IReadOnlyList<ScriptOpenedDocumentCommit> openedDocumentCommits) {
        var documents = openedDocumentCommits.Select(commit => commit.Document).Distinct(StringComparer.Ordinal).Select(title => $"'{title}'");
        return $"The run also committed {openedDocumentCommits.Count} transaction{(openedDocumentCommits.Count == 1 ? "" : "s")} in {string.Join(", ", documents)}, "
               + "which the script opened itself. That was not rolled back, and a save the script made of such a document stands.";
    }

    private static string Summary(
        ScriptPermissionMode mode, int added, int modified, int deleted, int commits, IReadOnlyList<ScriptFailure> failures,
        string? undo, string? ungrouped, bool rolledBackWhole, bool failed, string where) {
        var total = added + modified + deleted;
        var counts = $"{total} element{(total == 1 ? "" : "s")} ({added} added, {modified} modified, {deleted} deleted)";
        var lost = failures.Where(failure => failure.Outcome == ScriptFailureOutcome.RolledBack).ToList();
        var lostNames = lost.Select(failure => failure.Transaction).Distinct(StringComparer.Ordinal).ToList();
        var why = lost.Count == 0 ? "" : $" Revit said: {lost[0].Message}{(lost.Count > 1 ? $" (and {lost.Count - 1} more)" : "")}";
        if (mode == ScriptPermissionMode.ReadOnly)
            return (total == 0 ? "ReadOnly run: it would change no element." : $"ReadOnly run: it would change {counts}. Nothing was kept.")
                   + (lost.Count == 0 ? "" : $" Revit raised {lost.Count} failure{(lost.Count == 1 ? "" : "s")}.{why}");
        if (rolledBackWhole)
            return commits == 0 ? $"The script did not finish. No element changed in {where}."
                : $"The script did not finish, so the run was rolled back and nothing changed in {where}: it had committed {counts} in {commits} transaction{(commits == 1 ? "" : "s")} there, and none of that is in it.";
        var rolledBack = lostNames.Count == 0 ? ""
            : $" Revit rolled back {lostNames.Count} transaction{(lostNames.Count == 1 ? "" : "s")} ({string.Join(", ", lostNames.Select(name => $"'{name}'"))}).{why}";
        if (commits == 0)
            return lostNames.Count == 0 ? (failed ? $"The script did not finish. No element changed in {where}." : "No element changed.")
                : $"Nothing changed: Revit rolled back every transaction this run tried to commit ({string.Join(", ", lostNames.Select(name => $"'{name}'"))}).{why}";
        var entry = undo is not null ? $" One undo entry: '{undo}'."
            : ungrouped is not null ? $" {commits} undo entries, not one: {ungrouped}"
            : "";
        var lead = failed ? $"The script did not finish, and what it had committed is still in {where}:" : "Changed";
        return $"{lead} {counts} in {commits} transaction{(commits == 1 ? "" : "s")}.{entry}{rolledBack}";
    }
}
