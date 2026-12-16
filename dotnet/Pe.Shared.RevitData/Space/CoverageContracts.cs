using System.Runtime.Serialization;

namespace Pe.Shared.RevitData.Space;

/// <summary>Stable source placement. Numeric Revit ids are payload, never exclusion identity.</summary>
public sealed record Placement(string HostDocumentKey, string? LinkUniqueId);
public sealed record SubjectExclusion(string DocumentKey, Placement Placement, string SubjectUniqueId);
public enum RevisionKind {
    [EnumMember(Value = "observed")] Observed,
    [EnumMember(Value = "unavailable")] Unavailable
}
public enum AcquisitionOutcome {
    [EnumMember(Value = "acquired")] Acquired,
    [EnumMember(Value = "empty")] Empty,
    [EnumMember(Value = "partial")] Partial,
    [EnumMember(Value = "failed")] Failed,
    [EnumMember(Value = "deferred")] Deferred,
    [EnumMember(Value = "approximate")] Approximate,
    [EnumMember(Value = "outside-scope")] OutsideScope
}
public enum AcquisitionReason {
    [EnumMember(Value = "none")] None,
    [EnumMember(Value = "geometry-read")] GeometryRead,
    [EnumMember(Value = "triangulate")] Triangulate,
    [EnumMember(Value = "budget")] Budget,
    [EnumMember(Value = "unsupported")] Unsupported
}
public enum CoverageReason {
    [EnumMember(Value = "source-unread")] SourceUnread,
    [EnumMember(Value = "partial-geometry")] PartialGeometry,
    [EnumMember(Value = "failed-geometry")] FailedGeometry,
    [EnumMember(Value = "deferred")] Deferred,
    [EnumMember(Value = "approximate")] Approximate
}
public enum RevisionUnavailableReason {
    [EnumMember(Value = "not-recorded")] NotRecorded,
    [EnumMember(Value = "source-unread")] SourceUnread
}
public sealed record SourceRevision(RevisionKind Kind, long? ChangeRevision, string? Version, RevisionUnavailableReason? Reason,
    DocumentOpenFence? Opening = null, DocumentBasisRef? Basis = null);
public sealed record SourceObservation(Placement Placement, string? DocumentKey, SourceRevision Revision,
    IReadOnlyList<double> ToHost, SceneSourceState Availability);
public sealed record Acquisition(Placement Placement, string SubjectUniqueId, AcquisitionOutcome Outcome, AcquisitionReason Reason);
public sealed record CoverageGap(Placement Placement, string? SubjectUniqueId, CoverageReason Reason, int Count);

public enum RepresentationKind {
    [EnumMember(Value = "native-mesh")] NativeMesh,
    [EnumMember(Value = "native-curves")] NativeCurves
}

/// <summary>Source-local identity of one native reading. The same linked element read through two link
/// instances has one key: placement is never part of it, so a reading is reusable across placements.</summary>
public sealed record ObservationKey(string SourceDocumentKey, string UniqueId, string VersionGuid, RepresentationKind Representation);

/// <summary>One reading placed in a host. ToHost is the column-major 4x4 source-to-host transform.</summary>
public sealed record PlacedObservation(ObservationKey Key, Placement Placement, IReadOnlyList<double> ToHost);

/// <summary>Something inside a searched reach that was not read. Box null means its extent is unknown,
/// so it withholds the whole region. Subject null means the whole placement (an unread source).</summary>
public sealed record Omission(Placement Placement, string? SubjectUniqueId, CoverageReason Reason, Aabb? Box = null);

/// <summary>Why a searched region cannot answer a question. Every one leaves the question UNKNOWN.</summary>
public enum RegionGap {
    [EnumMember(Value = "other-document")] OtherDocument,
    [EnumMember(Value = "other-opening")] OtherOpening,
    [EnumMember(Value = "outside-reach")] OutsideReach,
    [EnumMember(Value = "broader-rules")] BroaderRules,
    [EnumMember(Value = "omitted")] Omitted,
    [EnumMember(Value = "incomplete-interval")] IncompleteInterval
}

/// <summary>One completed search: in this host opening at this revision, everything the rules admit inside
/// Reach was read, except the listed omissions. It proves nothing outside Reach or beyond Rules.</summary>
public sealed record SearchedRegion(
    string HostDocumentKey,
    DocumentOpenFence Fence,
    long Revision,
    Aabb Reach,
    Resolved Rules,
    IReadOnlyList<Omission> Omissions
);

/// <summary>How a set of SDK document changes affects a previously searched region.</summary>
public enum RegionRebaseKind {
    [EnumMember(Value = "outside-reach")] OutsideReach,
    [EnumMember(Value = "departure")] Departure,
    [EnumMember(Value = "entrant")] Entrant,
    [EnumMember(Value = "gap")] Gap
}

/// <summary>One element that entered or departed a searched region during rebase.</summary>
public sealed record RegionRebaseSubject(
    Placement Placement,
    string DocumentKey,
    string UniqueId,
    long ElementId,
    string? Category = null,
    Aabb? Box = null
);

/// <summary>One source opening's SDK edit interval examined during a region rebase.</summary>
public sealed record SourceRebaseSpan(
    Placement Placement,
    DocumentChangeSpan Span
);

/// <summary>Explanation of how SDK edits between a prior searched region and the current opening affected coverage and prior verdicts.</summary>
public sealed record RegionRebase(
    RegionRebaseKind Kind,
    IReadOnlyList<SourceRebaseSpan> Spans,
    IReadOnlyList<RegionRebaseSubject> Entrants,
    IReadOnlyList<RegionRebaseSubject> Departures,
    bool ClearValid,
    bool BlockedValid,
    RegionGap? Gap = null,
    string? Reason = null
);

/// <summary>Observed basis and acquisition, never a claim that a retained answer is current.</summary>
public sealed record SpatialEvidence(string DocumentKey, long? Revision, DateTime ObservedAt, string Frame,
    Resolved Resolved, IReadOnlyList<SourceObservation> Sources, IReadOnlyList<Acquisition> Acquisition,
    IReadOnlyList<CoverageGap> Coverage) : IObserved {
    public const string HostInternalFt = "host-internal-ft";
    public GeometryCost? GeometryCost { get; init; }
    /// <summary>The searched region this acquisition covered (with any omissions inside its reach), or null when no acquisition was performed.</summary>
    public SearchedRegion? SearchedRegion { get; init; }
    /// <summary>True when this answer reused an existing covering session acquisition instead of re-reading Revit geometry.</summary>
    public bool Reused { get; init; }
    /// <summary>Result of rebasing a prior searched region across SDK document changes, when a prior covering region existed.</summary>
    public RegionRebase? Rebase { get; init; }

    public bool SameSources(SpatialEvidence other) => this.Sources.Count == other.Sources.Count
        && this.Sources.All(s => other.Sources.Any(o => o.Placement == s.Placement && o.DocumentKey == s.DocumentKey
            && o.Revision == s.Revision && o.Availability == s.Availability && o.ToHost.SequenceEqual(s.ToHost)));

    /// <summary>Refuse absent or corrupt basis before it can authorize a retained native measurement.</summary>
    public void RequireBasis(string documentKey, long revision, DocumentOpenFence opening) {
        if (this.DocumentKey != documentKey || this.Revision != revision || this.ObservedAt == default
            || this.Frame != HostInternalFt || !this.Resolved.AcquisitionRequested || this.Sources.Count == 0
            || this.Sources.Select(s => s.Placement).Distinct().Count() != this.Sources.Count
            || !this.Sources.Any(s => s.Placement.LinkUniqueId is null && s.DocumentKey == documentKey
                && s.Revision.ChangeRevision == revision && s.Revision.Opening == opening && s.Availability == SceneSourceState.Loaded)
            || this.Sources.Any(s => s.Placement.HostDocumentKey != documentKey
                || s.ToHost.Count != 16 || s.ToHost.Any(v => double.IsNaN(v) || double.IsInfinity(v))
                || s.Availability == SceneSourceState.Loaded && (s.DocumentKey is null || s.Revision.Kind != RevisionKind.Observed || s.Revision.ChangeRevision is null || s.Revision.Opening is null)
                || (s.Revision.Basis is { } basis && (basis.Key != s.DocumentKey || basis.Fence != s.Revision.Opening || basis.Revision != s.Revision.ChangeRevision)))
            || this.Acquisition.Any(a => string.IsNullOrEmpty(a.SubjectUniqueId) || !this.Sources.Any(s => s.Placement == a.Placement))
            || this.Coverage.Any(g => g.Count < 1 || !this.Sources.Any(s => s.Placement == g.Placement)))
            throw new InvalidOperationException("Space evidence has no matching observed document basis.");
    }
}

/// <summary>Full scene evidence lives in PSC1. Both RPC evidence projections carry only these fixed counts and its reference.</summary>
public sealed record SceneEvidence(string DocumentKey, long? Revision, DateTime ObservedAt, string Frame,
    SceneEvidenceSummary Summary, SceneArtifactReference Artifact) : IObserved {
    public static SceneEvidence From(SpatialEvidence evidence, SceneArtifactReference artifact) => new(
        evidence.DocumentKey, evidence.Revision, evidence.ObservedAt, evidence.Frame,
        new SceneEvidenceSummary(evidence.Resolved.AcquisitionRequested, evidence.Resolved.Representation,
            new SceneSourceCounts(
                evidence.Sources.Count(s => s.Availability == SceneSourceState.Loaded),
                evidence.Sources.Count(s => s.Availability == SceneSourceState.Unloaded),
                evidence.Sources.Count(s => s.Availability == SceneSourceState.Unavailable)),
            new SceneAcquisitionCounts(
                evidence.Acquisition.Count(a => a.Outcome == AcquisitionOutcome.Acquired),
                evidence.Acquisition.Count(a => a.Outcome == AcquisitionOutcome.Empty),
                evidence.Acquisition.Count(a => a.Outcome == AcquisitionOutcome.Partial),
                evidence.Acquisition.Count(a => a.Outcome == AcquisitionOutcome.Failed),
                evidence.Acquisition.Count(a => a.Outcome == AcquisitionOutcome.Deferred),
                evidence.Acquisition.Count(a => a.Outcome == AcquisitionOutcome.Approximate),
                evidence.Acquisition.Count(a => a.Outcome == AcquisitionOutcome.OutsideScope)),
            new SceneCoverageCounts(
                evidence.Coverage.Where(g => g.Reason == CoverageReason.SourceUnread).Sum(g => g.Count),
                evidence.Coverage.Where(g => g.Reason == CoverageReason.PartialGeometry).Sum(g => g.Count),
                evidence.Coverage.Where(g => g.Reason == CoverageReason.FailedGeometry).Sum(g => g.Count),
                evidence.Coverage.Where(g => g.Reason == CoverageReason.Deferred).Sum(g => g.Count),
                evidence.Coverage.Where(g => g.Reason == CoverageReason.Approximate).Sum(g => g.Count))), artifact);
}
public sealed record SceneArtifactReference(string Id, string Url, long Bytes);
public sealed record SceneEvidenceSummary(bool AcquisitionRequested, string Representation,
    SceneSourceCounts Sources, SceneAcquisitionCounts Acquisition, SceneCoverageCounts Coverage);
public sealed record SceneSourceCounts(int Loaded, int Unloaded, int Unavailable);
public sealed record SceneAcquisitionCounts(int Acquired, int Empty, int Partial, int Failed, int Deferred, int Approximate, int OutsideScope);
public sealed record SceneCoverageCounts(int SourceUnread, int PartialGeometry, int FailedGeometry, int Deferred, int Approximate);

public sealed record GeometrySourceCost(string Source, long? LinkInstanceId, int Count, int LoadOnlyCount, double Cost) {
    /// <summary>What this source's geometry pack served; null when the source read no pack.</summary>
    public GeometryReuse? Reuse { get; init; }
}
/// <summary>One source's geometry pack in one operation. Hits were served from disk; Misses were captured; Volatile elements
///     (no version, or this session's version) were captured and never stored. The tripwire re-read Sampled records before any
///     hit: Dead ones belong to a deleted or newer element version, and one Mismatched record discards the pack (Discarded).
///     Full: the pack reached its size limit, admitted nothing new and kept serving what it holds. Held: another process held
///     the pack, so this operation read nothing from it and wrote nothing to it.</summary>
public sealed record GeometryReuse(int Hits, int Misses, int Appended, int Volatile, int Sampled, int Dead, int Mismatched, bool Discarded, bool Full, bool Held) {
    public double TripwireMilliseconds { get; init; }
}
/// <summary>Acquisition evidence, not a memory cap. Native geometry remains allocated until document close.</summary>
public sealed record GeometryCost(int PlannedCount, double PlannedCost, IReadOnlyList<GeometrySourceCost> PerSource,
    int NewlyTessellatedCount, int CumulativeTessellatedCount);
// ponytail: counts, not ids - a detailed SA 7 read touches ~56k elements, several MiB past the 2 MiB Readings frame cap.
