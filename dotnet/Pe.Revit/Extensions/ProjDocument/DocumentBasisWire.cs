using Pe.Revit.Public.Identity;
using Pe.Shared.RevitData;
using System.Globalization;

namespace Pe.Revit.Extensions.ProjDocument;

public static class DocumentBasisWire {
    public static DocumentBasisRef ToWire(this DocumentBasis basis) =>
        new(
            basis.DocumentKeyId,
            DocumentIdentityExtensions.SourceKeyOf(basis),
            basis.Fence.ToWireFence(),
            basis.Revision);

    public static DocumentBasis ToSdk(this DocumentBasisRef basis) {
        var openSeq = long.TryParse(basis.Fence.OpenId, NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed)
            ? parsed
            : 0L;
        var opening = new DocumentOpening(basis.Key, basis.Fence.IncarnationId, openSeq);
        var fence = new OpenFence(basis.Key, basis.Fence.IncarnationId, openSeq, basis.Revision);
        return DocumentBasis.Create(opening, fence);
    }
}
