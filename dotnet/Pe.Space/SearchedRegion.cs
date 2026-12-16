using Pe.Shared.RevitData;

namespace Pe.Space;

// Pure coverage, reuse, and SDK-interval rebase checks over canonical SearchedRegion records (Pe.Shared.RevitData.Space).
// Session memory and evidence (Revit adapter) and durable host persistence (J4) share these rules;
// neither owns a second definition of coverage or change relevance.

/// <summary>One element observed when a <see cref="SearchedRegion" /> was acquired, retained so
/// deleted or moved-out ids can still be named and checked against prior bounds during rebase.</summary>
public sealed record ObservedRegionElement(
    Placement Placement,
    string DocumentKey,
    long ElementId,
    string UniqueId,
    string? Category,
    Aabb? HostBox
);

/// <summary>One element touched in a source's SDK change interval (added or modified),
/// with its current host-frame bounding box when still present in the source document.</summary>
public sealed record ChangedElementBox(
    long ElementId,
    string? UniqueId,
    string? Category,
    Aabb? CurrentHostBox,
    bool Readable
);

/// <summary>Pure portable projection of SDK <c>PeDocumentIdentity.ChangesSince</c> for one source opening.</summary>
public sealed record SourceChangeDelta(
    Placement Placement,
    DocumentChangeSpan? Span,
    bool Complete,
    IReadOnlyList<ChangedElementBox> Added,
    IReadOnlyList<ChangedElementBox> Modified,
    IReadOnlyList<long> Deleted,
    string? GapReason = null
);

/// <summary>Outcome of rebasing a <see cref="SearchedRegion" /> over SDK change intervals.
/// <see cref="Region" /> is non-null only when <see cref="Rebase" /> is <see cref="RegionRebaseKind.OutsideReach" />
/// and the prior acquisition remains valid as-is at the new basis.</summary>
public sealed record RegionRebaseResult(RegionRebase Rebase, SearchedRegion? Region);

public static class SearchedRegionExtensions {
    /// <summary>Null when <paramref name="searched" /> alone proves complete coverage for <paramref name="asked" />;
    /// otherwise the first gap. A different revision without a rebase is an <see cref="RegionGap.IncompleteInterval" />.
    /// Rules may only narrow: the question may look at fewer sources, categories and kinds, and exclude more.
    /// Empty <c>searched.Rules.Categories</c> means all categories were acquired without restriction.</summary>
    public static RegionGap? Gap(this SearchedRegion searched, SearchedRegion asked) {
        if (asked.HostDocumentKey != searched.HostDocumentKey) return RegionGap.OtherDocument;
        if (asked.Fence != searched.Fence) return RegionGap.OtherOpening;
        if (asked.Revision != searched.Revision) return RegionGap.IncompleteInterval;
        return searched.CoverageGap(asked);
    }

    /// <summary>Null when <paramref name="searched" /> covers <paramref name="asked" /> on document, opening, reach,
    /// rules, and omissions, ignoring revision so callers can test whether rebasing across revisions is worthwhile.</summary>
    public static RegionGap? StaticGap(this SearchedRegion searched, SearchedRegion asked) {
        if (asked.HostDocumentKey != searched.HostDocumentKey) return RegionGap.OtherDocument;
        if (asked.Fence != searched.Fence) return RegionGap.OtherOpening;
        return searched.CoverageGap(asked);
    }

    /// <summary>Whether a prior route verdict survives this rebase: CLEAR holds across OutsideReach and Departure;
    /// BLOCKED/advisory holds across OutsideReach only; UNKNOWN never becomes valid.</summary>
    public static bool Keeps(this RegionRebase rebase, RouteVerdict verdict) => verdict switch {
        RouteVerdict.Clear => rebase.ClearValid,
        RouteVerdict.Blocked => rebase.BlockedValid,
        _ => false
    };

    /// <summary>Rebase <paramref name="searched" /> across the SDK change intervals for every contributing source opening.
    /// Any incomplete, unreadable, or missing interval produces an explicit <see cref="RegionRebaseKind.Gap" />,
    /// never a false CLEAR.</summary>
    public static RegionRebaseResult Rebase(
        this SearchedRegion searched,
        IReadOnlyList<SourceObservation> priorSources,
        IReadOnlyList<ObservedRegionElement> observed,
        IReadOnlyList<SourceObservation> currentSources,
        IReadOnlyList<SourceChangeDelta> deltas
    ) {
        var spans = new List<SourceRebaseSpan>();

        var priorHost = priorSources.SingleOrDefault(s => s.Placement.LinkUniqueId is null && s.Availability == SceneSourceState.Loaded);
        var currentHost = currentSources.SingleOrDefault(s => s.Placement.LinkUniqueId is null && s.Availability == SceneSourceState.Loaded);
        if (priorHost is null || currentHost is null || currentHost.DocumentKey != searched.HostDocumentKey)
            return GapResult(RegionGap.OtherDocument, "Host document changed or is missing.", spans);
        if (currentHost.Revision.Opening != searched.Fence || priorHost.Revision.Opening != searched.Fence)
            return GapResult(RegionGap.OtherOpening, "Host document opening fence changed.", spans);
        if (priorHost.Revision.Basis is { } hostBefore && hostBefore.Revision != searched.Revision)
            return GapResult(RegionGap.IncompleteInterval, "Prior host basis revision does not match searched region.", spans);
        if (priorSources.Count != currentSources.Count)
            return GapResult(RegionGap.IncompleteInterval, "Contributing source set changed.", spans);

        var currentByPlacement = new Dictionary<Placement, SourceObservation>(currentSources.Count);
        foreach (var source in currentSources) {
            if (currentByPlacement.ContainsKey(source.Placement))
                return GapResult(RegionGap.IncompleteInterval, "Duplicate source placement in current observation.", spans);
            currentByPlacement.Add(source.Placement, source);
        }

        var deltaByPlacement = new Dictionary<Placement, SourceChangeDelta>(deltas.Count);
        foreach (var delta in deltas) {
            if (deltaByPlacement.ContainsKey(delta.Placement))
                return GapResult(RegionGap.IncompleteInterval, "Duplicate change delta for a source placement.", spans);
            deltaByPlacement.Add(delta.Placement, delta);
        }

        var observedById = new Dictionary<(Placement Placement, long ElementId), ObservedRegionElement>(observed.Count);
        foreach (var item in observed) {
            observedById[(item.Placement, item.ElementId)] = item;
        }

        var entrants = new List<RegionRebaseSubject>();
        var entrantKeys = new HashSet<(Placement, long)>();
        var departures = new List<RegionRebaseSubject>();
        var departureKeys = new HashSet<(Placement, long)>();

        foreach (var prior in priorSources) {
            if (!currentByPlacement.TryGetValue(prior.Placement, out var current))
                return GapResult(RegionGap.IncompleteInterval, "A source placement disappeared.", spans);
            if (prior.Availability != current.Availability)
                return GapResult(RegionGap.IncompleteInterval, "Source availability changed.", spans);
            if (!prior.ToHost.SequenceEqual(current.ToHost))
                return GapResult(RegionGap.IncompleteInterval, "Source placement transform changed.", spans);
            if (prior.DocumentKey != current.DocumentKey)
                return GapResult(RegionGap.OtherDocument, "Source document key changed.", spans);
            if (prior.Availability != SceneSourceState.Loaded)
                continue;

            var priorBasis = prior.Revision.Basis;
            var currentBasis = current.Revision.Basis;
            if (priorBasis is null || currentBasis is null || string.IsNullOrEmpty(current.DocumentKey))
                return GapResult(RegionGap.IncompleteInterval, "Missing SDK DocumentBasis for loaded source.", spans);
            if (priorBasis.Key != currentBasis.Key)
                return GapResult(RegionGap.OtherDocument, "Source document key changed.", spans);
            if (priorBasis.Source != currentBasis.Source || priorBasis.Fence != currentBasis.Fence)
                return GapResult(RegionGap.OtherOpening, "Source opening fence changed.", spans);

            var expectedSpan = new DocumentChangeSpan(priorBasis, currentBasis);
            spans.Add(new SourceRebaseSpan(prior.Placement, expectedSpan));

            var hasDelta = deltaByPlacement.TryGetValue(prior.Placement, out var delta);
            if (priorBasis == currentBasis) {
                if (!hasDelta) continue;
                if (!delta!.Complete)
                    return GapResult(RegionGap.IncompleteInterval, delta.GapReason ?? "Incomplete SDK change interval.", spans);
                if (delta.Span is not null && delta.Span != expectedSpan)
                    return GapResult(RegionGap.IncompleteInterval, "SDK change span does not match source basis.", spans);
            } else {
                if (!hasDelta)
                    return GapResult(RegionGap.IncompleteInterval, "Missing SDK change interval for edited source.", spans);
                if (!delta!.Complete)
                    return GapResult(RegionGap.IncompleteInterval, delta.GapReason ?? "Incomplete SDK change interval.", spans);
                if (delta.Span != expectedSpan)
                    return GapResult(RegionGap.IncompleteInterval, "SDK change span does not match source basis.", spans);
            }

            var docKey = current.DocumentKey;
            var deletedSet = delta.Deleted.Count > 0 ? new HashSet<long>(delta.Deleted) : null;

            foreach (var added in delta.Added) {
                if (!added.Readable) {
                    if (deletedSet is not null && deletedSet.Contains(added.ElementId)) continue;
                    return GapResult(RegionGap.IncompleteInterval, $"Added element {added.ElementId} could not be read.", spans);
                }
                if (IsExcludedByRules(searched.Rules, docKey, prior.Placement, added.UniqueId, added.Category))
                    continue;
                if (added.CurrentHostBox is not { } box)
                    return GapResult(RegionGap.IncompleteInterval, $"Added element {added.ElementId} has unreadable bounds.", spans);
                if (box.Overlaps(searched.Reach) && entrantKeys.Add((prior.Placement, added.ElementId)))
                    entrants.Add(new RegionRebaseSubject(prior.Placement, docKey, added.UniqueId ?? added.ElementId.ToString(),
                        added.ElementId, added.Category, box));
            }

            foreach (var modified in delta.Modified) {
                if (!modified.Readable) {
                    if (deletedSet is not null && deletedSet.Contains(modified.ElementId)) continue;
                    return GapResult(RegionGap.IncompleteInterval, $"Modified element {modified.ElementId} could not be read.", spans);
                }
                var wasObserved = observedById.TryGetValue((prior.Placement, modified.ElementId), out var priorObs);
                var uniqueId = modified.UniqueId ?? priorObs?.UniqueId;
                var category = modified.Category ?? priorObs?.Category;
                if (!wasObserved && IsExcludedByRules(searched.Rules, docKey, prior.Placement, uniqueId, category))
                    continue;
                if (modified.CurrentHostBox is not { } newBox)
                    return GapResult(RegionGap.IncompleteInterval, $"Modified element {modified.ElementId} has unreadable bounds.", spans);

                if (newBox.Overlaps(searched.Reach)) {
                    if (!IsExcludedByRules(searched.Rules, docKey, prior.Placement, uniqueId, category)
                        && entrantKeys.Add((prior.Placement, modified.ElementId))) {
                        entrants.Add(new RegionRebaseSubject(prior.Placement, docKey, uniqueId ?? modified.ElementId.ToString(),
                            modified.ElementId, category, newBox));
                    }
                } else if (wasObserved && (priorObs!.HostBox is not { } oldBox || oldBox.Overlaps(searched.Reach))) {
                    if (departureKeys.Add((prior.Placement, modified.ElementId))) {
                        departures.Add(new RegionRebaseSubject(prior.Placement, docKey, uniqueId ?? priorObs.UniqueId,
                            modified.ElementId, category, priorObs.HostBox));
                    }
                }
            }

            foreach (var deletedId in delta.Deleted) {
                if (!observedById.TryGetValue((prior.Placement, deletedId), out var priorObs)) continue;
                if (priorObs.HostBox is { } oldBox && !oldBox.Overlaps(searched.Reach)) continue;
                if (departureKeys.Add((prior.Placement, deletedId))) {
                    departures.Add(new RegionRebaseSubject(prior.Placement, docKey, priorObs.UniqueId,
                        deletedId, priorObs.Category, priorObs.HostBox));
                }
            }
        }

        if (entrants.Count > 0) {
            return new RegionRebaseResult(
                new RegionRebase(
                    RegionRebaseKind.Entrant,
                    spans,
                    entrants,
                    departures,
                    ClearValid: false,
                    BlockedValid: false,
                    Gap: null,
                    Reason: DescribeEntrants(entrants)),
                Region: null);
        }

        if (departures.Count > 0) {
            return new RegionRebaseResult(
                new RegionRebase(
                    RegionRebaseKind.Departure,
                    spans,
                    entrants,
                    departures,
                    ClearValid: true,
                    BlockedValid: false,
                    Gap: null,
                    Reason: DescribeDepartures(departures)),
                Region: null);
        }

        var rebased = searched with { Revision = currentHost.Revision.Basis!.Revision };
        return new RegionRebaseResult(
            new RegionRebase(
                RegionRebaseKind.OutsideReach,
                spans,
                entrants,
                departures,
                ClearValid: true,
                BlockedValid: true,
                Gap: null,
                Reason: "All edits in the interval lie outside searched reach."),
            Region: rebased);
    }

    /// <summary>True when both source lists represent the exact same placements, documents, revisions,
    /// openings, availability states, and source-to-host transforms.</summary>
    public static bool SameSources(IReadOnlyList<SourceObservation> left, IReadOnlyList<SourceObservation> right) =>
        left.Count == right.Count
        && left.All(s => right.Any(o => o.Placement == s.Placement && o.DocumentKey == s.DocumentKey
            && o.Revision == s.Revision && o.Availability == s.Availability && o.ToHost.SequenceEqual(s.ToHost)));

    private static RegionGap? CoverageGap(this SearchedRegion searched, SearchedRegion asked) {
        if (!searched.Reach.Contains(asked.Reach)) return RegionGap.OutsideReach;
        if (!Narrows(asked.Rules, searched.Rules)) return RegionGap.BroaderRules;
        return searched.Omissions.Any(o => o.Box is not { } box || box.Overlaps(asked.Reach)) ? RegionGap.Omitted : null;
    }

    private static bool IsExcludedByRules(Resolved rules, string docKey, Placement placement, string? uniqueId, string? category) {
        if (uniqueId is not null && rules.Exclusions.Any(e =>
                e.DocumentKey == docKey && e.Placement == placement && e.SubjectUniqueId == uniqueId))
            return true;
        if (rules.Categories.Count > 0 && category is not null
            && !rules.Categories.Contains(category, StringComparer.OrdinalIgnoreCase))
            return true;
        return false;
    }

    private static RegionRebaseResult GapResult(RegionGap gap, string reason, IReadOnlyList<SourceRebaseSpan> spans) =>
        new(new RegionRebase(
            RegionRebaseKind.Gap,
            spans,
            [],
            [],
            ClearValid: false,
            BlockedValid: false,
            Gap: gap,
            Reason: reason), null);

    private static string DescribeEntrants(IReadOnlyList<RegionRebaseSubject> entrants) {
        var names = string.Join(", ", entrants.Take(3).Select(FormatSubject));
        var extra = entrants.Count > 3 ? $" (+{entrants.Count - 3} more)" : "";
        return $"Obstacle entered searched region and invalidated prior coverage: {names}{extra}.";
    }

    private static string DescribeDepartures(IReadOnlyList<RegionRebaseSubject> departures) {
        var names = string.Join(", ", departures.Take(3).Select(FormatSubject));
        var extra = departures.Count > 3 ? $" (+{departures.Count - 3} more)" : "";
        return $"Observed element departed searched region: {names}{extra}; CLEAR remains valid, BLOCKED/advisory is stale.";
    }

    private static string FormatSubject(RegionRebaseSubject subject) =>
        string.IsNullOrWhiteSpace(subject.Category)
            ? $"{subject.UniqueId} (id {subject.ElementId})"
            : $"{subject.Category} {subject.UniqueId} (id {subject.ElementId})";

    private static bool Narrows(Resolved asked, Resolved searched) =>
        asked.Representation == searched.Representation
        && asked.Sources.All(searched.Sources.Contains)
        && asked.Kinds.All(searched.Kinds.Contains)
        && (searched.Categories.Count == 0
            || (asked.Categories.Count > 0 && asked.Categories.All(c => searched.Categories.Contains(c, StringComparer.OrdinalIgnoreCase))))
        && (searched.Layers.Count == 0 || asked.Layers.SequenceEqual(searched.Layers))
        && searched.Exclusions.All(asked.Exclusions.Contains);
}
