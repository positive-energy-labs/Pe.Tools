using Pe.Revit.Public.Db;
using Pe.Shared.RevitData.Families;

namespace Pe.Revit.DocumentData.Families.Loaded;

public sealed class LoadedFamiliesMatrixEvaluationContext : IDisposable {
    private bool _disposed;

    internal LoadedFamiliesMatrixEvaluationContext(
        Document projectDocument,
        IReadOnlyList<Family> families,
        IReadOnlyDictionary<long, Family> familiesById,
        IReadOnlyDictionary<long, List<FamilySymbol>> symbolsByFamilyId
    ) {
        this.ProjectDocument = projectDocument;
        this.Families = families;
        this.FamiliesById = familiesById;
        this.SymbolsByFamilyId = symbolsByFamilyId;
    }

    public Document ProjectDocument { get; }
    public IReadOnlyList<Family> Families { get; }
    public IReadOnlyDictionary<long, Family> FamiliesById { get; }
    public IReadOnlyDictionary<long, List<FamilySymbol>> SymbolsByFamilyId { get; }
    public Dictionary<long, TempPlacedSymbolRecord> TempPlacementsBySymbolId { get; } = new();
    public Dictionary<long, List<TempPlacedSymbolRecord>> TempPlacementsByFamilyId { get; } = new();

    public Dictionary<ElementId, List<TempPlacedSymbolRecord>> TempPlacementsByCategoryId { get; } =
        new(ElementIdEqualityComparer.Instance);

    public Dictionary<long, List<ProjectLoadedFamilyIssue>> IssuesByFamilyId { get; } = new();
    private DocumentSandboxScope? _sandbox;
    private Transaction? _evaluationTransaction;
    public Transaction? EvaluationTransaction => this._evaluationTransaction;
    public int PlacementAttempts { get; internal set; }
    public int PlacementSuccesses { get; internal set; }

    public void Dispose() {
        if (this._disposed)
            return;

        this.RollBackTransaction();
        this._disposed = true;
    }

    public IReadOnlyList<TempPlacedSymbolRecord> GetPlacedInstancesForFamily(long familyId) =>
        this.TempPlacementsByFamilyId.TryGetValue(familyId, out var placements)
            ? placements
            : [];

    public IReadOnlyList<TempPlacedSymbolRecord> GetPlacedInstancesForCategory(ElementId categoryId) =>
        this.TempPlacementsByCategoryId.TryGetValue(categoryId, out var placements)
            ? placements
            : [];

    public void BeginTransaction(string transactionName) {
        if (this._sandbox != null || this._evaluationTransaction != null)
            throw new InvalidOperationException("Evaluation transaction is already active.");

        var sandbox = DocumentSandbox.BeginRollback(this.ProjectDocument, transactionName);
        var transaction = new Transaction(this.ProjectDocument, DocumentSandbox.FormatSandboxTransactionName(transactionName));
        try {
            if (transaction.Start() != TransactionStatus.Started)
                throw new InvalidOperationException($"Evaluation transaction '{transactionName}' could not start.");
        } catch {
            transaction.Dispose();
            sandbox.Dispose();
            throw;
        }
        this._sandbox = sandbox;
        this._evaluationTransaction = transaction;
        this.ResetPlacementState();
    }

    public void RollBackTransaction() {
        if (this._evaluationTransaction != null) {
            try {
                if (this._evaluationTransaction.HasStarted() && !this._evaluationTransaction.HasEnded())
                    _ = this._evaluationTransaction.RollBack();
            } finally {
                this._evaluationTransaction.Dispose();
                this._evaluationTransaction = null;
            }
        }
        this._sandbox?.Dispose();
        this._sandbox = null;
        this.ResetPlacementState();
    }

    internal void AddIssue(long familyId, ProjectLoadedFamilyIssue issue) {
        if (!this.IssuesByFamilyId.TryGetValue(familyId, out var issues)) {
            issues = [];
            this.IssuesByFamilyId[familyId] = issues;
        }

        issues.Add(issue);
    }

    internal void RegisterPlacement(TempPlacedSymbolRecord placement) {
        this.TempPlacementsBySymbolId[placement.SymbolId] = placement;

        if (!this.TempPlacementsByFamilyId.TryGetValue(placement.FamilyId, out var familyPlacements)) {
            familyPlacements = [];
            this.TempPlacementsByFamilyId[placement.FamilyId] = familyPlacements;
        }

        familyPlacements.Add(placement);

        if (!this.TempPlacementsByCategoryId.TryGetValue(placement.CategoryId, out var categoryPlacements)) {
            categoryPlacements = [];
            this.TempPlacementsByCategoryId[placement.CategoryId] = categoryPlacements;
        }

        categoryPlacements.Add(placement);
    }

    private void ResetPlacementState() {
        this.TempPlacementsBySymbolId.Clear();
        this.TempPlacementsByFamilyId.Clear();
        this.TempPlacementsByCategoryId.Clear();
        this.IssuesByFamilyId.Clear();
        this.PlacementAttempts = 0;
        this.PlacementSuccesses = 0;
    }
}

public sealed record TempPlacedSymbolRecord(
    long FamilyId,
    long SymbolId,
    string SymbolName,
    ElementId CategoryId,
    ElementId InstanceId,
    FamilyInstance Instance,
    bool PlacementSucceeded
);

internal sealed class ElementIdEqualityComparer : IEqualityComparer<ElementId> {
    public static ElementIdEqualityComparer Instance { get; } = new();

    public bool Equals(ElementId? x, ElementId? y) =>
        x?.Value() == y?.Value();

    public int GetHashCode(ElementId obj) =>
        obj.Value().GetHashCode();
}
