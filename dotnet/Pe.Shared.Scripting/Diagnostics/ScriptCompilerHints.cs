using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using System.Text.RegularExpressions;

namespace Pe.Shared.Scripting.Diagnostics;

internal sealed class ScriptCompilerHints(CSharpCompilation compilation, CancellationToken token) {
    private static readonly SymbolDisplayFormat Signature = SymbolDisplayFormat.MinimallyQualifiedFormat
        .WithMemberOptions(SymbolDisplayMemberOptions.IncludeContainingType | SymbolDisplayMemberOptions.IncludeType |
            SymbolDisplayMemberOptions.IncludeParameters | SymbolDisplayMemberOptions.IncludeModifiers)
        .WithParameterOptions(SymbolDisplayParameterOptions.IncludeType | SymbolDisplayParameterOptions.IncludeName |
            SymbolDisplayParameterOptions.IncludeParamsRefOut | SymbolDisplayParameterOptions.IncludeDefaultValue);
    private int _remaining = 8;

    public string For(Diagnostic diagnostic) {
        if (diagnostic.Severity != DiagnosticSeverity.Error || diagnostic.Location.SourceTree is not { } tree ||
            this._remaining <= 0) return "";
        var node = tree.GetRoot(token).FindToken(diagnostic.Location.SourceSpan.Start).Parent;
        if (node == null) return "";
        var model = compilation.GetSemanticModel(tree);
        var position = node.SpanStart;
        var name = node is MemberBindingExpressionSyntax binding ? binding.Name : node as SimpleNameSyntax;
        string hint;
        switch (diagnostic.Id) {
            case "CS0103" or "CS0246" when name != null:
                hint = this.Unknown(model, name, diagnostic.Id == "CS0246");
                break;
            case "CS0127" when model.GetEnclosingSymbol(position, token) is IMethodSymbol { Name: "Execute" }:
                hint = Signatures("Pass the value to", model.LookupSymbols(position, name: "Result").OfType<IMethodSymbol>());
                break;
            case "CS1061" or "CS0117" when name != null:
                hint = this.Members(model, name, diagnostic.Id == "CS0117");
                break;
            case "CS1501" or "CS1503" or "CS1729" or "CS1739" or "CS7036" or "CS0121" or "CS0305" or "CS0308" or "CS0411":
                var candidates = node.AncestorsAndSelf().OfType<ExpressionSyntax>()
                    .Where(n => n is InvocationExpressionSyntax or BaseObjectCreationExpressionSyntax or ElementAccessExpressionSyntax)
                    .Select(n => model.GetSymbolInfo(n, token).CandidateSymbols)
                    .FirstOrDefault(symbols => symbols.Length > 0);
                if (candidates.IsDefaultOrEmpty) return "";
                hint = Signatures("Signatures", candidates.Where(s => model.IsAccessible(position, s)));
                break;
            default:
                return "";
        }
        this._remaining--;
        return hint;
    }

    private string Unknown(SemanticModel model, SimpleNameSyntax name, bool typeContext) {
        var text = name.Identifier.ValueText;
        var nearby = model.LookupSymbols(name.SpanStart)
            .Where(s => s.Name.Equals(text, StringComparison.OrdinalIgnoreCase) && (!typeContext || s is ITypeSymbol));
        var match = Signatures("In scope", nearby);
        if (match.Length > 0) return match;
        if (!typeContext && (name.Parent is not MemberAccessExpressionSyntax access || access.Expression != name)) return "";

        IEnumerable<INamedTypeSymbol> Find(INamespaceSymbol ns) {
            token.ThrowIfCancellationRequested();
            return ns.GetTypeMembers(text, name.Arity).Concat(ns.GetNamespaceMembers().SelectMany(Find));
        }

        var imports = compilation.SourceModule.ReferencedAssemblySymbols
            .Where(a => a.TypeNames.Contains(text))
            .SelectMany(a => Find(a.GlobalNamespace))
            .Where(t => !t.ContainingNamespace.IsGlobalNamespace && model.IsAccessible(name.SpanStart, t))
            .Select(t => $"{t.ToDisplayString()} — using {t.ContainingNamespace.ToDisplayString()};")
            .Distinct().Take(3).ToArray();
        return imports.Length == 0 ? "" : "\n" + string.Join("\n", imports);
    }

    private string Members(SemanticModel model, SimpleNameSyntax name, bool isStatic) {
        var receiver = name.Parent switch {
            MemberAccessExpressionSyntax access => access.Expression,
            MemberBindingExpressionSyntax binding => binding.FirstAncestorOrSelf<ConditionalAccessExpressionSyntax>()?.Expression,
            _ => null
        };
        if (receiver == null || model.GetTypeInfo(receiver, token).Type is not INamedTypeSymbol type) return "";
        var words = Regex.Split(name.Identifier.ValueText, "(?=[A-Z])").Where(word => word.Length >= 3).Take(8).ToArray();
        var members = model.LookupSymbols(name.SpanStart, type)
            .Where(s => s.IsStatic == isStatic && s.ContainingType?.SpecialType != SpecialType.System_Object && s.CanBeReferencedByName &&
                s is IPropertySymbol or IFieldSymbol or IMethodSymbol { MethodKind: MethodKind.Ordinary })
            .OrderByDescending(s => s.Name.Equals(name.Identifier.ValueText, StringComparison.OrdinalIgnoreCase))
            .ThenByDescending(s => words.Count(word => s.Name.IndexOf(word, StringComparison.OrdinalIgnoreCase) >= 0))
            .ThenByDescending(s => SymbolEqualityComparer.Default.Equals(s.ContainingType, type))
            .ThenBy(s => s.Name, StringComparer.Ordinal);
        return Signatures($"Members of {type}", members);
    }

    private static string Signatures(string heading, IEnumerable<ISymbol> symbols) {
        var lines = symbols.Select(symbol => symbol.ToDisplayString(Signature)).Distinct().Take(8).ToList();
        return lines.Count == 0 ? "" : $"\n{heading}: " + string.Join("; ", lines);
    }
}
