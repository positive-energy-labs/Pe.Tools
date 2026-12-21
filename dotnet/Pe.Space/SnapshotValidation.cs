namespace Pe.Space;

public static partial class SpaceReplay {
    public static string? SnapshotDefect(SpaceObservationSnapshot? snapshot) {
        if (snapshot is null) return "Observation snapshot is missing.";
        if (snapshot.Basis is not { Fence: not null, Sources: { } basisSources } basis
            || string.IsNullOrWhiteSpace(basis.HostDocumentKey)
            || basisSources.Any(s => s is not { Placement: not null, Revision: not null, ToHost: not null }))
            return "Observation snapshot is missing its evidence basis, fence, or source observations.";
        if (snapshot.Frame != SpatialEvidence.HostInternalFt)
            return $"Observation snapshot frame '{snapshot.Frame}' is not '{SpatialEvidence.HostInternalFt}'.";
        if (snapshot.Searches is not { } searches || !searches.All(SpaceCoverage.IsValid))
            return "Observation snapshot contains an invalid search (detail, rules, boxes, or omission extent).";
        if (snapshot.Coverage is not { } coverage
            || !coverage.All(g => g is { Placement: not null, Count: >= 1 } && Enum.IsDefined(typeof(CoverageReason), g.Reason)
                && SpaceCoverage.IsValidExtent(g.Box)))
            return "Observation snapshot is missing its coverage or contains an invalid coverage gap.";
        if (SpaceCoverage.DeferredCount(coverage) > int.MaxValue)
            return $"Observation snapshot defers more elements than a coverage count can carry ({int.MaxValue}).";
        if (UnpairedDeferral(searches, coverage) is { } unpaired)
            return $"Observation snapshot defers elements on placement '{FormatPlacement(unpaired)}' that none of its searches omits.";
        if (snapshot.Sources is not { } sources || !sources.All(IsValidSource))
            return "Observation snapshot is missing its placed sources or contains an invalid placed element or extent.";
        if (snapshot.Chunks is not { } chunks || chunks.Any(c => c?.Key is null))
            return "Observation snapshot is missing its chunk table or contains an invalid chunk reference.";
        if (snapshot.FocusReadings?.All(f => f is { Subject: not null } && Enum.IsDefined(typeof(FocusReadingStatus), f.Status)
                && SpaceCoverage.IsValidExtent(f.Bounds)) == false)
            return "Observation snapshot contains an invalid focus reading or extent.";
        return null;
    }

    private static Placement? UnpairedDeferral(IReadOnlyList<SpaceSearch> searches, IReadOnlyList<CoverageGap> coverage) {
        if (searches.Count == 0) return null;
        var omitted = new HashSet<Placement>(searches.SelectMany(s => s.Omissions)
            .Where(o => o.Reason == CoverageReason.Deferred).Select(o => o.Placement));
        return coverage.FirstOrDefault(g => g is { SubjectUniqueId: null, Reason: CoverageReason.Deferred }
            && !omitted.Contains(g.Placement))?.Placement;
    }

    private static bool IsValidSource(PlacedSourceSnapshot? source) =>
        source is { Placement: not null, Elements: { } elements } && Enum.IsDefined(typeof(SourceKind), source.Kind)
        && elements.All(e => e is not null && Enum.IsDefined(typeof(AcquisitionOutcome), e.Outcome)
            && Enum.IsDefined(typeof(AcquisitionReason), e.Reason) && SpaceCoverage.IsValidExtent(e.HostBox));
}
