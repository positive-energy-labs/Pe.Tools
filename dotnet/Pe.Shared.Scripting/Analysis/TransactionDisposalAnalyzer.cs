using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Pe.Shared.HostContracts.Scripting;

namespace Pe.Shared.Scripting.Analysis;

internal sealed class TransactionDisposalAnalyzer(SemanticModel model, List<ScriptDiagnostic> diagnostics, CancellationToken token) {
    private const string Disposal = "PE_TX_DISPOSAL";
    private const string Escape = "PE_TX_ESCAPE";

    public static void Analyze(SemanticModel model, SyntaxNode root, List<ScriptDiagnostic> diagnostics, CancellationToken token) {
        var analyzer = new TransactionDisposalAnalyzer(model, diagnostics, token);
        foreach (var creation in root.DescendantNodes().OfType<BaseObjectCreationExpressionSyntax>()) {
            if (model.GetTypeInfo(creation, token).Type is not INamedTypeSymbol {
                Name: "Transaction" or "TransactionGroup" or "SubTransaction", ContainingAssembly.Identity.Name: "RevitAPI"
            } type || type.ContainingNamespace.ToDisplayString() != "Autodesk.Revit.DB") continue;
            analyzer.Check(creation, type.Name);
        }
    }

    private void Check(BaseObjectCreationExpressionSyntax creation, string name) {
        var value = Outer(creation);
        if (value.Parent is UsingStatementSyntax) return;
        var local = this.Owner(value);
        if (local is null) {
            this.Report(this.Escapes(value) ? Escape : Disposal, creation, name);
            return;
        }

        var declaration = local.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax(token);
        var statement = declaration?.Parent?.Parent;
        var managed = value.Parent is EqualsValueClauseSyntax &&
            (statement is UsingStatementSyntax || statement is LocalDeclarationStatementSyntax d && d.UsingKeyword.IsKind(SyntaxKind.UsingKeyword));
        if (!managed && !this.DisposedInFinally(value, local))
            this.Report(Disposal, creation, name);

        var scope = statement as UsingStatementSyntax ?? declaration?.Ancestors().FirstOrDefault(n => n is BlockSyntax or CompilationUnitSyntax);
        if (scope is not null) this.CheckUses(scope, local, name);
    }

    private void CheckUses(SyntaxNode scope, ILocalSymbol owner, string name) {
        var identifiers = scope.DescendantNodes().OfType<IdentifierNameSyntax>().ToLookup(id => id.Identifier.ValueText);
        var pending = new Queue<ILocalSymbol>();
        var seen = new HashSet<ILocalSymbol>(SymbolEqualityComparer.Default);
        pending.Enqueue(owner);
        while (pending.Count > 0) {
            var local = pending.Dequeue();
            if (!seen.Add(local)) continue;
            foreach (var id in identifiers[local.Name]) {
                if (!this.RefersTo(id, local)) continue;
                var value = Outer(id);
                if (!SymbolEqualityComparer.Default.Equals(model.GetEnclosingSymbol(id.SpanStart, token), owner.ContainingSymbol))
                    this.Report(Escape, id, name);
                else if (this.Owner(value) is { } alias) {
                    if (alias.DeclaringSyntaxReferences.Any(r => scope.Span.Contains(r.Span))) pending.Enqueue(alias);
                    else this.Report(Escape, id, name);
                }
                else if (this.Escapes(value)) this.Report(Escape, id, name);
            }
        }
    }

    private ILocalSymbol? Owner(ExpressionSyntax value) => value.Parent switch {
        EqualsValueClauseSyntax { Parent: VariableDeclaratorSyntax variable } => model.GetDeclaredSymbol(variable, token) as ILocalSymbol,
        AssignmentExpressionSyntax assignment when assignment.Right == value && assignment.IsKind(SyntaxKind.SimpleAssignmentExpression)
            => model.GetSymbolInfo(assignment.Left, token).Symbol as ILocalSymbol,
        _ => null
    };

    private bool Escapes(ExpressionSyntax value) => value.Parent switch {
        AssignmentExpressionSyntax a => a.Right == value && model.GetSymbolInfo(a.Left, token).Symbol is not IDiscardSymbol,
        MemberAccessExpressionSyntax member when member.Parent is not InvocationExpressionSyntax =>
            model.GetSymbolInfo(member, token).Symbol is IMethodSymbol,
        IsPatternExpressionSyntax pattern => pattern.Pattern.DescendantNodesAndSelf().Any(n => n is SingleVariableDesignationSyntax),
        ReturnStatementSyntax or YieldStatementSyntax or ArrowExpressionClauseSyntax or AnonymousFunctionExpressionSyntax
            or ArgumentSyntax or InitializerExpressionSyntax or AnonymousObjectMemberDeclaratorSyntax or ExpressionElementSyntax
            or EqualsValueClauseSyntax or RefExpressionSyntax => true,
        _ => false
    };

    private bool DisposedInFinally(ExpressionSyntax value, ILocalSymbol local) {
        TryStatementSyntax? guard = null;
        if (value.Parent is EqualsValueClauseSyntax { Parent.Parent.Parent: LocalDeclarationStatementSyntax { Parent: BlockSyntax block } declaration }
            && declaration.Declaration.Variables.Count == 1) {
            guard = block.Statements.ElementAtOrDefault(block.Statements.IndexOf(declaration) + 1) as TryStatementSyntax;
        } else if (value.Parent is AssignmentExpressionSyntax { Parent: ExpressionStatementSyntax { Parent: BlockSyntax { Parent: TryStatementSyntax parent } } }) {
            guard = parent;
        }
        if (guard?.Finally is null || !this.Disposes(guard.Finally.Block, local)) return false;
        return !guard.DescendantNodes().OfType<AssignmentExpressionSyntax>()
            .Any(a => a.Right != value && this.RefersTo(a.Left, local)) &&
            !guard.DescendantNodes().OfType<ArgumentSyntax>().Any(a => a.RefKindKeyword.RawKind != 0 && this.RefersTo(a.Expression, local));
    }

    private bool Disposes(StatementSyntax statement, ILocalSymbol local) => statement switch {
        BlockSyntax { Statements: [var first, ..] } => this.Disposes(first, local),
        ExpressionStatementSyntax { Expression: InvocationExpressionSyntax {
            Expression: MemberAccessExpressionSyntax { Name.Identifier.ValueText: "Dispose" } member, ArgumentList.Arguments.Count: 0
        } } => this.RefersTo(member.Expression, local),
        ExpressionStatementSyntax { Expression: ConditionalAccessExpressionSyntax {
            WhenNotNull: InvocationExpressionSyntax { Expression: MemberBindingExpressionSyntax { Name.Identifier.ValueText: "Dispose" }, ArgumentList.Arguments.Count: 0 }
        } conditional } => this.RefersTo(conditional.Expression, local),
        IfStatementSyntax check => this.NotNull(check.Condition, local) && this.Disposes(check.Statement, local),
        _ => false
    };

    private bool NotNull(ExpressionSyntax test, ILocalSymbol local) => test switch {
        BinaryExpressionSyntax binary when binary.IsKind(SyntaxKind.NotEqualsExpression) =>
            binary.Right.IsKind(SyntaxKind.NullLiteralExpression) && this.RefersTo(binary.Left, local) ||
            binary.Left.IsKind(SyntaxKind.NullLiteralExpression) && this.RefersTo(binary.Right, local),
        IsPatternExpressionSyntax { Pattern: UnaryPatternSyntax { Pattern: ConstantPatternSyntax { Expression.RawKind: (int)SyntaxKind.NullLiteralExpression } }
            or RecursivePatternSyntax { PropertyPatternClause.Subpatterns.Count: 0, PositionalPatternClause: null, Type: null } } pattern =>
            this.RefersTo(pattern.Expression, local),
        _ => false
    };

    private bool RefersTo(ExpressionSyntax expression, ILocalSymbol local) =>
        SymbolEqualityComparer.Default.Equals(model.GetSymbolInfo(expression, token).Symbol, local);

    private static ExpressionSyntax Outer(ExpressionSyntax expression) {
        while (expression.Parent is ExpressionSyntax parent &&
            (parent is ParenthesizedExpressionSyntax or CastExpressionSyntax or CheckedExpressionSyntax ||
            parent.IsKind(SyntaxKind.SuppressNullableWarningExpression) || parent.IsKind(SyntaxKind.AsExpression) ||
            parent is ConditionalExpressionSyntax c && c.Condition != expression || parent.IsKind(SyntaxKind.CoalesceExpression)))
            expression = parent;
        return expression;
    }

    private void Report(string code, SyntaxNode node, string name) {
        var span = node.GetLocation().GetMappedLineSpan();
        var at = span.StartLinePosition;
        var detail = code == Disposal
            ? $"Dispose {name} with 'using' or an unconditional 'finally', or use Transact(...)."
            : $"Keep {name} local to its disposal scope. Do not return, store, pass or capture it.";
        diagnostics.Add(new("compile", ScriptDiagnosticSeverity.Error,
            $"{span.Path}({at.Line + 1},{at.Character + 1}): error {code}: {detail}", span.Path, code));
    }
}
