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
    private static readonly CSharpParseOptions ParseOptions = new(LanguageVersion.Latest);
    private readonly IReadOnlyList<string> _defaultUsings = defaultUsings;

    public CSharpCompilation CreateBaseCompilation(
        IReadOnlyList<MetadataReference> metadataReferences,
        IReadOnlyList<string> projectUsings
    ) {
        var usingsTree = CSharpSyntaxTree.ParseText(
            CreateGlobalUsingsSource(this._defaultUsings, projectUsings),
            ParseOptions,
            "__PeScriptUsings.g.cs",
            Encoding.UTF8
        );
        return CSharpCompilation.Create(
            "PeScriptBase",
            [usingsTree],
            metadataReferences,
            CreateCompilationOptions(null)
        );
    }

    public ScriptCompilationResult Compile(
        ScriptSourceSet sourceSet,
        IReadOnlyList<MetadataReference> metadataReferences,
        IReadOnlyList<string> projectUsings,
        CancellationToken cancellationToken = default,
        CSharpCompilation? baseCompilation = null,
        IReadOnlyList<string>? optInDiagnosticIds = null
    ) {
        static SyntaxTree Parse(string content, string name) =>
            CSharpSyntaxTree.ParseText(content, ParseOptions, name, Encoding.UTF8);

        var scriptTrees = sourceSet.Files.Select(file => Parse(file.Content, file.Name)).ToList();
        var declared = new HashSet<string>(scriptTrees.Select(tree => tree.GetCompilationUnitRoot(cancellationToken)).SelectMany(root =>
            root.Members.OfType<BaseTypeDeclarationSyntax>().Select(type => type.Identifier.ValueText)
                .Concat(root.Usings.Select(@using => @using.Alias?.Name.Identifier.ValueText).OfType<string>())));
        bool IsFree(string @using) => !@using.Contains('=') || !declared.Contains(@using.Split('=')[0].Trim());
        var allAliasesFree = this._defaultUsings.All(IsFree) && projectUsings.All(IsFree);

        CSharpCompilation compilation;
        if (baseCompilation is not null && allAliasesFree) {
            compilation = baseCompilation
                .WithAssemblyName($"PeScript_{Guid.NewGuid():N}")
                .AddSyntaxTrees(scriptTrees);
            if (optInDiagnosticIds is { Count: > 0 })
                compilation = compilation.WithOptions(CreateCompilationOptions(optInDiagnosticIds));
        } else {
            var syntaxTrees = new List<SyntaxTree>(scriptTrees.Count + 1) {
                Parse(CreateGlobalUsingsSource(
                    this._defaultUsings.Where(IsFree).ToList(),
                    projectUsings.Where(IsFree).ToList()), "__PeScriptUsings.g.cs")
            };
            syntaxTrees.AddRange(scriptTrees);
            compilation = CSharpCompilation.Create(
                $"PeScript_{Guid.NewGuid():N}",
                syntaxTrees,
                metadataReferences,
                CreateCompilationOptions(optInDiagnosticIds)
            );
        }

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

    private static CSharpCompilationOptions CreateCompilationOptions(IReadOnlyList<string>? optInDiagnosticIds) {
        var options = new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary);
        if (optInDiagnosticIds is { Count: > 0 }) {
            var overrides = optInDiagnosticIds
                .Where(id => !string.IsNullOrWhiteSpace(id))
                .Distinct(StringComparer.Ordinal)
                .ToDictionary(id => id, _ => ReportDiagnostic.Info, StringComparer.Ordinal);
            if (overrides.Count > 0)
                options = options.WithSpecificDiagnosticOptions(overrides);
        }
        return options;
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
