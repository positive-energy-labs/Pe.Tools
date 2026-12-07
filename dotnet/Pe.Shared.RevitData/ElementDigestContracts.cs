namespace Pe.Shared.RevitData;

public sealed record ElementDigestReference(string? Path = null, string? Source = null, bool Base = false);
public sealed record ElementDigestDiffRequest(ElementDigestReference Before, ElementDigestReference After);
public sealed record ElementDigestId(long ElementId, string UniqueId);
public sealed record ElementDigestDiffResult(
    string BeforeSource,
    string AfterSource,
    bool MatchesView,
    int AddedCount,
    int RemovedCount,
    int ChangedCount,
    bool Truncated,
    IReadOnlyList<ElementDigestId> Added,
    IReadOnlyList<ElementDigestId> Removed,
    IReadOnlyList<ElementDigestId> Changed
);
