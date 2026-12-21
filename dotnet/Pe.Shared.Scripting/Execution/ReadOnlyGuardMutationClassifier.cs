namespace Pe.Shared.Scripting.Execution;

public static class ReadOnlyGuardMutationClassifier
{
    public static bool EscapedGuard(IEnumerable<string> transactionNames, string guardTransactionName) =>
        transactionNames.Any(name =>
            !string.IsNullOrWhiteSpace(name) &&
            !string.Equals(name, guardTransactionName, StringComparison.Ordinal));
}
