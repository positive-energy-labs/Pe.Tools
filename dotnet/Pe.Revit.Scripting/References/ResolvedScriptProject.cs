using Pe.Shared.HostContracts.Scripting;

namespace Pe.Revit.Scripting.References;

internal sealed record ScriptReferenceDeclaration(
    string Include,
    string HintPath,
    bool IsGenerated = false
);

internal sealed record ScriptPackageReference(
    string Include,
    string? Version
);

internal sealed record ScriptProjectFileModel(
    string ProjectContent,
    string? ProjectDirectory,
    string TargetFramework,
    IReadOnlyList<ScriptReferenceDeclaration> References,
    IReadOnlyList<ScriptPackageReference> PackageReferences,
    IReadOnlyList<string> Usings
);

public sealed record ResolvedScriptProject(
    string ProjectContent,
    string TargetFramework,
    IReadOnlyList<string> CompileReferencePaths,
    IReadOnlyList<string> RuntimeReferencePaths,
    IReadOnlyList<string> Usings,
    IReadOnlyList<ScriptDiagnostic> Diagnostics
) {
    internal ISet<string> GeneratedReferences { get; init; } = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    public bool HasErrors =>
        this.Diagnostics.Any(diagnostic => diagnostic.Severity == ScriptDiagnosticSeverity.Error);
}
