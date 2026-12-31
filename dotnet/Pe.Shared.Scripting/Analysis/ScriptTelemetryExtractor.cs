using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Pe.Shared.HostContracts.Run;

namespace Pe.Shared.Scripting.Analysis;

internal sealed class ScriptTelemetryExtractor(ISet<string>? references) {
    private static readonly SymbolDisplayFormat TypePath = new(typeQualificationStyle: SymbolDisplayTypeQualificationStyle.NameAndContainingTypesAndNamespaces);
    private readonly SortedSet<string> _pe = new(StringComparer.Ordinal);
    private readonly SortedSet<string> _revit = new(StringComparer.Ordinal);
    private readonly SortedSet<string> _experimental = new(StringComparer.Ordinal);

    public bool MayEnableNetworkCalculations { get; private set; }

    public RunTelemetry Result() => new([.. this._pe], [.. this._revit], [.. this._experimental]);

    public void Visit(SemanticModel model, SyntaxNode root, CancellationToken token) {
        foreach (var node in root.DescendantNodes(n => n is not UsingDirectiveSyntax)) {
            if (node is not (SimpleNameSyntax or BaseObjectCreationExpressionSyntax or ElementAccessExpressionSyntax
                or BinaryExpressionSyntax or PrefixUnaryExpressionSyntax or ElementBindingExpressionSyntax)) continue;
            if (node is IdentifierNameSyntax { IsVar: true } || node.Parent is NameColonSyntax or NameEqualsSyntax) continue;
            var symbol = model.GetSymbolInfo(node, token).Symbol;
            if (symbol is IMethodSymbol method) symbol = method.ReducedFrom ?? method;
            if (symbol is not (INamedTypeSymbol or IMethodSymbol or IPropertySymbol or IFieldSymbol or IEventSymbol)) continue;
            symbol = symbol.OriginalDefinition;
            var assembly = symbol.ContainingAssembly;
            if (assembly is null || SymbolEqualityComparer.Default.Equals(assembly, model.Compilation.Assembly)) continue;
            var type = symbol as INamedTypeSymbol ?? symbol.ContainingType;
            if (type is null) continue;
            var pe = assembly.Identity.Name.StartsWith("Pe.", StringComparison.Ordinal);
            if (!pe && assembly.Identity.Name is not ("RevitAPI" or "RevitAPIUI")) continue;
            if (references is not null && (model.Compilation.GetMetadataReference(assembly) is not PortableExecutableReference { FilePath: { } file }
                || !references.Contains(file))) continue;
            var path = type.ToDisplayString(TypePath);
            if (!path.StartsWith(pe ? "Pe." : "Autodesk.Revit.", StringComparison.Ordinal)) continue;

            if (((symbol.Name, path) is ("NetworkBasedCalculations", "Autodesk.Revit.DB.Mechanical.DuctSettings")
                or ("AnalysisForClosedLoopHydronicPipingNetworks", "Autodesk.Revit.DB.Plumbing.PipeSettings")) &&
                node.Parent is MemberAccessExpressionSyntax { Parent: AssignmentExpressionSyntax assignment } access &&
                assignment.Left == access && (!assignment.IsKind(SyntaxKind.SimpleAssignmentExpression) ||
                    model.GetConstantValue(assignment.Right, token) is not { HasValue: true, Value: false }))
                this.MayEnableNetworkCalculations = true;

            for (ISymbol? current = symbol; current is not null; current = current.ContainingType)
                this.Inspect(current);
            if (symbol is INamedTypeSymbol && node.Parent is MemberAccessExpressionSyntax or ObjectCreationExpressionSyntax) continue;
            var suffix = symbol switch {
                INamedTypeSymbol => "",
                IMethodSymbol { MethodKind: MethodKind.Constructor } => pe ? "" : ".ctor",
                IPropertySymbol { IsIndexer: true } => ".Item",
                _ => "." + symbol.Name
            };
            if (pe) this._pe.Add("cs:" + path + suffix);
            else this._revit.Add("revit-api:" + type.Name + suffix);
        }
    }

    private void Inspect(ISymbol symbol) {
        foreach (var attr in symbol.GetAttributes())
            if (attr.AttributeClass?.ToDisplayString() == "System.Diagnostics.CodeAnalysis.ExperimentalAttribute" &&
                attr.ConstructorArguments is [{ Value: string id }] && id.StartsWith("PE_", StringComparison.Ordinal))
                this._experimental.Add(id);
    }
}
