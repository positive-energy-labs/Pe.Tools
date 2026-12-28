using Pe.Revit.Public.Identity;
using Pe.Shared.RevitData;
using System.Globalization;

namespace Pe.Revit.Extensions.ProjDocument;

public static class DocumentBasisWire {
    public static DocumentBasisRef ToWire(this DocumentBasis basis, int? keyEpoch = null) =>
        new(
            basis.DocumentKeyId,
            DocumentIdentityExtensions.SourceKeyOf(basis),
            basis.Fence.ToWireFence(keyEpoch),
            basis.Revision) {
            SavedRevision = basis.SavedRevision,
            DocumentVersionGuid = basis.DocumentVersionGuid,
            NumberOfSaves = basis.NumberOfSaves,
            Fingerprint = basis.Fingerprint,
            LinkedSources = basis.LinkedSources?.Select(static link => new DocumentLinkedSourceRef(
                link.LinkTypeId,
                link.LinkName,
                link.TargetPath,
                link.CentralModelPath,
                link.Status,
                link.IsLoaded,
                link.VersionKnown,
                link.DocumentVersionGuid,
                link.NumberOfSaves,
                link.Transform?.ToArray())).ToArray()
        };

    public static DocumentBasis ToSdk(this DocumentBasisRef basis) {
        var openSeq = long.TryParse(basis.Fence.OpenId, NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed)
            ? parsed
            : 0L;
        var opening = new DocumentOpening(basis.Key, basis.Fence.IncarnationId, openSeq);
        var fence = new OpenFence(basis.Key, basis.Fence.IncarnationId, openSeq, basis.Revision, basis.Fence.KeyEpoch);
        var linkedSources = basis.LinkedSources?.Select(static link => new LinkedSourceObservation(
            link.LinkTypeId,
            link.LinkName,
            link.TargetPath,
            link.CentralModelPath,
            link.Status,
            link.IsLoaded,
            link.VersionKnown,
            link.DocumentVersionGuid,
            link.NumberOfSaves,
            link.Transform?.ToArray())).ToArray();
        return DocumentBasis.Create(
            opening,
            fence,
            basis.SavedRevision,
            basis.DocumentVersionGuid,
            basis.NumberOfSaves,
            basis.Fingerprint,
            linkedSources);
    }
}
