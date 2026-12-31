using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Pe.Shared.Scripting.Execution;

namespace Pe.Shared.Scripting.Analysis;

public sealed class ScriptEntryPointResolver(
    string baseContainerTypeName
) {
    private readonly string _baseContainerTypeName = baseContainerTypeName;

    public IReadOnlyList<string> ResolveEntryPointContainerTypeNames(ScriptSourceSet sourceSet) {
        var entryPointSource = sourceSet.Files.FirstOrDefault(file =>
            string.Equals(file.Name, sourceSet.EntryPointSourceName, StringComparison.OrdinalIgnoreCase));
        if (entryPointSource == null)
            return [];

        var root = CSharpSyntaxTree.ParseText(entryPointSource.Content).GetCompilationUnitRoot();
        return ResolveContainerDeclarations(root)
            .Select(GetFullTypeName)
            .ToList();
    }

    public bool IsStatementBody(string sourceContent) =>
        IsStatementBody(CSharpSyntaxTree.ParseText(sourceContent).GetCompilationUnitRoot());

    private static bool IsStatementBody(CompilationUnitSyntax root) =>
        root.Members.Any(member => member is GlobalStatementSyntax);

    public string WrapStatementBody(string sourceContent) {
        var root = CSharpSyntaxTree.ParseText(sourceContent).GetCompilationUnitRoot();
        if (!IsStatementBody(root))
            return sourceContent;

        var lines = root.SyntaxTree.GetText().Lines;
        string At(int position) => $"\n#line {lines.GetLinePosition(position).Line + 1}\n";
        string Indent(int position) => new(' ', lines.GetLinePosition(position).Character);
        string Written(SyntaxNodeOrToken part) =>
            At(part.FullSpan.Start) + Indent(part.FullSpan.Start) + part.ToFullString();
        string WrittenGlobal(GlobalStatementSyntax member) {
            var returns = member.DescendantNodes()
                .OfType<ReturnStatementSyntax>()
                .Where(ret => IsTopLevelReturn(ret, member))
                .OrderBy(ret => ret.SpanStart)
                .ToList();
            if (returns.Count == 0) return Written(member);
            var sb = new System.Text.StringBuilder();
            _ = sb.Append(At(member.FullSpan.Start)).Append(Indent(member.FullSpan.Start));
            var cursor = member.FullSpan.Start;
            foreach (var ret in returns) {
                var expr = ret.Expression!;
                _ = sb.Append(sourceContent, cursor, ret.SpanStart - cursor)
                    .Append("{ this.Result(").Append(At(expr.SpanStart)).Append(Indent(expr.SpanStart))
                    .Append(sourceContent, expr.SpanStart, expr.Span.Length)
                    .Append("); return; }").Append(At(ret.Span.End)).Append(Indent(ret.Span.End));
                cursor = ret.Span.End;
            }
            return sb.Append(sourceContent, cursor, member.FullSpan.End - cursor).ToString();
        }

        return sourceContent.Substring(0, root.Members[0].FullSpan.Start)
            + $"\npublic sealed class InlineScript : {this._baseContainerTypeName} {{ public override void Execute() {{"
            + string.Concat(root.Members.OfType<GlobalStatementSyntax>().Select(WrittenGlobal))
            + At(root.Members.Last(member => member is GlobalStatementSyntax).Span.End) + "}}"
            + string.Concat(root.Members.Where(member => member is not GlobalStatementSyntax).Select(member => Written(member)))
            + Written(root.EndOfFileToken);
    }

    private static bool IsTopLevelReturn(ReturnStatementSyntax ret, GlobalStatementSyntax global) {
        if (ret.Expression is null || ret.SemicolonToken.IsMissing) return false;
        for (var parent = ret.Parent; parent is not null && parent != global; parent = parent.Parent)
            if (parent is LocalFunctionStatementSyntax or AnonymousFunctionExpressionSyntax
                or BaseMethodDeclarationSyntax or AccessorDeclarationSyntax or BaseTypeDeclarationSyntax)
                return false;
        return true;
    }

    private IEnumerable<ClassDeclarationSyntax> ResolveContainerDeclarations(CompilationUnitSyntax root) => root.DescendantNodes()
        .OfType<ClassDeclarationSyntax>()
        .Where(IsContainerDeclaration);

    private bool IsContainerDeclaration(ClassDeclarationSyntax declaration) =>
        declaration.Modifiers.Any(SyntaxKind.AbstractKeyword) == false &&
        declaration.BaseList?.Types.Any(type =>
            type.Type.ToString().Equals(this._baseContainerTypeName, StringComparison.Ordinal) ||
            type.Type.ToString().EndsWith($".{this._baseContainerTypeName}", StringComparison.Ordinal)) == true;

    private static string GetFullTypeName(ClassDeclarationSyntax declaration) {
        var ancestors = declaration.Ancestors().Reverse().ToList();
        var namespaces = ancestors.OfType<BaseNamespaceDeclarationSyntax>().Select(node => node.Name.ToString());
        var classes = ancestors.OfType<TypeDeclarationSyntax>().Select(node => node.Identifier.ValueText);
        var nested = string.Join("+", classes.Append(declaration.Identifier.ValueText));
        return string.Join(".", namespaces.Append(nested));
    }
}
