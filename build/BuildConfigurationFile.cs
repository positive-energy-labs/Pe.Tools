using System.Text.Json;
using System.Xml.Linq;
using Pe.Shared.RevitVersions;

namespace Build;

internal static class BuildConfigurationFile {
    private const string FilePath = "Directory.Build.props";

    public static BuildMatrix LoadMatrix(string repositoryRoot) {
        var document = LoadDocument(repositoryRoot);
        var defaultYear = ParseYear(RequireValue(document, "PeDefaultRevitYear"));
        var specs = RequireValue(document, "PeRevitYears")
            .Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
            .Select(ParseYear)
            .Select(RevitVersionCatalog.RequireDesktopYear)
            .OrderBy(spec => spec.Year)
            .ToArray();
        var defaultSpec = specs.FirstOrDefault(spec => spec.Year == defaultYear)
            ?? throw new InvalidOperationException($"Default Revit year '{defaultYear}' is not listed in {FilePath}.");
        var revitDebugConfigurations = specs
            .Select(spec => FormatConfiguration("Debug", spec))
            .ToArray();
        var revitReleaseConfigurations = specs
            .Select(spec => FormatConfiguration("Release", spec))
            .ToArray();
        var desktopPackConfigurations = LoadDesktopPackConfigurations(repositoryRoot, specs);
        var revitTestConfigurations = specs
            .Select(spec => $"{FormatConfiguration("Debug", spec)}.Tests")
            .Concat(specs.Select(spec => $"{FormatConfiguration("Release", spec)}.Tests"))
            .ToArray();

        return new BuildMatrix(
            FormatConfiguration("Debug", defaultSpec),
            revitReleaseConfigurations,
            desktopPackConfigurations,
            specs.Where(spec => spec.SupportsDesignAutomation).Select(spec => FormatConfiguration("Release", spec)).ToArray(),
            [.. revitDebugConfigurations, .. revitReleaseConfigurations, .. revitTestConfigurations]
        );
    }

    private static string[] LoadDesktopPackConfigurations(string repositoryRoot, IReadOnlyList<RevitVersionSpec> specs) {
        const string manifest = "product.payloads.json";
        using var document = JsonDocument.Parse(File.ReadAllText(Path.Combine(repositoryRoot, manifest)));
        var years = document.RootElement.GetProperty("years").EnumerateArray()
            .Select(value => value.GetString())
            .ToArray();
        var selected = specs.Where(spec => years.Contains(spec.Year.ToString())).ToArray();
        if (selected.Length == 0 || selected.Length != years.Length)
            throw new InvalidOperationException($"'{manifest}' must declare a nonempty list of distinct years from {FilePath}.");

        return selected.Select(spec => FormatConfiguration("Release", spec)).ToArray();
    }

    private static XDocument LoadDocument(string repositoryRoot) {
        var path = Path.Combine(repositoryRoot, FilePath);
        return XDocument.Load(path);
    }

    private static string RequireValue(XDocument document, string propertyName) {
        var value = document.Descendants()
            .FirstOrDefault(element => string.Equals(element.Name.LocalName, propertyName, StringComparison.Ordinal))
            ?.Value
            .Trim();

        return string.IsNullOrWhiteSpace(value)
            ? throw new InvalidOperationException($"Required build property '{propertyName}' was not found in {FilePath}.")
            : value;
    }

    private static string FormatConfiguration(string buildKind, RevitVersionSpec spec) =>
        $"{buildKind}.{spec.ConfigurationSuffix}";

    private static int ParseYear(string value) =>
        int.TryParse(value, out var result)
            ? result
            : throw new InvalidOperationException($"Unsupported Revit year '{value}' in {FilePath}.");
}
