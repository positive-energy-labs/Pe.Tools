using Pe.Shared.HostContracts.Operations;
using Pe.Shared.RevitData;

namespace Pe.Revit.Global.Services.Host;

public sealed record ElementDigestReference(string? Path = null, string? Source = null, bool Base = false);
public sealed record ElementDigestDiffRequest(ElementDigestReference Before, ElementDigestReference After);
public sealed record ElementDigestId(long ElementId, string UniqueId);
public sealed record ElementDigestDiffResult(
    IReadOnlyList<ElementDigestId> Added,
    IReadOnlyList<ElementDigestId> Removed,
    IReadOnlyList<ElementDigestId> Changed
);

internal static class ElementDigestOps {
    [Op("revit.detail.element-digest-diff", OpSubject.None, OpTouches.Metadata,
        Title = "Compare Element Version Digests",
        Does = "Compare two saved element version digests from the same model lineage by UniqueId and VersionGuid. Returns added and changed ids from the after digest and removed ids from the before digest. Give each side either a local absolute .json.gz path or an SDK Source (latest by default, base if requested). Read-only; opens no model.",
        Finds = ["element-digest", "version-guid", "model-changes", "compare", "sync-history"],
        Cost = OpCost.Bounded,
        Example = "{ \"before\": { \"source\": \"example-source\", \"base\": true }, \"after\": { \"source\": \"example-source\" } }")]
    internal static ElementDigestDiffResult Compare(ElementDigestDiffRequest request) {
        var diff = ElementVersionDigests.Diff(Read(request.Before), Read(request.After));
        return new(diff.Created.Select(IdOf).ToArray(), diff.Deleted.Select(IdOf).ToArray(),
            diff.Changed.Select(change => IdOf(change.After)).ToArray());
    }

    private static ElementDigestId IdOf(ElementVersionRow row) => new(row.ElementId, row.UniqueId);

    private static ElementVersionDigest Read(ElementDigestReference reference) {
        var hasPath = !string.IsNullOrWhiteSpace(reference.Path);
        var hasSource = !string.IsNullOrWhiteSpace(reference.Source);
        if (hasPath == hasSource || (hasPath && reference.Base))
            throw new ArgumentException("Give either a digest path or a Source. Base is only valid with a Source.");
        var path = hasSource
            ? Path.Combine(SyncDigestStore.DirectoryOf(reference.Source!), reference.Base ? "base.json.gz" : "latest.json.gz")
            : reference.Path!;
        if (!System.Text.RegularExpressions.Regex.IsMatch(path, @"^[A-Za-z]:[\\/][^:]+\.json\.gz$", System.Text.RegularExpressions.RegexOptions.IgnoreCase))
            throw new ArgumentException("A digest must have a local absolute .json.gz path.");
        using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete);
        return ElementVersionDigests.Read(stream);
    }
}
