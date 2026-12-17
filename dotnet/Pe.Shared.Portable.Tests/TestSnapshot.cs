using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Space;
using Pe.Space;

namespace Pe.Shared.Portable.Tests;

/// <summary>A test snapshot read at its region's own basis: the region counts as searched only when it is one complete
/// box (as a capture records it), or <paramref name="regions" /> names the searched regions outright.</summary>
internal static class TestSnapshot {
    internal static SpaceObservationSnapshot Of(int schemaVersion, string observationId, DateTime observedAt, string ruleVersion,
        string frame, SearchedRegion region, IReadOnlyList<CoverageGap> coverage, IReadOnlyList<PlacedSourceSnapshot> sources,
        IReadOnlyList<GeometryChunkRef> chunks, IReadOnlyList<SearchedRegion>? regions = null, SceneLevels? levels = null,
        IReadOnlyList<SceneUnavailableElement>? unavailableFocus = null) =>
        new(schemaVersion, observationId, observedAt, ruleVersion, frame,
            new ObservationBasis(region.HostDocumentKey, region.Fence, region.Revision, region.Sources),
            regions ?? (region.Rules.CoversBox(region.Reach) ? [region] : []),
            coverage, sources, chunks, levels, unavailableFocus);
}
