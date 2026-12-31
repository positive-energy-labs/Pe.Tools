namespace Pe.Shared.HostContracts.Scripting;

public static class ScriptFailureText {
    private const int NamedTransactions = 10;

    public static string Of(ExecuteRevitScriptData result) => string.Join("\n", result.Diagnostics
        .Where(diagnostic => diagnostic.Severity == ScriptDiagnosticSeverity.Error)
        .OrderByDescending(diagnostic => diagnostic.Code == "CS0433")
        .Select(diagnostic => diagnostic.Message).Distinct().Prepend(Kept(result)).Where(line => line.Length > 0));

    private static string Kept(ExecuteRevitScriptData result) {
        var others = result.Changes?.OtherDocuments ?? [];
        if (result.Changes is null ? result.ContainerTypeName != null : result.Changes.Kept is null || others.Any(other => other.Kept is null))
            return "Pe.Tools cannot tell which changes Revit kept, so read the model before running it again.";
        var kept = others.Where(other => other.Kept == true)
            .Select(other => Counted(other.Added, other.Modified, other.Deleted, $" in '{other.Title}'", other.Transactions)).ToList();
        if (result.Changes is { Kept: true } changes)
            kept.Insert(0, Counted(changes.Added.Total, changes.Modified.Total, changes.Deleted.Total, "", changes.Transactions));
        return kept.Count == 0 ? "" : $"Revit kept: {string.Join("; ", kept)}.";
    }

    private static string Counted(int added, int modified, int deleted, string where, List<string> transactions) =>
        $"{added} added, {modified} modified, {deleted} deleted{where} (transactions: {string.Join(", ", transactions.Take(NamedTransactions))}"
        + (transactions.Count > NamedTransactions ? $" and {transactions.Count - NamedTransactions} more)" : ")");
}
