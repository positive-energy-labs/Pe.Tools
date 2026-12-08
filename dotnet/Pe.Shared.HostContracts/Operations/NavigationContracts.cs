namespace Pe.Shared.HostContracts.Operations;

public sealed record RevitNavigateRequest(long? ViewId = null, IReadOnlyList<long>? ElementIds = null) {
    public void Validate() {
        if (this.ViewId is null && this.ElementIds is not { Count: > 0 })
            throw BridgeOperationExceptions.BadRequest("Specify a viewId or at least one elementId.");
        if (this.ViewId is <= 0 or > 9007199254740991L ||
            this.ElementIds?.Any(id => id is <= 0 or > 9007199254740991L) == true)
            throw BridgeOperationExceptions.BadRequest("View and element IDs must be positive safe integers.");
    }
}

public sealed record RevitNavigateData(long ViewId, IReadOnlyList<long> SelectedElementIds);
public sealed record RevitRecentView(long ViewId, string Title, string ViewType);
public sealed record RevitRecentViewsData(IReadOnlyList<RevitRecentView> Views);
public sealed record RevitPlaceFamilyRequest(long SymbolId);
public sealed record RevitPlaceFamilyData(long SymbolId);
