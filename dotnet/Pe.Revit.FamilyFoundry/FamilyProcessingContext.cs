using Pe.Revit.Global;

namespace Pe.Revit.FamilyFoundry;

public class OperationContext {
    private readonly Dictionary<string, LogEntry> _entries = new();
    private readonly HashSet<string> _touchedThisOperation = [];
    private readonly List<LogEntry> _snapshots = [];
    public IEnumerable<LogEntry> All => this._entries.Values;

    internal void InitializeEntry(string key) {
        if (!this._entries.ContainsKey(key))
            this._entries[key] = new LogEntry(key);
    }

    public Dictionary<string, LogEntry> GetAllInComplete() {
        var incomplete = this._entries
            .Where(e => !e.Value.IsComplete)
            .ToDictionary(e => e.Key, e => e.Value);

        foreach (var key in incomplete.Keys) _ = this._touchedThisOperation.Add(key);

        return incomplete;
    }

    public List<LogEntry> TakeSnapshot() {
        var snapshot = this._touchedThisOperation
            .Select(name => {
                var entry = this._entries[name];
                var clone = entry.Clone();
                entry.ClearMessages();
                return clone;
            })
            .ToList();
        this._touchedThisOperation.Clear();
        this._snapshots.AddRange(snapshot);
        return snapshot;
    }

    internal OperationLog Complete() {
        foreach (var entry in this._entries.Values.Where(e => !e.IsComplete)) {
            var attempts = this._snapshots.Where(s => ReferenceEquals(s.SnapshotOwner, entry)).ToList();
            if (attempts.Any(s => s.Status is LogStatus.Success or LogStatus.Skipped) &&
                !attempts.Any(s => s.Status == LogStatus.Error || s.Status == LogStatus.Pending && s.FamilyTypeName.Length > 0))
                entry.Success("Group completed all attempted type writes.");
        }
        return new OperationLog("Group completion", this._entries.Values.Select(e => e.Clone()).ToList());
    }

    public void Reset() {
        this._snapshots.Clear();
        foreach (var key in this._entries.Keys.ToList())
            this._entries[key] = new LogEntry(key);
        this._touchedThisOperation.Clear();
    }
}

public class FamilyProcessingContext {
    public string FamilyName { get; init; } = string.Empty;

    public long? LoadedFamilyId { get; internal set; }

    public string? LoadFailureText { get; internal set; }

    public FamilyArtifactManifest? Artifacts { get; internal set; }

    public FamilySnapshot? PreProcessSnapshot { get; internal set; }

    public FamilySnapshot? PostProcessSnapshot { get; internal set; }

    public Result<List<OperationLog>> OperationLogs { get; internal set; } =
        new InvalidOperationException("Operation logs have not been initialized.");

    public double TotalMs { get; internal set; }

    public double PreCollectionMs { get; internal set; }

    public double PostCollectionMs { get; internal set; }

    public double OperationsMs { get; internal set; }

    public object? Tag { get; internal set; }

    public HashSet<string> CreatedParameters { get; } = new(StringComparer.Ordinal);

    public HashSet<string> KeptSources { get; } = new(StringComparer.Ordinal);


    public Pe.Revit.Extensions.FamDocument.FamilyComplexity? Complexity { get; internal set; }

    public string? DependencyGraph { get; internal set; }


    public ParameterSnapshot? FindParameterSnapshot(string paramName) {
        var parameters = this.PreProcessSnapshot?.Parameters?.Data;
        if (parameters is null || parameters.Count == 0)
            return null;

        return parameters
            .Where(p => string.Equals(p.Name, paramName, StringComparison.Ordinal))
            .OrderByDescending(p => p.GetTypesWithValue().Count)
            .FirstOrDefault();
    }

    public List<string> GetTypesWithValue(string paramName) =>
        this.FindParameterSnapshot(paramName)?.GetTypesWithValue() ?? [];

    public bool HasValueForAllTypes(string paramName) =>
        this.FindParameterSnapshot(paramName)?.HasValueForAllTypes() == true;
}
