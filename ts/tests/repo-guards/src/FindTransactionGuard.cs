#:package Microsoft.CodeAnalysis.CSharp@4.11.0
#:property RestoreSources=https://api.nuget.org/v3/index.json
// RestoreSources: the guard needs only nuget.org, and the checkout nuget.config also names a
// Windows-path SDK feed that fails restore on Linux when the package cache is empty.

using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

// Direct transaction primitives and repo APIs that open transactions in the current Revit turn.
HashSet<string> forbidden = [
    "Transaction", "SubTransaction", "TransactionGroup", "DocumentSandbox",
    "Transact", "Commit", "Temporarily", "BeginCommit", "BeginRollback",
    "StartTransaction", "EnsureInTransaction", "RunInTransaction", "WithTransaction",
    "BoxInThreeD", "PromptForFamilyInstancePlacement"
];
var handlers = 0;
var violations = 0;
while (Console.ReadLine() is { Length: > 0 } path) {
    var source = File.ReadAllText(path);
    if (!source.Contains("Navigate") && !source.Contains("Handoff")) continue;
    var root = CSharpSyntaxTree.ParseText(source, path: path).GetCompilationUnitRoot();
    var aliases = root.DescendantNodes().OfType<UsingDirectiveSyntax>()
        .Where(directive => directive.Alias is not null)
        .ToLookup(directive => directive.Alias!.Name.Identifier.ValueText,
            directive => directive.NamespaceOrType.GetLastToken().ValueText);
    bool HasName(string name, Func<string, bool> matches) => matches(name) || aliases[name].Any(matches);
    foreach (var method in root.DescendantNodes().OfType<MethodDeclarationSyntax>()) {
        if (!method.AttributeLists.SelectMany(list => list.Attributes)
                .Any(attribute => HasName(attribute.Name.GetLastToken().ValueText, name => name is "Op" or "OpAttribute")) ||
            !method.ParameterList.Parameters.Any(parameter =>
                parameter.Type is { } type && HasName(type.GetLastToken().ValueText, name => name is "Navigate" or "Handoff")))
            continue;
        handlers++;
        foreach (var token in method.DescendantTokens().Where(token =>
                     token.RawKind == (int)SyntaxKind.IdentifierToken && HasName(token.ValueText, forbidden.Contains))) {
            violations++;
            var line = token.GetLocation().GetLineSpan().StartLinePosition.Line + 1;
            Console.Error.WriteLine($"{path}:{line}: {method.Identifier.ValueText} references {token.ValueText} in a transaction-free op.");
        }
    }
}

if (handlers == 0) Console.Error.WriteLine("No Navigate or Handoff handlers were found.");
return violations == 0 && handlers > 0 ? 0 : 1;
