using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Emit;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.Scripting.Analysis;
using Pe.Shared.Scripting.Diagnostics;
using System.Reflection;
using System.Text;

namespace Pe.Shared.Scripting.Execution;

public sealed class ScriptCompilationService(
    IReadOnlyList<string> defaultUsings
) {
    private static readonly CSharpParseOptions ParseOptions = new(LanguageVersion.Latest);
    private readonly IReadOnlyList<string> _defaultUsings = defaultUsings;

    public CSharpCompilation CreateBaseCompilation(IReadOnlyList<MetadataReference> metadataReferences, IReadOnlyList<string> projectUsings) =>
        CSharpCompilation.Create("PeScriptBase",
            [CSharpSyntaxTree.ParseText(CreateGlobalUsingsSource(this._defaultUsings, projectUsings), ParseOptions, "__PeScriptUsings.g.cs", Encoding.UTF8)],
            metadataReferences, CreateCompilationOptions(null));

    public ScriptCompilationResult Compile(
        ScriptSourceSet sourceSet,
        IReadOnlyList<MetadataReference> metadataReferences,
        IReadOnlyList<string> projectUsings,
        CancellationToken cancellationToken = default,
        CSharpCompilation? baseCompilation = null,
        IReadOnlyList<string>? optInDiagnosticIds = null,
        ISet<string>? telemetryReferences = null
    ) {
        static SyntaxTree Parse(string content, string name) =>
            CSharpSyntaxTree.ParseText(content, ParseOptions, name, Encoding.UTF8);

        var syntaxTrees = sourceSet.Files.Select(file => Parse(file.Content, file.Name)).ToList();
        var declared = new HashSet<string>(syntaxTrees.Select(tree => tree.GetCompilationUnitRoot(cancellationToken)).SelectMany(root =>
            root.Members.OfType<BaseTypeDeclarationSyntax>().Select(type => type.Identifier.ValueText)
                .Concat(root.Usings.Select(@using => @using.Alias?.Name.Identifier.ValueText).OfType<string>())));
        bool IsFree(string @using) => !@using.Contains('=') || !declared.Contains(@using.Split('=')[0].Trim());

        CSharpCompilation compilation;
        if (baseCompilation is not null && this._defaultUsings.All(IsFree) && projectUsings.All(IsFree)) {
            compilation = baseCompilation.WithAssemblyName($"PeScript_{Guid.NewGuid():N}").AddSyntaxTrees(syntaxTrees);
            if (optInDiagnosticIds is { Count: > 0 }) compilation = compilation.WithOptions(CreateCompilationOptions(optInDiagnosticIds));
        } else {
            var usings = Parse(CreateGlobalUsingsSource(this._defaultUsings.Where(IsFree).ToList(), projectUsings.Where(IsFree).ToList()), "__PeScriptUsings.g.cs");
            compilation = CSharpCompilation.Create($"PeScript_{Guid.NewGuid():N}", [usings, .. syntaxTrees], metadataReferences, CreateCompilationOptions(optInDiagnosticIds));
        }

        var diagnostics = new List<ScriptDiagnostic>();
        var telemetry = new ScriptTelemetryExtractor(telemetryReferences);
        foreach (var tree in syntaxTrees) {
            var model = compilation.GetSemanticModel(tree);
            var root = tree.GetRoot(cancellationToken);
            TransactionDisposalAnalyzer.Analyze(model, root, diagnostics, cancellationToken);
            telemetry.Visit(model, root, cancellationToken);
        }

        using var assemblyStream = new MemoryStream();
        var emit = diagnostics.Count == 0 ? compilation.Emit(assemblyStream,
            options: new EmitOptions(debugInformationFormat: DebugInformationFormat.Embedded, instrumentationKinds: [InstrumentationKind.ModuleCancellation]), cancellationToken: cancellationToken) : null;
        var hints = new ScriptCompilerHints(compilation, cancellationToken);
        diagnostics.AddRange((emit?.Diagnostics ?? compilation.GetDiagnostics(cancellationToken))
            .Where(d => d.Severity is DiagnosticSeverity.Error or DiagnosticSeverity.Warning ||
                d.Severity == DiagnosticSeverity.Info && d.Id.StartsWith("PE_", StringComparison.Ordinal))
            .Select(d => ScriptDiagnosticFactory.FromRoslynDiagnostic(d, hints.For(d))));
        var result = telemetry.Result();
        foreach (var id in result.ExperimentalDiagnostics)
            if (optInDiagnosticIds?.Contains(id) != true && !diagnostics.Any(d => d.Code == id))
                diagnostics.Add(new("compile", ScriptDiagnosticSeverity.Error, $"Experimental API requires optIn: {id}.", null, id));
        var success = emit?.Success == true && !diagnostics.Any(d => d.Severity == ScriptDiagnosticSeverity.Error);
        return new(success, success ? assemblyStream.ToArray() : null, diagnostics, result) { MayEnableNetworkCalculations = telemetry.MayEnableNetworkCalculations };
    }

    public static void BindCancellation(Assembly script, CancellationToken token) {
        var field = script.GetType("<PrivateImplementationDetails>")?.GetField("ModuleCancellationToken", BindingFlags.Static | BindingFlags.NonPublic | BindingFlags.Public)
            ?? throw new InvalidOperationException("The compiled script has no module cancellation token.");
        field.SetValue(null, token);
    }

    private static CSharpCompilationOptions CreateCompilationOptions(IReadOnlyList<string>? optIn) {
        var opts = new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary);
        var map = optIn?.Where(id => id?.StartsWith("PE_", StringComparison.Ordinal) == true).Distinct(StringComparer.Ordinal).ToDictionary(id => id, _ => ReportDiagnostic.Info, StringComparer.Ordinal);
        return map is { Count: > 0 } ? opts.WithSpecificDiagnosticOptions(map) : opts;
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
