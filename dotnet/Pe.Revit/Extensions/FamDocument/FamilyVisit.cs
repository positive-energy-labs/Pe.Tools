using Autodesk.Revit.DB.Events;
using Pe.Revit.Failures;
using Pe.Revit.Tasks;

namespace Pe.Revit.Extensions.FamDocument;

public enum FamilyVisitTransaction {
    Owned,
    Sandbox
}

public enum FamilyVisitRefusal {
    None,
    ProjectIsModifiable,
    DocumentIsFamily,
    FamilyNotEditable
}

public sealed class FamilyVisitOptions {
    public FamilyVisitTransaction Transaction { get; init; } = FamilyVisitTransaction.Owned;

    public bool Load { get; init; } = true;

    public IFamilyLoadOptions LoadOptions { get; init; } = new DefaultFamilyLoadOptions();

    public Func<Document, IDisposable>? Park { get; init; }

    public bool SuppressWarnings { get; init; }

    public FamilyFailurePolicy Failures { get; init; } = FamilyFailurePolicy.Reject;
}

public sealed class FamilyVisitScope {
    private readonly FamilyVisitOptions _options;

    internal FamilyVisitScope(FamilyDocument document, FamilyVisitOptions options) {
        this.Document = document;
        this._options = options;
    }

    public FamilyDocument Document { get; }

    public List<(string Edit, bool IsError, string Message)> Diagnostics { get; } = [];

    public void Edit(string name, Action<FamilyDocument> edit) {
        var doc = this.Document.Document;
        var diagnostics = new List<(bool IsError, string Message)>();

        void OnFailures(object? _, FailuresProcessingEventArgs args) {
            var accessor = args.GetFailuresAccessor();
            if (accessor?.GetDocument()?.Equals(doc) != true) return;
            var posted = new List<(bool IsError, string Message)>();
            var result = this._options.Failures.Apply(accessor, posted, suppressWarnings: true);
            diagnostics.AddRange(posted.Where(d => d.IsError || !this._options.SuppressWarnings));
            args.SetProcessingResult(result);
        }

        doc.Application.FailuresProcessing += OnFailures;
        try {
            if (doc.IsModifiable) {
                using var transaction = new SubTransaction(doc);
                _ = transaction.Start();
                edit(this.Document);
                RequireCommitted(transaction.Commit(), name, diagnostics);
            } else if (this._options.Transaction == FamilyVisitTransaction.Sandbox) {
                using var sandbox = DocumentSandbox.BeginCommit(doc, name);
                Suppress(sandbox.Transaction, diagnostics);
                edit(this.Document);
                sandbox.Complete();
                RequireCommitted(sandbox.Transaction.GetStatus(), name, diagnostics);
            } else {
                using var transaction = new Transaction(doc, name);
                _ = transaction.Start();
                Suppress(transaction, diagnostics);
                edit(this.Document);
                RequireCommitted(transaction.Commit(), name, diagnostics);
            }
        } finally {
            doc.Application.FailuresProcessing -= OnFailures;
            this.Diagnostics.AddRange(diagnostics.Select(d => (name, d.IsError, d.Message)));
        }
        if (diagnostics.Any(d => d.IsError))
            throw new InvalidOperationException($"'{name}' reported commit errors: {string.Join("; ", diagnostics.Where(d => d.IsError).Select(d => d.Message))}");
    }

    internal static void RequireCommitted(TransactionStatus status, string name, List<(bool IsError, string Message)>? diagnostics = null) {
        if (status == TransactionStatus.Committed) return;
        var posted = diagnostics?.Where(d => d.IsError).Select(d => d.Message).Distinct().ToList() ?? [];
        throw new InvalidOperationException(posted.Count == 0
            ? $"'{name}' did not commit: {status}."
            : $"'{name}' did not commit: {status}. Revit posted: {string.Join("; ", posted)}.");
    }

    private void Suppress(Transaction transaction, List<(bool IsError, string Message)> diagnostics) {
        var options = transaction.GetFailureHandlingOptions();
        _ = options.SetFailuresPreprocessor(new DelegatingFailuresPreprocessor(accessor =>
            this._options.Failures.Apply(accessor, diagnostics, this._options.SuppressWarnings)));
        _ = options.SetClearAfterRollback(true);
        _ = options.SetForcedModalHandling(true);
        transaction.SetFailureHandlingOptions(options);
    }


}

public sealed record FamilyVisitResult(
    FamilyVisitRefusal Refusal,
    string? Message,
    Family? Loaded,
    bool Verified,
    IReadOnlyList<(string Edit, bool IsError, string Message)> Diagnostics
) {
    public bool Ran => this.Refusal == FamilyVisitRefusal.None;
}

public static class FamilyVisit {
    public const string OpenEdit = "EditFamily";

    public static FamilyVisitResult Run(Document project, Family family, Action<FamilyVisitScope> visit, FamilyVisitOptions? options = null,
        Action<FamilyDocument>? afterEdits = null) {
        options ??= new FamilyVisitOptions();
        if (project.IsFamilyDocument)
            return Refused(FamilyVisitRefusal.DocumentIsFamily, "The document is a family document; use FamilyVisit.InPlace.");
        if (!family.IsEditable)
            return Refused(FamilyVisitRefusal.FamilyNotEditable, $"Family '{family.Name}' is not editable (in-place or system family).");
        if (project.IsModifiable && options.Park is null)
            return Refused(FamilyVisitRefusal.ProjectIsModifiable,
                $"The project holds an open transaction; EditFamily/LoadFamily throw (gotcha 25). Park it on another document (FamilyVisitOptions.Park) or run outside the transaction.");

        using var park = project.IsModifiable ? options.Park!(project) : null;
        if (project.IsModifiable)
            return Refused(FamilyVisitRefusal.ProjectIsModifiable, "The park did not release the project; it is still modifiable.");

        var familyName = family.Name;
        var opened = new List<(bool IsError, string Message)>();
        var famDoc = new FamilyDocument(project.OpenFamilyForEdit(family, opened));
        var scope = new FamilyVisitScope(famDoc, options);
        scope.Diagnostics.AddRange(opened.Select(d => (OpenEdit, d.IsError, d.Message)));
        try {
            using var projectGroup = new TransactionGroup(project, "Visit family");
            _ = projectGroup.Start();
            _ = InPlace(famDoc, inner => { visit(inner); scope.Diagnostics.AddRange(inner.Diagnostics); }, options);
            afterEdits?.Invoke(famDoc);
            if (!options.Load) return new FamilyVisitResult(FamilyVisitRefusal.None, null, null, false, scope.Diagnostics);

            var loadDiagnostics = new List<(bool IsError, string Message)>();
            Family? loaded;
            try {
                loaded = RevitFailureScope.Execute(project,
                    accessor => options.Failures.Apply(accessor, loadDiagnostics, options.SuppressWarnings),
                    () => famDoc.LoadFamily(project, options.LoadOptions), famDoc.Document);
            } catch (Exception) when (loadDiagnostics.Any(diagnostic => diagnostic.IsError)) {
                return new FamilyVisitResult(FamilyVisitRefusal.None,
                    FamilyDocumentProcessFamily.LoadFailureText(loadDiagnostics.Where(diagnostic => diagnostic.IsError).Select(diagnostic => diagnostic.Message)),
                    null, false, scope.Diagnostics.Concat(loadDiagnostics.Select(diagnostic => ("LoadFamily", diagnostic.IsError, diagnostic.Message))).ToList());
            } finally {
                scope.Diagnostics.AddRange(loadDiagnostics.Select(d => ("LoadFamily", d.IsError, d.Message)));
            }
            if (loadDiagnostics.Any(diagnostic => diagnostic.IsError))
                return new FamilyVisitResult(FamilyVisitRefusal.None,
                    FamilyDocumentProcessFamily.LoadFailureText(loadDiagnostics.Where(diagnostic => diagnostic.IsError).Select(diagnostic => diagnostic.Message)),
                    null, false, scope.Diagnostics);
            var verified = loaded is not null && project.GetElement(loaded.Id) is Family reread && reread.Name == familyName;
            if (verified && !scope.Diagnostics.Any(d => d.IsError))
                FamilyVisitScope.RequireCommitted(projectGroup.Assimilate(), "Load family");
            else verified = false;
            return new FamilyVisitResult(FamilyVisitRefusal.None, verified ? null : $"LoadFamily returned {(loaded is null ? "null" : $"'{loaded.Name}'")} for '{familyName}'.", loaded, verified, scope.Diagnostics);
        } finally {
            _ = famDoc.Close(false);
        }
    }

    public static FamilyVisitResult InPlace(FamilyDocument document, Action<FamilyVisitScope> visit, FamilyVisitOptions? options = null) {
        var scope = new FamilyVisitScope(document, options ?? new FamilyVisitOptions());
        if (document.Document.IsModifiable) {
            using var transaction = new SubTransaction(document.Document);
            _ = transaction.Start();
            visit(scope);
            FamilyVisitScope.RequireCommitted(transaction.Commit(), "Visit family");
        } else {
            using var group = new TransactionGroup(document.Document, "Visit family");
            _ = group.Start();
            visit(scope);
            FamilyVisitScope.RequireCommitted(group.Assimilate(), "Visit family");
        }
        return new FamilyVisitResult(FamilyVisitRefusal.None,
            document.Document.IsModifiable ? "Edits are staged in the caller's transaction; its commit is not verified." : null,
            null, !document.Document.IsModifiable, scope.Diagnostics);
    }

    private static FamilyVisitResult Refused(FamilyVisitRefusal refusal, string message) => new(refusal, message, null, false, []);
}

public sealed class FamilyVisitSession(Document project, FamilyVisitOptions? options = null) {
    private readonly Dictionary<ElementId, (Family Family, List<(string Name, Action<FamilyDocument> Edit)> Edits)> _pending = new();

    public FamilyVisitSession Add(Family family, string name, Action<FamilyDocument> edit) {
        if (!this._pending.TryGetValue(family.Id, out var entry)) this._pending[family.Id] = entry = (family, []);
        entry.Edits.Add((name, edit));
        return this;
    }

    public IReadOnlyList<(Family Family, FamilyVisitResult Result)> Flush() {
        var results = new List<(Family, FamilyVisitResult)>();
        foreach (var (family, edits) in this._pending.Values.ToList()) {
            results.Add((family, FamilyVisit.Run(project, family, scope => {
                foreach (var (name, edit) in edits) scope.Edit(name, edit);
            }, options)));
        }
        this._pending.Clear();
        return results;
    }
}
