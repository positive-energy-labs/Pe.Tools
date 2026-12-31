using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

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
            case "CS0433":
                hint = "\nRemove or replace one conflicting reference before fixing follow-on errors. Qualifying the namespace cannot distinguish these assemblies.";
                break;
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
        var scope = model.LookupSymbols(name.SpanStart);
        var nearby = scope
            .Where(s => s.Name.Equals(text, StringComparison.OrdinalIgnoreCase) && (!typeContext || s is ITypeSymbol));
        var match = Signatures("In scope", nearby);
        if (typeContext && match.Length > 0) return match;
        var objects = "";
        if (!typeContext) {
            var properties = scope.OfType<IPropertySymbol>()
                .Where(p => !p.IsStatic && p.ContainingType.Name == "PeScriptContainer" && p.CanBeReferencedByName)
                .ToArray();
            if (match.Length > 0 && !properties.Any(p => p.Type.Name.Equals(text, StringComparison.OrdinalIgnoreCase)))
                return match;
            if (properties.Length > 0 && model.GetEnclosingSymbol(name.SpanStart, token)?.IsStatic == false)
                objects = "\nScript objects: " + string.Join(", ", properties.Select(p =>
                    $"{p.Type.ToDisplayString(SymbolDisplayFormat.MinimallyQualifiedFormat)} {p.Name}"));
            if (match.Length > 0) return objects.Length > 0 ? objects : match;
            if (name.Parent is not MemberAccessExpressionSyntax access || access.Expression != name) return objects;
        }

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
        return imports.Length == 0 ? objects : "\n" + string.Join("\n", imports);
    }

    private string Members(SemanticModel model, SimpleNameSyntax name, bool isStatic) {
        var receiver = name.Parent switch {
            MemberAccessExpressionSyntax access => access.Expression,
            MemberBindingExpressionSyntax binding => binding.FirstAncestorOrSelf<ConditionalAccessExpressionSyntax>()?.Expression,
            _ => null
        };
        if (receiver == null || model.GetTypeInfo(receiver, token).Type is not INamedTypeSymbol type) return "";
        if (type.TypeKind == TypeKind.Error) return "";
        var text = name.Identifier.ValueText;
        bool Usable(ISymbol s) => s.IsStatic == isStatic && s.CanBeReferencedByName &&
            s is IPropertySymbol or IFieldSymbol or IMethodSymbol { MethodKind: MethodKind.Ordinary };

        IEnumerable<INamedTypeSymbol> Descendants(INamespaceSymbol ns) {
            token.ThrowIfCancellationRequested();
            foreach (var candidate in ns.GetTypeMembers()) {
                for (var parent = candidate.BaseType; parent != null; parent = parent.BaseType) {
                    if (!SymbolEqualityComparer.Default.Equals(parent, type)) continue;
                    if (model.IsAccessible(name.SpanStart, candidate)) yield return candidate;
                    break;
                }
            }
            foreach (var child in ns.GetNamespaceMembers().SelectMany(Descendants)) yield return child;
        }

        if (!type.IsSealed && type.SpecialType == SpecialType.None && type.ContainingAssembly != null) {
            var exact = Descendants(type.ContainingAssembly.GlobalNamespace).SelectMany(t => t.GetMembers(text))
                .Where(s => Usable(s) && model.IsAccessible(name.SpanStart, s));
            var match = Signatures("Defined on derived types", exact);
            if (match.Length > 0) return match;
        }

        var members = model.LookupSymbols(name.SpanStart, type)
            .Where(s => Usable(s) && Close(text, s.Name))
            .OrderByDescending(s => s.Name.Equals(text, StringComparison.OrdinalIgnoreCase))
            .ThenBy(s => s.Name, StringComparer.Ordinal);
        return Signatures($"Similar members of {type}", members);
    }

    private static bool Close(string a, string b) {
        if (a.Equals(b, StringComparison.OrdinalIgnoreCase)) return true;
        if (Math.Min(a.Length, b.Length) < 4 || Math.Abs(a.Length - b.Length) > 1) return false;
        var i = 0;
        while (i < Math.Min(a.Length, b.Length) && a[i] == b[i]) i++;
        return a.Substring(i + (a.Length >= b.Length ? 1 : 0))
            .Equals(b.Substring(i + (b.Length >= a.Length ? 1 : 0)), StringComparison.OrdinalIgnoreCase);
    }

    private static string Signatures(string heading, IEnumerable<ISymbol> symbols) {
        var lines = symbols.Select(symbol => symbol.ToDisplayString(Signature)).Distinct().Take(8).ToList();
        return lines.Count == 0 ? "" : $"\n{heading}: " + string.Join("; ", lines);
    }
}
