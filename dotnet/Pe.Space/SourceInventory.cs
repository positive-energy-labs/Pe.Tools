namespace Pe.Space;

/// <summary>Whether a link placed inside a document is brought along when that document is linked into another host.</summary>
public enum LinkAttachmentKind {
    Attachment,
    Overlay
}

/// <summary>One direct link placement observed inside a parent document.</summary>
public sealed record LinkPlacementNode<TDoc>(
    long LinkInstanceId,
    string UniqueId,
    string Name,
    SceneSourceState State,
    LinkAttachmentKind Attachment,
    Frame3 ToParent,
    TDoc? LoadedDocument,
    string? LoadedDocumentKey,
    bool IsNestedInHost = false
);

/// <summary>A top-level loaded link placement ready for geometry acquisition.</summary>
public sealed record DiscoveredLoadedLink<TDoc>(
    long LinkInstanceId,
    string PlacementChainUniqueId,
    string Name,
    Frame3 ToHost,
    TDoc Document,
    string DocumentKey
);

/// <summary>An unread top-level or nested attached link placement disclosed so no geometry is silently absent.</summary>
public sealed record DiscoveredUnreadLink(
    long? LinkInstanceId,
    string PlacementChainUniqueId,
    string Name,
    SceneSourceState State,
    Frame3 ToHost,
    CoverageReason Reason,
    RevisionUnavailableReason RevisionReason
);

/// <summary>Result of recursively discovering top-level and nested attached links from a host document.</summary>
public sealed record DiscoveredSources<TDoc>(
    IReadOnlyList<DiscoveredLoadedLink<TDoc>> Loaded,
    IReadOnlyList<DiscoveredUnreadLink> Unread
);

/// <summary>
///     Single owner of recursive link discovery and unread/nested omission disclosure.
///     Top-level loaded links are returned for acquisition; nested attached links inside loaded links
///     are discovered recursively (with cycle and depth guards) and disclosed with <see cref="CoverageReason.Nested" />
///     and composed host transforms so no nested placement can silently disappear.
/// </summary>
public static class SourceInventory {
    public const int DefaultMaxDepth = 8;

    public static DiscoveredSources<TDoc> Discover<TDoc>(
        string hostDocumentKey,
        TDoc hostDocument,
        Func<TDoc, IReadOnlyList<LinkPlacementNode<TDoc>>> readLinks,
        int maxDepth = DefaultMaxDepth
    ) where TDoc : class {
        if (maxDepth < 1) throw new ArgumentOutOfRangeException(nameof(maxDepth), "maxDepth must be at least 1.");
        var loaded = new List<DiscoveredLoadedLink<TDoc>>();
        var unread = new List<DiscoveredUnreadLink>();
        var emittedChains = new HashSet<string>(StringComparer.Ordinal);
        var ancestors = new HashSet<string>(StringComparer.Ordinal) { hostDocumentKey };

        foreach (var link in readLinks(hostDocument)) {
            if (link.IsNestedInHost) {
                if (emittedChains.Add(link.UniqueId)) {
                    unread.Add(new DiscoveredUnreadLink(
                        null, link.UniqueId, link.Name,
                        link.LoadedDocument is not null ? SceneSourceState.Unavailable : link.State,
                        link.ToParent, CoverageReason.Nested, RevisionUnavailableReason.Nested));
                }
                continue;
            }
            if (link.LoadedDocument is null || string.IsNullOrWhiteSpace(link.LoadedDocumentKey)) {
                if (emittedChains.Add(link.UniqueId)) {
                    unread.Add(new DiscoveredUnreadLink(
                        link.LinkInstanceId, link.UniqueId, link.Name, link.State,
                        link.ToParent, CoverageReason.SourceUnread, RevisionUnavailableReason.SourceUnread));
                }
                continue;
            }
            if (!emittedChains.Add(link.UniqueId)) continue;
            loaded.Add(new DiscoveredLoadedLink<TDoc>(
                link.LinkInstanceId, link.UniqueId, link.Name, link.ToParent,
                link.LoadedDocument, link.LoadedDocumentKey));

            var addedAncestor = ancestors.Add(link.LoadedDocumentKey);
            WalkNested(link.LoadedDocument, link.UniqueId, link.ToParent, depth: 1, maxDepth,
                readLinks, ancestors, emittedChains, unread);
            if (addedAncestor) ancestors.Remove(link.LoadedDocumentKey);
        }

        return new DiscoveredSources<TDoc>(loaded, unread);
    }

    private static void WalkNested<TDoc>(
        TDoc parentDocument,
        string parentChain,
        Frame3 parentToHost,
        int depth,
        int maxDepth,
        Func<TDoc, IReadOnlyList<LinkPlacementNode<TDoc>>> readLinks,
        HashSet<string> ancestors,
        HashSet<string> emittedChains,
        List<DiscoveredUnreadLink> unread
    ) where TDoc : class {
        foreach (var child in readLinks(parentDocument)) {
            // In Revit, AttachmentType.Overlay links are never brought along into the parent's host document.
            if (child.Attachment == LinkAttachmentKind.Overlay) continue;

            var chain = $"{parentChain}/{child.UniqueId}";
            var toHost = parentToHost.Compose(child.ToParent);
            var state = child.LoadedDocument is not null ? SceneSourceState.Unavailable : child.State;
            if (emittedChains.Add(chain)) {
                unread.Add(new DiscoveredUnreadLink(
                    null, chain, child.Name, state, toHost,
                    CoverageReason.Nested, RevisionUnavailableReason.Nested));
            }

            if (child.LoadedDocument is null || depth >= maxDepth) continue;
            var key = child.LoadedDocumentKey;
            if (!string.IsNullOrWhiteSpace(key) && !ancestors.Add(key)) continue;
            try {
                WalkNested(child.LoadedDocument, chain, toHost, depth + 1, maxDepth,
                    readLinks, ancestors, emittedChains, unread);
            } finally {
                if (!string.IsNullOrWhiteSpace(key)) ancestors.Remove(key);
            }
        }
    }

    public static IReadOnlyList<SourceObservation> UnreadObservations(
        string hostDocumentKey,
        IReadOnlyList<DiscoveredUnreadLink> unread
    ) => unread.Select(u => new SourceObservation(
        new Placement(hostDocumentKey, u.PlacementChainUniqueId),
        null,
        new SourceRevision(RevisionKind.Unavailable, null, null, u.RevisionReason),
        u.ToHost.ToMatrix(),
        u.State,
        "")).ToArray();

    public static CoverageReason UnreadReason(SourceObservation source) =>
        source.Revision.Reason == RevisionUnavailableReason.Nested
            ? CoverageReason.Nested
            : CoverageReason.SourceUnread;

    public static IEnumerable<Omission> UnreadOmissions(IEnumerable<SourceObservation> sources) =>
        sources.Where(s => s.Availability != SceneSourceState.Loaded)
            .Select(s => new Omission(s.Placement, null, UnreadReason(s), null));

    public static IEnumerable<CoverageGap> UnreadCoverageGaps(IEnumerable<SourceObservation> sources) =>
        sources.Where(s => s.Availability != SceneSourceState.Loaded)
            .Select(s => new CoverageGap(s.Placement, null, UnreadReason(s), 1));
}
