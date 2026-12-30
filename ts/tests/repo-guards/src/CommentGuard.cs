#:package Microsoft.CodeAnalysis.CSharp@5.6.0
#:property RestoreSources=https://api.nuget.org/v3/index.json
#:property PublishAot=false

using System.Text;
using System.Text.Json;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Text;

static bool IsPublicMember(MemberDeclarationSyntax member) {
    if (member.Modifiers.Any(SyntaxKind.PublicKeyword)) return true;
    return member.Parent is InterfaceDeclarationSyntax
        && member is MethodDeclarationSyntax or PropertyDeclarationSyntax
        && !member.Modifiers.Any(SyntaxKind.PrivateKeyword)
        && !member.Modifiers.Any(SyntaxKind.InternalKeyword)
        && !member.Modifiers.Any(SyntaxKind.ProtectedKeyword);
}

static bool IsPublicDocTarget(SyntaxTrivia trivia) {
    if (!trivia.IsKind(SyntaxKind.SingleLineDocumentationCommentTrivia)) return false;
    var token = trivia.Token;
    if (token.IsKind(SyntaxKind.None) || !token.LeadingTrivia.Contains(trivia)) return false;
    var node = token.Parent;
    while (node is AttributeListSyntax or AttributeSyntax) node = node.Parent;
    if (node is not MemberDeclarationSyntax member) return false;
    if (member is not (BaseTypeDeclarationSyntax or MethodDeclarationSyntax or PropertyDeclarationSyntax
        or ConstructorDeclarationSyntax or FieldDeclarationSyntax))
        return false;
    if (!IsPublicMember(member)) return false;
    if (member.GetFirstToken() != token) return false;
    for (var ancestor = member.Parent; ancestor is BaseTypeDeclarationSyntax parentType; ancestor = parentType.Parent) {
        if (!parentType.Modifiers.Any(SyntaxKind.PublicKeyword)) return false;
    }
    return true;
}

var configurations = (
    from year in Enumerable.Range(2023, 4)
    from mode in new[] { "DEBUG", "RELEASE" }
    let framework = year < 2025
        ? new[] { "NETFRAMEWORK", "NET48", "NET48_OR_GREATER" }
        : new[] { "NET", "NET8_0", "NET8_0_OR_GREATER", "NET7_0_OR_GREATER", "NET6_0_OR_GREATER", "NET5_0_OR_GREATER" }
    let versions = Enumerable.Range(2023, year - 2022).Select(v => $"REVIT{v}_OR_GREATER")
    select new CSharpParseOptions(LanguageVersion.Preview, DocumentationMode.Parse,
        preprocessorSymbols: [.. framework, .. versions, $"REVIT{year}", mode])
).ToArray();

foreach (var path in JsonSerializer.Deserialize<string[]>(Console.In.ReadToEnd())!) {
    var source = Encoding.UTF8.GetString(File.ReadAllBytes(path));
    var spans = new HashSet<TextSpan>();
    var docSpans = new HashSet<TextSpan>();
    HashSet<TextSpan>? alwaysDisabled = null;
    HashSet<TextSpan> Collect(string text, CSharpParseOptions options, int offset = 0) {
        var root = CSharpSyntaxTree.ParseText(text, options).GetRoot();
        var disabled = new HashSet<TextSpan>();
        foreach (var trivia in root.DescendantTrivia(descendIntoTrivia: true)) {
            if (trivia.IsKind(SyntaxKind.SingleLineDocumentationCommentTrivia)) {
                var full = trivia.FullSpan;
                var end = full.End;
                while (end > full.Start && (text[end - 1] is '\r' or '\n')) end--;
                var span = TextSpan.FromBounds(offset + full.Start, offset + end);
                if (offset == 0 && IsPublicDocTarget(trivia)) docSpans.Add(span);
                else spans.Add(span);
            } else if (trivia.Kind() is SyntaxKind.SingleLineCommentTrivia or SyntaxKind.MultiLineCommentTrivia
                or SyntaxKind.MultiLineDocumentationCommentTrivia
                or SyntaxKind.RegionDirectiveTrivia or SyntaxKind.EndRegionDirectiveTrivia) {
                spans.Add(new TextSpan(offset + trivia.SpanStart, trivia.Span.Length));
            }
            if (trivia.IsKind(SyntaxKind.DisabledTextTrivia)) disabled.Add(trivia.Span);
        }
        return disabled;
    }
    foreach (var options in configurations) {
        var disabled = Collect(source, options);
        if (alwaysDisabled is null) alwaysDisabled = disabled;
        else alwaysDisabled.IntersectWith(disabled);
        if (alwaysDisabled.Count == 0) break;
    }
    foreach (var span in alwaysDisabled!)
        Collect(source.Substring(span.Start, span.Length), configurations[0], span.Start);
    Console.WriteLine(JsonSerializer.Serialize(new {
        path,
        spans = spans.OrderBy(s => s.Start).Select(s => new { start = s.Start, end = s.End }),
        docSpans = docSpans.OrderBy(s => s.Start).Select(s => new { start = s.Start, end = s.End })
    }));
}
