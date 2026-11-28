using Pe.Revit.Loader.Documents;
using Pe.Revit.Parameters;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.Product;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Serialization;
using System.Threading;
using ProjectDocument = Pe.Revit.Operations.ProjectDocument;

namespace Pe.Revit.Global.Services.Host;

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

internal static class ElementDigestOps {
    internal const int MaxReturnedIds = 2000;
    internal const int MaxCompressedBytes = 32 * 1024 * 1024;
    private const int MaxExpandedCharacters = 256 * 1024 * 1024;
    private const int MaxRows = 1_000_000;
    // ponytail: require at least half the IDs on each side; sufficient to refuse unrelated project digests.
    private const double MinimumSharedFraction = 0.5;

    [Op("revit.detail.element-digest-diff", OpSubject.Document, OpTouches.Metadata,
        Title = "Compare Element Version Digests",
        Does = "Compare two saved element version digests by UniqueId and VersionGuid. Requires at least half the UniqueIds on each side to be shared. Give either an SDK Source (latest by default, base if requested) or an absolute .json.gz path under the sync store or this project's Derived directory. Returns both Sources, their match to the open host or loaded links, full change counts and up to 2000 ids with changed ids first. Read-only.",
        Finds = ["element-digest", "version-guid", "model-changes", "compare", "sync-history"],
        Cost = OpCost.Bounded,
        Example = "{ \"before\": { \"source\": \"example-source\", \"base\": true }, \"after\": { \"source\": \"example-source\" } }")]
    private static Task<ElementDigestDiffResult> Compare(ElementDigestDiffRequest request, ProjectDocument document, CancellationToken cancellationToken) {
        var doc = document.Value;
        var pointer = ProjectHomePointer.Read(OwnerBlobStore.Read(doc, ProjectHomePointer.Owner)).Value?.Path;
        using var links = new FilteredElementCollector(doc).OfClass(typeof(RevitLinkInstance));
        var viewSources = new HashSet<string>(StringComparer.Ordinal) { PeDocumentIdentity.SourceOf(doc).Value };
        foreach (var link in links.Cast<RevitLinkInstance>())
            if (link.GetLinkDocument() is { } linked)
                _ = viewSources.Add(PeDocumentIdentity.SourceOf(linked).Value);
        // Capture all native identity before reading, inflating or comparing files on the worker.
        return Task.Run(() => CompareFiles(request, pointer, viewSources, cancellationToken), cancellationToken);
    }

    private static ElementDigestDiffResult CompareFiles(ElementDigestDiffRequest request, string? pointer,
        HashSet<string> viewSources, CancellationToken cancellationToken) {
        var home = ProductPathing.Homes(pointer).Project;
        var root = SyncDigestStore.Root;
        var derived = home is null ? null : Path.Combine(home, "Derived");
        var beforePath = Resolve(request.Before, root, derived);
        var afterPath = Resolve(request.After, root, derived);
        var (before, after) = SyncDigestStore.ReadPair(beforePath, afterPath, root, Read);
        before = WithSource(before, request.Before);
        after = WithSource(after, request.After);
        cancellationToken.ThrowIfCancellationRequested();
        return CompareSnapshots(before, after, viewSources.Contains(after.Source!));
    }

    internal static ElementDigestDiffResult CompareSnapshots(ElementVersionDigest before, ElementVersionDigest after, bool matchesView) {
        var diff = ElementVersionDigests.Diff(before, after);
        var shared = diff.Changed.Count + diff.UnchangedCount;
        if (shared == 0 || shared < Math.Max(before.Rows.Count, after.Rows.Count) * MinimumSharedFraction)
            throw new InvalidDataException($"The digests share {shared} UniqueIds ({before.Rows.Count} before, {after.Rows.Count} after). At least half of each digest must match.");
        var changed = diff.Changed.Take(MaxReturnedIds).Select(change => IdOf(change.After)).ToArray();
        var added = diff.Created.Take(MaxReturnedIds - changed.Length).Select(IdOf).ToArray();
        var removed = diff.Deleted.Take(MaxReturnedIds - changed.Length - added.Length).Select(IdOf).ToArray();
        return new(before.Source!, after.Source!, matchesView, diff.Created.Count, diff.Deleted.Count, diff.Changed.Count,
            changed.Length + added.Length + removed.Length < diff.Created.Count + diff.Deleted.Count + diff.Changed.Count,
            added, removed, changed);
    }

    private static ElementDigestId IdOf(ElementVersionRow row) =>
        row.UniqueId.Length <= 256 ? new(row.ElementId, row.UniqueId)
            : throw new InvalidDataException("A digest UniqueId exceeds the 256-character limit.");

    private static ElementVersionDigest WithSource(ElementVersionDigest digest, ElementDigestReference reference) {
        var source = digest.Source ?? reference.Source;
        if (string.IsNullOrWhiteSpace(source))
            throw new InvalidDataException("This digest has no recorded SDK Source. Use a Source reference for an older sync checkpoint or collect the digest again.");
        if (source!.Length > 32768)
            throw new InvalidDataException("The recorded SDK Source exceeds the 32768-character limit.");
        if (reference.Source is { } expected && source != expected)
            throw new InvalidDataException("The digest's recorded Source does not match its sync store Source.");
        return digest with { Source = source };
    }

    internal static string Resolve(ElementDigestReference reference, string storeRoot, string? derivedRoot) {
        var hasPath = !string.IsNullOrWhiteSpace(reference.Path);
        var hasSource = !string.IsNullOrWhiteSpace(reference.Source);
        if (hasPath == hasSource || (hasPath && reference.Base))
            throw new ArgumentException("Give either a digest path or a Source. Base is only valid with a Source.");
        var input = hasSource
            ? Path.Combine(SyncDigestStore.DirectoryOf(reference.Source!, storeRoot), reference.Base ? "base.json.gz" : "latest.json.gz")
            : reference.Path!;
        if (!System.Text.RegularExpressions.Regex.IsMatch(input, @"^[A-Za-z]:[\\/][^:]+\.json\.gz$", System.Text.RegularExpressions.RegexOptions.IgnoreCase))
            throw new ArgumentException("A digest must have a local absolute .json.gz path.");
        var path = Path.GetFullPath(input);
        var root = new[] { storeRoot, derivedRoot }.OfType<string>()
            .Select(value => Path.GetFullPath(value).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar)
            .FirstOrDefault(prefix => path.StartsWith(prefix, StringComparison.OrdinalIgnoreCase));
        if (root is null)
            throw new ArgumentException("A digest path must be inside the sync digest store or the open project's Derived directory.");
        // Refuse aliases within the trusted root. A link could otherwise turn an admitted path into an unrelated file.
        var at = root.TrimEnd(Path.DirectorySeparatorChar);
        if ((File.GetAttributes(at) & FileAttributes.ReparsePoint) != 0)
            throw new ArgumentException("A digest root cannot be a symbolic link or junction.");
        foreach (var segment in path.Substring(root.Length).Split(Path.DirectorySeparatorChar).SkipLast(1)) {
            at = Path.Combine(at, segment);
            if ((File.GetAttributes(at) & FileAttributes.ReparsePoint) != 0)
                throw new ArgumentException("A digest path cannot traverse a symbolic link or junction.");
        }
        return path;
    }

    internal static ElementVersionDigest Read(string path) {
        if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
            throw new ArgumentException("A digest path cannot name a symbolic link.");
        using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete);
        if (stream.Length > MaxCompressedBytes)
            throw new InvalidDataException("The compressed digest exceeds the 32 MiB size limit.");
        return ElementVersionDigests.ReadBounded(stream, MaxExpandedCharacters, MaxRows);
    }
}
