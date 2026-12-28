using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Public.Identity;
using Pe.Shared.RevitData;

namespace Pe.Revit.Global.Services.Host;

internal sealed record ReviewedStepBasis(string DocumentKey, long? Revision, DocumentBasisRef After) : IObserved {
    internal static string ToJson(DocumentBasis after) =>
        ProductOpDispatcher.SerializeWire(
            new ReviewedStepBasis(
                after.DocumentKeyId,
                after.Revision,
                after.ToWire(DocumentTrackerHost.ResolveKeyEpoch(after.Fence))));
}
