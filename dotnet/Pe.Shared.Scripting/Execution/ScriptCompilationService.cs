using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Emit;
using Pe.Shared.Scripting.Diagnostics;
using System.Text;

namespace Pe.Shared.Scripting.Execution;

public sealed class ScriptCompilationService(
    IReadOnlyList<string> defaultUsings
) {
    private readonly IReadOnlyList<string> _defaultUsings = defaultUsings;

    public ScriptCompilationResult Compile(
        ScriptSourceSet sourceSet,
        IReadOnlyList<MetadataReference> metadataReferences,
        IReadOnlyList<string> projectUsings,
        CancellationToken cancellationToken = default
    ) {
        static SyntaxTree Parse(string content, string name) =>
            CSharpSyntaxTree.ParseText(content, new CSharpParseOptions(LanguageVersion.Latest), name, Encoding.UTF8);

        var syntaxTrees = sourceSet.Files.Select(file => Parse(file.Content, file.Name)).ToList();
        var declared = new HashSet<string>(syntaxTrees.Select(tree => tree.GetCompilationUnitRoot(cancellationToken)).SelectMany(root =>
            root.Members.OfType<BaseTypeDeclarationSyntax>().Select(type => type.Identifier.ValueText)
                .Concat(root.Usings.Select(@using => @using.Alias?.Name.Identifier.ValueText).OfType<string>())));
        bool IsFree(string @using) => !@using.Contains('=') || !declared.Contains(@using.Split('=')[0].Trim());
        syntaxTrees.Insert(0, Parse(CreateGlobalUsingsSource(
            this._defaultUsings.Where(IsFree).ToList(), projectUsings.Where(IsFree).ToList()), "__PeScriptUsings.g.cs"));

        var compilation = CSharpCompilation.Create(
            $"PeScript_{Guid.NewGuid():N}",
            syntaxTrees,
            metadataReferences,
            new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
        );

        using var assemblyStream = new MemoryStream();
        var emitResult = compilation.Emit(assemblyStream,
            options: new EmitOptions(debugInformationFormat: DebugInformationFormat.Embedded), cancellationToken: cancellationToken);
        if (!emitResult.Success) {
            return new ScriptCompilationResult(
                false,
                null,
                emitResult.Diagnostics
                    .Where(diagnostic => diagnostic.Severity is DiagnosticSeverity.Warning or DiagnosticSeverity.Error)
                    .Select(ScriptDiagnosticFactory.FromRoslynDiagnostic)
                    .ToList()
            );
        }

        return new ScriptCompilationResult(
            true,
            assemblyStream.ToArray(),
            emitResult.Diagnostics
                .Where(diagnostic => diagnostic.Severity == DiagnosticSeverity.Warning)
                .Select(ScriptDiagnosticFactory.FromRoslynDiagnostic)
                .ToList()
        );
    }

    public static string CreateGlobalUsingsSource(
        IReadOnlyList<string> defaultUsings,
        IReadOnlyList<string> projectUsings
    ) {
        var builder = new StringBuilder();
        foreach (var @using in defaultUsings
                     .Concat(projectUsings)
                     .Distinct(StringComparer.Ordinal))
            _ = builder.AppendLine($"global using {@using};");
        return builder.ToString();
    }
}
