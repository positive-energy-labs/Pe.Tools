namespace Build;

public sealed record BuildMatrix(
    string DefaultRevitConfiguration,
    IReadOnlyList<string> CompileRevitConfigurations,
    IReadOnlyList<string> PackConfigurations,
    IReadOnlyList<string> SolutionConfigurations
) {
    public string[] ResolveConfigurations(BuildConfigurationGroup group, string? explicitConfiguration) {
        if (!string.IsNullOrWhiteSpace(explicitConfiguration)) {
            if (!this.SolutionConfigurations.Contains(explicitConfiguration, StringComparer.OrdinalIgnoreCase))
                throw new InvalidOperationException($"Unsupported solution configuration '{explicitConfiguration}'.");

            return [explicitConfiguration];
        }

        return group switch {
            BuildConfigurationGroup.CompileRevit => [.. this.CompileRevitConfigurations],
            BuildConfigurationGroup.Pack => [.. this.PackConfigurations],
            _ => throw new ArgumentOutOfRangeException(nameof(group), group, null)
        };
    }

    public string ResolveOperatorConfiguration(string? explicitConfiguration) =>
        string.IsNullOrWhiteSpace(explicitConfiguration) ? this.DefaultRevitConfiguration : explicitConfiguration;
}
