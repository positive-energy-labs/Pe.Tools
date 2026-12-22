#:package Microsoft.CodeAnalysis.CSharp@5.6.0
#:property RestoreSources=https://api.nuget.org/v3/index.json
#:property PublishAot=false

using System.Text;
using System.Text.Json;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.Text;

var configurations = (
    from year in Enumerable.Range(2023, 4)
    from mode in new[] { "DEBUG", "RELEASE" }
    let framework = year < 2025
        ? new[] { "NETFRAMEWORK", "NET48", "NET48_OR_GREATER" }
        : new[] { "NET", "NET8_0", "NET8_0_OR_GREATER", "NET7_0_OR_GREATER", "NET6_0_OR_GREATER", "NET5_0_OR_GREATER" }
    let versions = Enumerable.Range(2023, year - 2022).Select(v => $"REVIT{v}_OR_GREATER")
    select new CSharpParseOptions(LanguageVersion.Preview, DocumentationMode.None,
        preprocessorSymbols: [.. framework, .. versions, $"REVIT{year}", mode])
).ToArray();

foreach (var path in JsonSerializer.Deserialize<string[]>(Console.In.ReadToEnd())!) {
    var source = Encoding.UTF8.GetString(File.ReadAllBytes(path));
    var spans = new HashSet<TextSpan>();
    HashSet<TextSpan>? alwaysDisabled = null;
    HashSet<TextSpan> Collect(string text, CSharpParseOptions options, int offset = 0) {
        var root = CSharpSyntaxTree.ParseText(text, options).GetRoot();
        var disabled = new HashSet<TextSpan>();
        foreach (var trivia in root.DescendantTrivia(descendIntoTrivia: true)) {
            if (trivia.Kind() is SyntaxKind.SingleLineCommentTrivia or SyntaxKind.MultiLineCommentTrivia
                or SyntaxKind.RegionDirectiveTrivia or SyntaxKind.EndRegionDirectiveTrivia)
                spans.Add(new TextSpan(offset + trivia.SpanStart, trivia.Span.Length));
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
        spans = spans.OrderBy(s => s.Start).Select(s => new { start = s.Start, end = s.End })
    }));
}
