using System.Xml.Linq;

namespace Pe.Revit.Scripting.References;

public sealed class CsProjReader {
    internal ScriptProjectFileModel Read(
        string projectContent,
        string? projectDirectory = null
    ) {
        if (string.IsNullOrWhiteSpace(projectContent))
            projectContent = "<Project />";

        var document = XDocument.Parse(projectContent, LoadOptions.PreserveWhitespace);

        return new ScriptProjectFileModel(
            projectContent,
            projectDirectory,
            this.ReadTargetFramework(document),
            this.ReadReferences(document),
            this.ReadPackageReferences(document),
            this.ReadUsings(document)
        );
    }

    private string ReadTargetFramework(XDocument document) {
        var targetFramework = document
            .Descendants()
            .FirstOrDefault(node => node.Name.LocalName == "TargetFramework")
            ?.Value
            ?.Trim();
        if (!string.IsNullOrWhiteSpace(targetFramework))
            return targetFramework;

        var targetFrameworks = document
            .Descendants()
            .FirstOrDefault(node => node.Name.LocalName == "TargetFrameworks")
            ?.Value
            ?.Split(new[] { ';' }, StringSplitOptions.RemoveEmptyEntries)
            .Select(value => value.Trim())
            .FirstOrDefault();

        return targetFrameworks ?? string.Empty;
    }

    private IReadOnlyList<ScriptReferenceDeclaration> ReadReferences(XDocument document) =>
        document
            .Descendants()
            .Where(node => node.Name.LocalName == "Reference")
            .Select(node => new ScriptReferenceDeclaration(
                node.Attribute("Include")?.Value?.Trim() ?? string.Empty,
                node.Elements().FirstOrDefault(child => child.Name.LocalName == "HintPath")?.Value?.Trim() ??
                string.Empty,
                string.Equals(
                    node.Elements().FirstOrDefault(child => child.Name.LocalName == "Private")?.Value?.Trim(),
                    "false",
                    StringComparison.OrdinalIgnoreCase
                )
            ))
            .Where(reference => !string.IsNullOrWhiteSpace(reference.HintPath))
            .ToList();

    private IReadOnlyList<ScriptPackageReference> ReadPackageReferences(XDocument document) =>
        document
            .Descendants()
            .Where(node => node.Name.LocalName == "PackageReference")
            .Select(node => new ScriptPackageReference(
                node.Attribute("Include")?.Value?.Trim() ?? string.Empty,
                node.Attribute("Version")?.Value?.Trim()
                ?? node.Elements().FirstOrDefault(child => child.Name.LocalName == "Version")?.Value?.Trim()
            ))
            .Where(reference => !string.IsNullOrWhiteSpace(reference.Include))
            .ToList();

    private IReadOnlyList<string> ReadUsings(XDocument document) =>
        document
            .Descendants()
            .Where(node => node.Name.LocalName == "Using")
            .Select(node => (Name: node.Attribute("Include")?.Value.Trim(), Alias: node.Attribute("Alias")?.Value.Trim()))
            .Where(@using => !string.IsNullOrWhiteSpace(@using.Name))
            .Select(@using => string.IsNullOrWhiteSpace(@using.Alias) ? @using.Name! : $"{@using.Alias} = {@using.Name}")
            .Distinct(StringComparer.Ordinal)
            .ToList();
}
