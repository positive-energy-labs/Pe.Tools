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

public enum ChangeSubject { Obstacle, Level, ElementType, Import }

/// <summary>One element touched in a source's SDK change interval (added or modified),
/// with its current host-frame bounding box when still present in the source document.</summary>
public sealed record ChangedElementBox(
    long ElementId,
    string? UniqueId,
    string? Category,
    Aabb? CurrentHostBox,
    bool Readable,
    ChangeSubject Subject = ChangeSubject.Obstacle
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

/// <summary>Compiled coverage requirement for one spatial question.</summary>
public sealed record CoverageAsk(
    EvidenceBasis ExpectedBasis,
    Aabb Box,
    SpaceDetail Detail,
    SpaceCaptureRules Rules,
    IReadOnlyList<Aabb>? Boxes = null,
    bool AllowDisclosedOmissions = false
) {
    public IReadOnlyList<Aabb> RequiredBoxes => this.Boxes ?? [this.Box];
}

/// <summary>Proven coverage over one <see cref="EvidenceBasis" />. Constructible ONLY by <see cref="SpaceCoverage.Cover" />.</summary>
public sealed record Coverage {
    internal Coverage(
        EvidenceBasis basis,
        Aabb box,
        SpaceDetail detail,
        IReadOnlyList<SearchedBox> contributing,
        IReadOnlyList<Omission>? disclosedOmissions = null,
        bool exactDetail = true
    ) => (this.Basis, this.Box, this.Detail, this.Contributing, this.DisclosedOmissions, this.ExactDetail) =
        (basis, box, detail, contributing, disclosedOmissions ?? [], exactDetail);
    public EvidenceBasis Basis { get; }
    public Aabb Box { get; }
    public SpaceDetail Detail { get; }
    public IReadOnlyList<SearchedBox> Contributing { get; }
    public IReadOnlyList<Omission> DisclosedOmissions { get; }
    public bool ExactDetail { get; }
}

/// <summary>Result of <see cref="SpaceCoverage.Cover" />: either proven <see cref="Coverage" /> or a named <see cref="Gap" />.</summary>
public readonly record struct CoverageResult(Coverage? Covered, SpaceReplayGap? Gap) {
    public bool IsCovered => this.Covered is not null;
}

/// <summary>Single coverage authority for <c>Pe.Space</c>. Filters <see cref="SearchedBox" />es by ordered
/// <see cref="SpaceDetail" /> and individual rule dominance, checks scoped omissions, and proves exact multi-box
/// union coverage via <see cref="BoxCoverage.IsCovered" /> (never a hull).</summary>
public static class SpaceCoverage {
    public static CoverageResult Cover(EvidenceBasis basis, IReadOnlyList<SearchedBox>? searchedBoxes, CoverageAsk ask) {
        static CoverageResult Fail(
            SpaceReplayGapKind kind,
            string reason,
            RegionGap rg,
            Omission? om = null,
            Aabb? need = null,
            SpaceDetail? needDetail = null
        ) => new(null, new SpaceReplayGap(kind, reason, rg, Placement: om?.Placement, SubjectUniqueId: om?.SubjectUniqueId,
            NeededBox: need is { } b ? SpaceReplayGap.AcquirableBox(b) : null, NeededDetail: needDetail));

        if (ask.ExpectedBasis.HostDocumentKey != basis.HostDocumentKey)
            return Fail(SpaceReplayGapKind.OtherDocument, "Question targets a different document than the persisted observation.", RegionGap.OtherDocument);
        if (ask.ExpectedBasis.Fence != basis.Fence)
            return Fail(SpaceReplayGapKind.OtherOpening, "Question targets a different opening fence than the persisted observation.", RegionGap.OtherOpening);
        var basisOk = ask.AllowDisclosedOmissions
            ? HasSceneBasis(basis) && HasSceneBasis(ask.ExpectedBasis)
            : HasCompleteBasis(basis) && HasCompleteBasis(ask.ExpectedBasis);
        if (basis.Revision != ask.ExpectedBasis.Revision || !basisOk
            || !SourceObservations.SameSources(basis.Sources, ask.ExpectedBasis.Sources))
            return Fail(SpaceReplayGapKind.IncompatibleRevision, "Persisted observation lacks matching complete source basis.", RegionGap.IncompleteInterval);

        var requiredBoxes = ask.RequiredBoxes;
        if (requiredBoxes.Count == 0) {
            var unread = SourceInventory.UnreadOmissions(basis.Sources).ToArray();
            return new CoverageResult(
                new Coverage(basis, Aabb.Empty, ask.Detail, [], unread, exactDetail: ask.Detail != SpaceDetail.Outline),
                null);
        }

        var unionAsk = requiredBoxes[0];
        for (var i = 1; i < requiredBoxes.Count; i++) unionAsk = unionAsk.Union(requiredBoxes[i]);

        if (searchedBoxes is not { Count: > 0 })
            return Fail(SpaceReplayGapKind.OutsideReach, "No searched box covers the requested reach.", RegionGap.OutsideReach,
                need: unionAsk, needDetail: ask.Detail);

        var eligible = new List<SearchedBox>(searchedBoxes.Count);
        var eligibleBoxes = new List<Aabb>(searchedBoxes.Count);
        var cleanEligible = new List<SearchedBox>(searchedBoxes.Count);
        var cleanEligibleBoxes = new List<Aabb>(searchedBoxes.Count);
        var disclosed = new List<Omission>();
        var cleanDisclosed = new List<Omission>();
        bool sawBroader = false, sawBoxOmitted = false, hasGlobalOmission = false;
        Omission? firstOmission = null;

        foreach (var sb in searchedBoxes) {
            if (!BoxCoverage.IsValid(sb.Box)) continue;
            if (sb.Detail < ask.Detail || !RulesDominate(sb.Rules, ask.Rules, ask.Detail)) { sawBroader = true; continue; }
            if (ask.AllowDisclosedOmissions) {
                // Scene projections disclose omissions, unread sources, and budget cutoffs in Completeness
                // rather than refusing to draw what was acquired (strict verbs fail closed via the branch below).
                var hasRelevantDeferred = false;
                var boxDisclosed = new List<Omission>();
                foreach (var o in sb.Omissions) {
                    if (o.Box is not { } ob || requiredBoxes.Any(rb => ob.Overlaps(rb))) {
                        boxDisclosed.Add(o);
                        if (o.Reason == CoverageReason.Deferred) hasRelevantDeferred = true;
                    }
                }
                disclosed.AddRange(boxDisclosed);
                if (!hasRelevantDeferred) {
                    cleanEligible.Add(sb);
                    cleanEligibleBoxes.Add(sb.Box);
                    cleanDisclosed.AddRange(boxDisclosed);
                }
            } else if (FindWithholdingOmission(sb.Omissions, unionAsk, ask.Detail, out var isGlobal) is { } om) {
                firstOmission ??= om;
                if (isGlobal) hasGlobalOmission = true; else sawBoxOmitted = true;
                continue;
            }
            eligible.Add(sb);
            eligibleBoxes.Add(sb.Box);
        }

        if (hasGlobalOmission)
            return Fail(SpaceReplayGapKind.Omitted, "Persisted observation has an unread-source or partial-geometry omission.", RegionGap.Omitted, firstOmission);

        if (ask.AllowDisclosedOmissions && cleanEligibleBoxes.Count > 0
            && requiredBoxes.All(reqBox => BoxCoverage.IsCovered(cleanEligibleBoxes, reqBox))) {
            var allCleanDisclosed = cleanDisclosed.Concat(SourceInventory.UnreadOmissions(basis.Sources)).Distinct().ToArray();
            var cleanExact = ask.Detail != SpaceDetail.Outline && cleanEligible.All(b => b.Detail >= ask.Detail);
            return new CoverageResult(new Coverage(basis, unionAsk, ask.Detail, cleanEligible, allCleanDisclosed, cleanExact), null);
        }

        if (eligibleBoxes.Count > 0) {
            Aabb? missing = null;
            foreach (var reqBox in requiredBoxes) {
                if (!BoxCoverage.IsCovered(eligibleBoxes, reqBox))
                    missing = missing is { } m ? m.Union(reqBox) : reqBox;
            }
            if (missing is null) {
                var allDisclosed = ask.AllowDisclosedOmissions
                    ? disclosed.Concat(SourceInventory.UnreadOmissions(basis.Sources)).Distinct().ToArray()
                    : [];
                var exactDetail = ask.Detail != SpaceDetail.Outline && eligible.All(b => b.Detail >= ask.Detail);
                return new CoverageResult(new Coverage(basis, unionAsk, ask.Detail, eligible, allDisclosed, exactDetail), null);
            }
            if (sawBoxOmitted && !ask.AllowDisclosedOmissions)
                return Fail(SpaceReplayGapKind.Omitted, "Persisted observation has an intersecting or unlocated omission.", RegionGap.Omitted, firstOmission);
            return Fail(SpaceReplayGapKind.OutsideReach, "Requested reach crosses outside the observation's proven searched boxes.", RegionGap.OutsideReach,
                need: missing.Value, needDetail: ask.Detail);
        }

        if (sawBoxOmitted) {
            return ask.AllowDisclosedOmissions
                ? Fail(SpaceReplayGapKind.OutsideReach, "Persisted observation stopped before covering the requested reach.", RegionGap.OutsideReach,
                    firstOmission, need: unionAsk, needDetail: ask.Detail)
                : Fail(SpaceReplayGapKind.Omitted, "Persisted observation has an intersecting or unlocated omission.", RegionGap.Omitted, firstOmission);
        }
        return sawBroader
            ? (ask.AllowDisclosedOmissions
                ? Fail(SpaceReplayGapKind.OutsideReach, "Requested detail exceeds what the persisted observation captured.", RegionGap.OutsideReach,
                    need: unionAsk, needDetail: ask.Detail)
                : Fail(SpaceReplayGapKind.BroaderRules, "Requested rules or detail exceed what the persisted observation captured.", RegionGap.BroaderRules,
                    need: ask.Detail <= SpaceDetail.Mesh ? unionAsk : null,
                    needDetail: ask.Detail <= SpaceDetail.Mesh ? ask.Detail : null))
            : Fail(SpaceReplayGapKind.OutsideReach, "No valid searched box covers the requested reach.", RegionGap.OutsideReach,
                need: unionAsk, needDetail: ask.Detail);
    }

    /// <summary>The searched boxes one capture records: one per box it searched, each with the omissions that bear on it.</summary>
    public static IReadOnlyList<SearchedBox> SearchedBoxes(
        IEnumerable<Aabb> boxes, SpaceDetail detail, SpaceCaptureRules rules, IReadOnlyList<Omission> omissions
    ) => boxes.Select(box => new SearchedBox(box, detail, rules, ScopeTo(box, omissions))).ToArray();

    /// <summary>The searched boxes one recorded search stands for: each of its boxes with the omissions that bear on it.
    /// Every box of one search shares the omission instances, so memory stays boxes + omissions, never their product.</summary>
    public static IReadOnlyList<SearchedBox> SearchedBoxes(this SpaceSearch search) =>
        SearchedBoxes(search.Boxes, search.Detail, search.Rules, search.Omissions);

    /// <summary>Every searched box a snapshot's searches stand for, in search then box order.</summary>
    public static IReadOnlyList<SearchedBox> SearchedBoxes(this SpaceObservationSnapshot snapshot) =>
        snapshot.Searches.SelectMany(search => search.SearchedBoxes()).ToArray();

    /// <summary>A recorded search Pe.Space can resolve: a defined detail, complete rules, at least one valid box, and
    /// omissions whose extent is either absent (unknown, withholding everything) or a valid box. A malformed extent is
    /// refused, never scoped: non-overlap is read as proof of absence, so an inverted or non-finite box would clear.</summary>
    public static bool IsValid(SpaceSearch? search) =>
        search is { Rules: { } rules, Omissions: { } omissions, Boxes: { Count: > 0 } boxes }
        && Enum.IsDefined(typeof(SpaceDetail), search.Detail) && IsValid(rules)
        && boxes.All(BoxCoverage.IsValid) && omissions.All(IsValid);

    /// <summary>Capture rules with every list present, no null entry, and only defined kinds.</summary>
    public static bool IsValid(SpaceCaptureRules? rules) =>
        rules is { Sources: { } sources, Categories: { } categories, Kinds: { } kinds, Layers: { } layers, Exclusions: { } exclusions }
        && sources.All(s => Enum.IsDefined(typeof(SourceKind), s)) && kinds.All(k => Enum.IsDefined(typeof(PrimKind), k))
        && categories.All(c => c is not null) && layers.All(l => l is not null)
        && exclusions.All(e => e is { Placement: not null, DocumentKey: not null, SubjectUniqueId: not null });

    /// <summary>An omission with a placement, a defined reason, and an extent that is absent (unknown) or a valid box.</summary>
    public static bool IsValid(Omission? omission) =>
        omission is { Placement: not null } && Enum.IsDefined(typeof(CoverageReason), omission.Reason)
        && IsValidExtent(omission.Box);

    /// <summary>An absent extent is unknown and stays valid; a supplied one needs six finite, ordered coordinates.</summary>
    public static bool IsValidExtent(Aabb? extent) => extent is not { } box || BoxCoverage.IsValid(box);

    /// <summary>
    ///     The omissions one searched box must record: every global omission, every omission of unknown extent, and every
    ///     bounded one whose box overlaps it (closed, so a shared face still counts). Sound for any union of boxes: an
    ///     omitted element lies inside its box, so any searched box that covers a point of it overlaps that box and
    ///     keeps the omission, and <see cref="Cover" /> withholds it. A bounded omission wholly outside a box says nothing
    ///     about what was read inside it, so it is not repeated there (members × omissions once outgrew the runner's frame).
    /// </summary>
    public static IReadOnlyList<Omission> ScopeTo(Aabb box, IReadOnlyList<Omission> omissions) =>
        omissions.Where(o => IsGlobal(o) || o.Box is not { } extent || extent.Overlaps(box)).ToArray();

    /// <summary>
    ///     One placement-wide <see cref="CoverageReason.Deferred" /> omission (subject null) per placement in place of every
    ///     deferral in it: a slice stop defers what it has not read, tens of thousands at a time (Chadds SA 7 detailed:
    ///     35,377 bounded deferrals were 16 MB of one snapshot). Its box is the union of theirs, or null when any one's extent
    ///     was never read. Sound under <see cref="ScopeTo" /> and <see cref="Cover" />: a box that meets any deferred element
    ///     meets the union, so it still withholds every box the deferrals did. The subjects are counted in the capture's
    ///     placement-wide coverage gap (<see cref="CollapseDeferrals(IEnumerable{CoverageGap})" />). Other reasons are kept.
    /// </summary>
    public static IReadOnlyList<Omission> CollapseDeferrals(IEnumerable<Omission> omissions) {
        var kept = new List<Omission>();
        var deferred = new Dictionary<Placement, Omission>();
        var order = new List<Placement>();
        foreach (var o in omissions) {
            if (o.Reason != CoverageReason.Deferred) { kept.Add(o); continue; }
            if (!deferred.TryGetValue(o.Placement, out var folded)) {
                order.Add(o.Placement);
                deferred[o.Placement] = o with { SubjectUniqueId = null };
            } else if (folded.Box is { } box) {
                deferred[o.Placement] = folded with { Box = o.Box is { } next ? box.Union(next) : null };
            }
        }
        return kept.Distinct().Concat(order.Select(p => deferred[p])).ToArray();
    }

    /// <summary>
    ///     One placement-wide <see cref="CoverageReason.Deferred" /> gap per placement counting every distinct deferred
    ///     subject in it exactly once and adding every placement-wide gap's count, bounded by the union of their boxes, or
    ///     unbounded when any one's extent is unknown: the count the picture and Pea disclose, without one row per element.
    ///     Placement-wide gaps are never deduplicated by value: two captures each deferring seven are fourteen (an upper
    ///     bound), since equal counts never prove the same subjects. A repeated observation is dropped by its identity
    ///     before this. Callers check <see cref="DeferredCount" /> fits an <see cref="int" /> first. Other gaps are kept,
    ///     each once.
    /// </summary>
    public static IReadOnlyList<CoverageGap> CollapseDeferrals(IEnumerable<CoverageGap> gaps) {
        var all = gaps as IReadOnlyCollection<CoverageGap> ?? gaps.ToArray();
        var folded = CountedDeferrals(all)
            .GroupBy(g => g.Placement)
            .Select(group => new CoverageGap(group.Key, null, CoverageReason.Deferred, checked((int)group.Sum(g => (long)g.Count)),
                group.All(g => g.Box is not null) ? group.Select(g => g.Box!.Value).Aggregate((a, b) => a.Union(b)) : null));
        return all.Where(g => g.Reason != CoverageReason.Deferred).Distinct().Concat(folded).ToArray();
    }

    /// <summary>
    ///     Every deferral <see cref="CollapseDeferrals(IEnumerable{CoverageGap})" /> would count, across all placements, in
    ///     <see cref="long" />. Above <see cref="int.MaxValue" /> no <see cref="CoverageGap.Count" /> can carry it, so a
    ///     snapshot or composition that reaches it is invalid evidence rather than an overflow.
    /// </summary>
    public static long DeferredCount(IEnumerable<CoverageGap> gaps) => CountedDeferrals(gaps).Sum(g => (long)g.Count);

    // A subject gap names its one element, so the same subject twice is one deferral; each placement-wide gap counts its own.
    private static IEnumerable<CoverageGap> CountedDeferrals(IEnumerable<CoverageGap> gaps) {
        var deferrals = gaps.Where(g => g.Reason == CoverageReason.Deferred).ToArray();
        return deferrals.Where(g => g.SubjectUniqueId is not null).Distinct()
            .Concat(deferrals.Where(g => g.SubjectUniqueId is null));
    }

    private static bool IsGlobal(Omission o) =>
        o.Reason is CoverageReason.PartialGeometry or CoverageReason.SourceUnread or CoverageReason.Nested;

    internal static bool HasCompleteBasis(EvidenceBasis basis) =>
        HasSceneBasis(basis) && basis.Sources.All(s => s.Availability == SceneSourceState.Loaded);

    internal static bool HasSceneBasis(EvidenceBasis basis) =>
        SourceObservations.HasBasis(basis.Sources, basis.HostDocumentKey, basis.Revision, basis.Fence);

    private static bool RulesDominate(SpaceCaptureRules searched, SpaceCaptureRules asked, SpaceDetail askDetail) =>
        (!asked.AcquisitionRequested || searched.AcquisitionRequested)
        && (askDetail == SpaceDetail.Outline || searched.AcquisitionRequested)
        && asked.Sources.All(searched.Sources.Contains) && asked.Kinds.All(searched.Kinds.Contains)
        && (searched.Categories.Count == 0 || (asked.Categories.Count > 0 && asked.Categories.All(c => searched.Categories.Contains(c, StringComparer.OrdinalIgnoreCase))))
        && (searched.Layers.Count == 0 || asked.Layers.SequenceEqual(searched.Layers))
        && searched.Exclusions.All(asked.Exclusions.Contains);

    private static Omission? FindWithholdingOmission(IReadOnlyList<Omission>? omissions, Aabb askBox, SpaceDetail askDetail, out bool isGlobal) {
        isGlobal = false;
        if (omissions is not { Count: > 0 }) return null;
        Omission? boxLocal = null;
        foreach (var o in omissions) {
            if (IsGlobal(o)) { isGlobal = true; return o; }
            if (o.Reason == CoverageReason.Approximate && askDetail == SpaceDetail.Outline) continue;
            if (o.Box is not { } box || box.Overlaps(askBox)) boxLocal ??= o;
        }
        return boxLocal;
    }
}

public static class SearchedRegionExtensions {
    public static IReadOnlyList<SearchedBox> ToSearchedBoxes(this SearchedRegion region) =>
        region.Rules.CoversBox(region.Reach) ? [new SearchedBox(region.Reach, region.Rules.Detail, region.ToCaptureRules(), region.Omissions)] : [];

    public static CoverageAsk ToCoverageAsk(this SearchedRegion asked) =>
        new(asked.ToBasis(), asked.Reach, asked.Rules.Detail, asked.ToCaptureRules());

    private static bool HasBasis(this SearchedRegion region) => SpaceCoverage.HasCompleteBasis(region.ToBasis());

    /// <summary>One axis-aligned search must witness all eight corners. A null reach denotes the whole model.</summary>
    public static bool CoversBox(this Resolved rules, Aabb box) {
        if (rules.Reach is null) return rules.Scope is null;
        if (rules.Scope != box || rules.Reach.Count != 1 || rules.Reach[0] is not { Count: 24 } vertices) return false;
        var corners = new HashSet<Vec3>();
        for (var i = 0; i < vertices.Count; i += 3) {
            var p = new Vec3(vertices[i], vertices[i + 1], vertices[i + 2]);
            if ((p.X != box.MinX && p.X != box.MaxX) || (p.Y != box.MinY && p.Y != box.MaxY)
                || (p.Z != box.MinZ && p.Z != box.MaxZ)) return false;
            corners.Add(p);
        }
        // Vertical probes and planar slices repeat corners on each zero-width axis.
        return corners.Count == (box.MinX == box.MaxX ? 1 : 2) * (box.MinY == box.MaxY ? 1 : 2)
            * (box.MinZ == box.MaxZ ? 1 : 2);
    }

    /// <summary>Rebase <paramref name="searched" /> across the SDK change intervals for every contributing source opening.
    /// Any incomplete, unreadable, or missing interval produces an explicit <see cref="RegionRebaseKind.Gap" />,
    /// never a false CLEAR.</summary>
    public static RegionRebaseResult Rebase(
        this SearchedRegion searched,
        IReadOnlyList<ObservedRegionElement> observed,
        IReadOnlyList<SourceObservation> currentSources,
        IReadOnlyList<SourceChangeDelta> deltas
    ) {
        var spans = new List<SourceRebaseSpan>();

        var currentHost = currentSources.FirstOrDefault(s => s.Placement.LinkUniqueId is null);
        if (currentHost?.DocumentKey is { } currentHostKey && currentHostKey != searched.HostDocumentKey)
            return GapResult(RegionGap.OtherDocument, "Host document key changed.", spans);
        if (currentHost?.Revision.Opening is { } currentHostFence && currentHostFence != searched.Fence)
            return GapResult(RegionGap.OtherOpening, "Host opening fence changed.", spans);
        if (currentHost?.Revision.ChangeRevision is not { } revision || !searched.HasBasis()
            || !SourceObservations.HasBasis(currentSources, searched.HostDocumentKey, revision, searched.Fence)
            || searched.Sources.Count != currentSources.Count)
            return GapResult(RegionGap.IncompleteInterval, "Missing, duplicate or inconsistent source basis.", spans);

        var currentByPlacement = currentSources.ToDictionary(s => s.Placement);
        var deltaByPlacement = new Dictionary<Placement, SourceChangeDelta>(deltas.Count);
        foreach (var delta in deltas) {
            if (!currentByPlacement.ContainsKey(delta.Placement) || deltaByPlacement.ContainsKey(delta.Placement))
                return GapResult(RegionGap.IncompleteInterval, "Unknown or duplicate source change delta.", spans);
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

        foreach (var prior in searched.Sources) {
            if (!currentByPlacement.TryGetValue(prior.Placement, out var current))
                return GapResult(RegionGap.IncompleteInterval, "A source placement disappeared.", spans);
            if (prior.Availability != current.Availability || prior.OpenWorksets != current.OpenWorksets)
                return GapResult(RegionGap.IncompleteInterval, "Source availability or open worksets changed.", spans);
            if (!prior.ToHost.SequenceEqual(current.ToHost))
                return GapResult(RegionGap.IncompleteInterval, "Source placement transform changed.", spans);

            var priorBasis = prior.Revision.Basis;
            var currentBasis = current.Revision.Basis;
            if (priorBasis is null || currentBasis is null)
                return GapResult(RegionGap.IncompleteInterval, "Missing SDK DocumentBasis for loaded source.", spans);
            if (priorBasis.Key != currentBasis.Key)
                return GapResult(RegionGap.OtherDocument, "Source document key changed.", spans);
            if (priorBasis.Source != currentBasis.Source || priorBasis.Fence != currentBasis.Fence)
                return GapResult(RegionGap.OtherOpening, "Source opening fence changed.", spans);

            if (priorBasis == currentBasis && prior.Revision.Version != current.Revision.Version)
                return GapResult(RegionGap.IncompleteInterval, "Source version changed without an SDK revision.", spans);

            var expectedSpan = new DocumentChangeSpan(priorBasis, currentBasis);
            spans.Add(new SourceRebaseSpan(prior.Placement, expectedSpan));

            if (!deltaByPlacement.TryGetValue(prior.Placement, out var delta)) {
                if (priorBasis == currentBasis) continue;
                return GapResult(RegionGap.IncompleteInterval, "Missing SDK change interval for edited source.", spans);
            }
            if (!delta.Complete)
                return GapResult(RegionGap.IncompleteInterval, delta.GapReason ?? "Incomplete SDK change interval.", spans);
            if (delta.Span != expectedSpan)
                return GapResult(RegionGap.IncompleteInterval, "SDK change span does not match source basis.", spans);

            var curves = searched.Rules.Kinds.Contains(PrimKind.Curve2D);
            // Deleted ids have no class left to inspect. A deleted level can change every CAD ribbon.
            if ((curves && delta.Deleted.Count != 0) || delta.Added.Concat(delta.Modified).Any(e =>
                    e.Subject == ChangeSubject.ElementType || curves && e.Subject == ChangeSubject.Level))
                return GapResult(RegionGap.IncompleteInterval, "A geometry dependency may have changed.", spans);
            var docKey = currentBasis.Key;
            var deletedSet = delta.Deleted.Count > 0 ? new HashSet<long>(delta.Deleted) : null;

            foreach (var added in delta.Added) {
                if (added.Subject == ChangeSubject.Level) continue;
                if (!added.Readable) {
                    if (deletedSet is not null && deletedSet.Contains(added.ElementId)) continue;
                    return GapResult(RegionGap.IncompleteInterval, $"Added element {added.ElementId} could not be read.", spans);
                }
                if (IsExcludedByRules(searched.Rules, docKey, prior.Placement, added.UniqueId, added.Category))
                    continue;
                if (added.BoundsFor(searched.Reach, curves) is not { } box)
                    return GapResult(RegionGap.IncompleteInterval, $"Added element {added.ElementId} has unreadable bounds.", spans);
                if (box.Overlaps(searched.Reach) && entrantKeys.Add((prior.Placement, added.ElementId)))
                    entrants.Add(new RegionRebaseSubject(prior.Placement, docKey, added.UniqueId ?? added.ElementId.ToString(),
                        added.ElementId, added.Category, box));
            }

            foreach (var modified in delta.Modified) {
                if (modified.Subject == ChangeSubject.Level) continue;
                if (!modified.Readable) {
                    if (deletedSet is not null && deletedSet.Contains(modified.ElementId)) continue;
                    return GapResult(RegionGap.IncompleteInterval, $"Modified element {modified.ElementId} could not be read.", spans);
                }
                var wasObserved = observedById.TryGetValue((prior.Placement, modified.ElementId), out var priorObs);
                var uniqueId = modified.UniqueId ?? priorObs?.UniqueId;
                var category = modified.Category ?? priorObs?.Category;
                if (!wasObserved && IsExcludedByRules(searched.Rules, docKey, prior.Placement, uniqueId, category))
                    continue;
                if (modified.BoundsFor(searched.Reach, curves) is not { } newBox)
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
                    Gap: null,
                    Reason: DescribeDepartures(departures)),
                Region: null);
        }

        var rebased = searched with { Revision = revision, Sources = currentSources };
        return new RegionRebaseResult(
            new RegionRebase(
                RegionRebaseKind.OutsideReach,
                spans,
                entrants,
                departures,
                Gap: null,
                Reason: "All edits in the interval lie outside searched reach."),
            Region: rebased);
    }

    // A flat import can produce a ribbon up to the level above it. Use the same upward
    // extent as the acquisition planner even when the native box is below the question.
    public static Aabb ImportReach(this Aabb native, Aabb scope) =>
        native with { MaxZ = Math.Max(native.MaxZ, scope.MaxZ) };

    private static Aabb? BoundsFor(this ChangedElementBox edit, Aabb scope, bool curves) =>
        curves && edit.Subject == ChangeSubject.Import ? edit.CurrentHostBox?.ImportReach(scope) : edit.CurrentHostBox;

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
        return $"Observed element departed searched region: {names}{extra}.";
    }

    private static string FormatSubject(RegionRebaseSubject subject) =>
        string.IsNullOrWhiteSpace(subject.Category)
            ? $"{subject.UniqueId} (id {subject.ElementId})"
            : $"{subject.Category} {subject.UniqueId} (id {subject.ElementId})";
}
