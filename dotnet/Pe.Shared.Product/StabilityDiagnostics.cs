namespace Pe.Shared.Product;

public static class StabilityDiagnostics {
    public const string AlphaPrefix = "PE_ALPHA_";
    public const string BetaPrefix = "PE_BETA_";
    public const string AlphaFlavor = "alpha";
    public const string BetaFlavor = "beta";

    public static bool IsExperimentalDiagnosticId(string? diagnosticId) =>
        TryGetFlavor(diagnosticId) is not null;

    public static string? TryGetFlavor(string? diagnosticId) {
        if (string.IsNullOrWhiteSpace(diagnosticId))
            return null;

        if (HasValidSuffix(diagnosticId!, AlphaPrefix))
            return AlphaFlavor;
        if (HasValidSuffix(diagnosticId!, BetaPrefix))
            return BetaFlavor;
        return null;
    }

    public static string FormatDiagnosticId(string flavor, string area) {
        var prefix = flavor switch {
            AlphaFlavor => AlphaPrefix,
            BetaFlavor => BetaPrefix,
            _ => throw new ArgumentOutOfRangeException(nameof(flavor), flavor, "Flavor must be 'alpha' or 'beta'.")
        };
        if (string.IsNullOrWhiteSpace(area))
            throw new ArgumentException("Area must not be empty.", nameof(area));

        var normalized = area.Trim().ToUpperInvariant();
        if (!IsValidAreaSegment(normalized))
            throw new ArgumentException("Area must use only uppercase ASCII letters, digits, or underscores.", nameof(area));
        return prefix + normalized;
    }

    private static bool HasValidSuffix(string diagnosticId, string prefix) {
        if (!diagnosticId.StartsWith(prefix, StringComparison.Ordinal) || diagnosticId.Length <= prefix.Length)
            return false;
        return IsValidAreaSegment(diagnosticId.Substring(prefix.Length));
    }

    private static bool IsValidAreaSegment(string segment) {
        foreach (var ch in segment) {
            if (!((ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch == '_'))
                return false;
        }
        return segment.Length > 0 && segment[0] != '_';
    }
}
