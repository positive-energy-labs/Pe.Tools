namespace Pe.Space;

// Pure coverage and reuse checks over canonical SearchedRegion records (Pe.Shared.RevitData.Space).
// Session memory and evidence (Revit adapter) and durable host persistence (J4) share these rules;
// neither owns a second definition of coverage.

public static class SearchedRegionExtensions {
    /// <summary>Null when <paramref name="searched" /> alone proves complete coverage for <paramref name="asked" />;
    /// otherwise the first gap. Rules may only narrow: the question may look at fewer sources, categories and kinds,
    /// and exclude more. Empty <c>searched.Rules.Categories</c> means all categories were acquired without restriction.</summary>
    public static RegionGap? Gap(this SearchedRegion searched, SearchedRegion asked) {
        if (asked.HostDocumentKey != searched.HostDocumentKey) return RegionGap.OtherDocument;
        if (asked.Fence != searched.Fence) return RegionGap.OtherOpening;
        if (asked.Revision != searched.Revision) return RegionGap.OtherRevision;
        if (!searched.Reach.Contains(asked.Reach)) return RegionGap.OutsideReach;
        if (!Narrows(asked.Rules, searched.Rules)) return RegionGap.BroaderRules;
        return searched.Omissions.Any(o => o.Box is not { } box || box.Overlaps(asked.Reach)) ? RegionGap.Omitted : null;
    }

    /// <summary>True when both source lists represent the exact same placements, documents, revisions,
    /// openings, availability states, and source-to-host transforms.</summary>
    public static bool SameSources(IReadOnlyList<SourceObservation> left, IReadOnlyList<SourceObservation> right) =>
        left.Count == right.Count
        && left.All(s => right.Any(o => o.Placement == s.Placement && o.DocumentKey == s.DocumentKey
            && o.Revision == s.Revision && o.Availability == s.Availability && o.ToHost.SequenceEqual(s.ToHost)));

    private static bool Narrows(Resolved asked, Resolved searched) =>
        asked.Representation == searched.Representation
        && asked.Sources.All(searched.Sources.Contains)
        && asked.Kinds.All(searched.Kinds.Contains)
        && (searched.Categories.Count == 0
            || (asked.Categories.Count > 0 && asked.Categories.All(c => searched.Categories.Contains(c, StringComparer.OrdinalIgnoreCase))))
        && (searched.Layers.Count == 0 || asked.Layers.SequenceEqual(searched.Layers))
        && searched.Exclusions.All(asked.Exclusions.Contains);
}
