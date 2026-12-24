using Pe.Shared.HostContracts.Scripting;

namespace Pe.Shared.HostContracts.Operations;

public sealed record FamilyRunSettlement(PodRunOutcome Outcome, string? Reason, IReadOnlyList<(string Subject, string Message)> Failures) {
    public const string Cancelled = "Cancelled";

    public static FamilyRunSettlement Of(FamilyFoundryApplyData data) {
        var failures = data.Diagnostics.Select(d => (Subject: d.Code, d.Message))
            .Concat(data.Receipts.Where(r => !r.Success).Select(r => (
                Subject: r.FamilyName,
                Message: string.Join(Environment.NewLine, new[] { r.Error }.Concat(r.Errors).OfType<string>().Where(m => m.Length > 0).DefaultIfEmpty("failed with no message")))))
            .ToList();
        var outcome = data.Diagnostics.Any(d => d.Code == Cancelled) ? PodRunOutcome.Cancelled
            : failures.Count == 0 && data.Receipts.Count != 0 ? PodRunOutcome.Succeeded : PodRunOutcome.Failed;
        return new(outcome, ReasonOf(data, failures), failures);
    }

    private static string? ReasonOf(FamilyFoundryApplyData data, IReadOnlyList<(string Subject, string Message)> failures) {
        if (failures.Count == 0) return data.Receipts.Count == 0 ? "No family was processed." : null;
        var (subject, message) = failures[0];
        var line = message.Split('\n')[0].Trim();
        var cause = line.LastIndexOf("Exception: ", StringComparison.Ordinal) is var at and >= 0 ? line[(at + "Exception: ".Length)..] : line;
        var failed = data.Receipts.Count(r => !r.Success);
        return failed == 0 ? $"{subject}: {cause}" : $"{failed} of {data.Receipts.Count} families failed; the first, {subject}: {cause}";
    }
}
