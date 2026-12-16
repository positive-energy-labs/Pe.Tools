using Pe.Shared.RevitData;

namespace Pe.Space;

// Pure records for what a question read and what it left out. Session memory and evidence (Revit adapter) and
// durable host persistence (J4) both hold these shapes; neither owns a second definition of coverage.

public enum RepresentationKind { NativeMesh, NativeCurves }

/// <summary>Source-local identity of one native reading. The same linked element read through two link
/// instances has one key: placement is never part of it, so a reading is reusable across placements.</summary>
public sealed record ObservationKey(string SourceDocumentKey, string UniqueId, string VersionGuid, RepresentationKind Representation);

/// <summary>One reading placed in a host. ToHost is the column-major 4x4 source-to-host transform.</summary>
public sealed record PlacedObservation(ObservationKey Key, Placement Placement, IReadOnlyList<double> ToHost);

/// <summary>Something inside a searched reach that was not read. Box null means its extent is unknown,
/// so it withholds the whole region. Subject null means the whole placement (an unread source).</summary>
public sealed record Omission(Placement Placement, string? SubjectUniqueId, CoverageReason Reason, Aabb? Box = null);

/// <summary>Why a searched region cannot answer a question. Every one leaves the question UNKNOWN.</summary>
public enum RegionGap { OtherDocument, OtherOpening, OtherRevision, OutsideReach, BroaderRules, Omitted }

/// <summary>One completed search: in this host opening at this revision, everything the rules admit inside
/// Reach was read, except the listed omissions. It proves nothing outside Reach or beyond Rules.</summary>
public sealed record SearchedRegion(
    string HostDocumentKey,
    DocumentOpenFence Fence,
    long Revision,
    Aabb Reach,
    Resolved Rules,
    IReadOnlyList<Omission> Omissions
) {
    /// <summary>Null when this region alone proves complete coverage for the asked region; otherwise the first gap.
    /// Rules may only narrow: the question may look at fewer sources, categories and kinds, and exclude more.</summary>
    public RegionGap? Gap(SearchedRegion asked) {
        if (asked.HostDocumentKey != this.HostDocumentKey) return RegionGap.OtherDocument;
        if (asked.Fence != this.Fence) return RegionGap.OtherOpening;
        if (asked.Revision != this.Revision) return RegionGap.OtherRevision;
        if (!this.Reach.Contains(asked.Reach)) return RegionGap.OutsideReach;
        if (!Narrows(asked.Rules, this.Rules)) return RegionGap.BroaderRules;
        return this.Omissions.Any(o => o.Box is not { } box || box.Overlaps(asked.Reach)) ? RegionGap.Omitted : null;
    }

    private static bool Narrows(Resolved asked, Resolved searched) =>
        asked.Representation == searched.Representation
        && asked.Sources.All(searched.Sources.Contains)
        && asked.Kinds.All(searched.Kinds.Contains)
        && asked.Categories.All(c => searched.Categories.Contains(c, StringComparer.OrdinalIgnoreCase))
        && (searched.Layers.Count == 0 || asked.Layers.SequenceEqual(searched.Layers))
        && searched.Exclusions.All(asked.Exclusions.Contains);
}
