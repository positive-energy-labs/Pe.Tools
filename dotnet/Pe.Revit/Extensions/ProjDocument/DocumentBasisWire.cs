using Pe.Revit.Loader.Documents;
using Pe.Shared.RevitData;

namespace Pe.Revit.Extensions.ProjDocument;

/// <summary>The one mapping between SDK document bases and their wire copies.</summary>
public static class DocumentBasisWire {
    public static DocumentBasisRef ToWire(this DocumentBasis basis) =>
        new(basis.Key.Value, basis.Source.Value,
            new DocumentOpenFence(basis.Fence.IncarnationId, basis.Fence.OpenId, basis.Fence.KeyEpoch), basis.Revision);

    public static DocumentBasis ToSdk(this DocumentBasisRef basis) =>
        new(new DocumentKey(basis.Key), new DocumentKey(basis.Source),
            new OpenFence(basis.Fence.IncarnationId, basis.Fence.OpenId, basis.Fence.KeyEpoch), basis.Revision);
}
