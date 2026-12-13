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
public sealed record SourceRevision(RevisionKind Kind, long? Epoch, string? Version, RevisionUnavailableReason? Reason);
public sealed record SourceObservation(Placement Placement, string? DocumentKey, SourceRevision Revision,
    IReadOnlyList<double> ToHost, SceneSourceState Availability);
public sealed record Acquisition(Placement Placement, string SubjectUniqueId, AcquisitionOutcome Outcome, AcquisitionReason Reason);
public sealed record CoverageGap(Placement Placement, string? SubjectUniqueId, CoverageReason Reason, int Count);

/// <summary>Observed basis and acquisition, never a claim that a retained answer is current.</summary>
public sealed record SpatialEvidence(string DocumentKey, long? Revision, DateTime ObservedAt, string Frame,
    Resolved Resolved, IReadOnlyList<SourceObservation> Sources, IReadOnlyList<Acquisition> Acquisition,
    IReadOnlyList<CoverageGap> Coverage) : IObserved {
    public const string HostInternalFt = "host-internal-ft";
    public const int DefaultMaxSummaryGaps = 16;

    private SpatialEvidenceSummary? _summary;

    public GeometryCost? GeometryCost { get; init; }

    /// <summary>Fixed-size source, acquisition and coverage summary. Preserved across <see cref="Summarize" />.</summary>
    public SpatialEvidenceSummary Summary {
        get => this._summary ?? SpatialEvidenceSummary.From(this);
        init => this._summary = value;
    }

    /// <summary>
    ///     True only when acquisition was requested, at least one source is loaded, every source is loaded,
    ///     zero coverage gaps exist, and no partial/failed/deferred/approximate acquisitions occurred (checking
    ///     both raw collections and any sealed summary so C# <c>with</c> mutations can never read stale completeness).
    /// </summary>
    public bool HasCompleteCoverage() {
        if (!this.Resolved.AcquisitionRequested) return false;
        if (this.Sources.Count == 0) return false;
        if (this.Sources.Any(s => s.Availability != SceneSourceState.Loaded)) return false;
        if (this.Coverage.Count > 0) return false;
        if (this.Acquisition.Any(a => a.Outcome is AcquisitionOutcome.Partial or AcquisitionOutcome.Failed
            or AcquisitionOutcome.Deferred or AcquisitionOutcome.Approximate)) return false;
        if (this._summary is { } summary) {
            if (!summary.Complete || !summary.Coverage.Complete) return false;
            if (summary.Sources.Loaded <= 0 || summary.Sources.Unloaded != 0 || summary.Sources.Unavailable != 0) return false;
            if (summary.Coverage.TotalGaps != 0) return false;
            if (summary.Acquisition is not { Partial: 0, Failed: 0, Deferred: 0, Approximate: 0 }) return false;
        }
        return true;
    }

    /// <summary>
    ///     Project evidence into a bounded summary for RPC/MCP callers: keeps <see cref="Sources" />
    ///     (loaded/unloaded/unavailable links), fixed acquisition and coverage counts in <see cref="Summary" />,
    ///     and at most <paramref name="maxGaps" /> top coverage gaps while dropping the per-element
    ///     <see cref="Acquisition" /> dump so scoped verbs never spill MCP token budgets.
    /// </summary>
    public SpatialEvidence Summarize(int maxGaps = DefaultMaxSummaryGaps, string? fullEvidenceRef = null) {
        if (maxGaps < 0) throw new ArgumentOutOfRangeException(nameof(maxGaps));
        var existing = this._summary;
        var keptGaps = Math.Min(this.Coverage.Count, maxGaps);
        SpatialEvidenceSummary summary;
        if (existing is not null) {
            var fresh = SpatialEvidenceSummary.From(
                this,
                keptGaps: keptGaps,
                acquisitionTruncated: existing.AcquisitionTruncated || this.Acquisition.Count > 0,
                fullEvidenceRef: fullEvidenceRef ?? existing.FullEvidenceRef);
            var totalGaps = Math.Max(existing.Coverage.TotalGaps, this.Coverage.Count);
            var acquisition = this.Acquisition.Count == 0 && existing.AcquisitionTruncated
                ? existing.Acquisition
                : new SceneAcquisitionCounts(
                    Math.Max(existing.Acquisition.Acquired, fresh.Acquisition.Acquired),
                    Math.Max(existing.Acquisition.Empty, fresh.Acquisition.Empty),
                    Math.Max(existing.Acquisition.Partial, fresh.Acquisition.Partial),
                    Math.Max(existing.Acquisition.Failed, fresh.Acquisition.Failed),
                    Math.Max(existing.Acquisition.Deferred, fresh.Acquisition.Deferred),
                    Math.Max(existing.Acquisition.Approximate, fresh.Acquisition.Approximate),
                    Math.Max(existing.Acquisition.OutsideScope, fresh.Acquisition.OutsideScope));
            var complete = existing.Complete
                && this.Resolved.AcquisitionRequested
                && fresh.Sources.Loaded > 0
                && fresh.Sources.Unloaded == 0
                && fresh.Sources.Unavailable == 0
                && totalGaps == 0
                && acquisition is { Partial: 0, Failed: 0, Deferred: 0, Approximate: 0 };
            summary = new SpatialEvidenceSummary(
                complete,
                fresh.Sources,
                acquisition,
                new SpatialCoverageSummary(
                    Complete: complete,
                    SourceUnread: Math.Max(existing.Coverage.SourceUnread, fresh.Coverage.SourceUnread),
                    PartialGeometry: Math.Max(existing.Coverage.PartialGeometry, fresh.Coverage.PartialGeometry),
                    FailedGeometry: Math.Max(existing.Coverage.FailedGeometry, fresh.Coverage.FailedGeometry),
                    Deferred: Math.Max(existing.Coverage.Deferred, fresh.Coverage.Deferred),
                    Approximate: Math.Max(existing.Coverage.Approximate, fresh.Coverage.Approximate),
                    TotalGaps: totalGaps,
                    OmittedGaps: Math.Max(0, totalGaps - keptGaps)),
                existing.AcquisitionTruncated || this.Acquisition.Count > 0,
                fullEvidenceRef ?? existing.FullEvidenceRef);
        } else {
            summary = SpatialEvidenceSummary.From(
                this,
                keptGaps: keptGaps,
                acquisitionTruncated: this.Acquisition.Count > 0,
                fullEvidenceRef: fullEvidenceRef);
        }

        var gaps = this.Coverage.Count <= maxGaps
            ? this.Coverage
            : this.Coverage
                .OrderBy(g => g.Reason switch {
                    CoverageReason.SourceUnread => 0,
                    CoverageReason.FailedGeometry => 1,
                    CoverageReason.PartialGeometry => 2,
                    CoverageReason.Deferred => 3,
                    _ => 4
                })
                .Take(maxGaps)
                .ToArray();

        var resolved = this.Resolved.Reach is { Count: > 8 }
            ? this.Resolved with { Reach = this.Resolved.Reach.Take(8).ToArray() }
            : this.Resolved;

        return this with {
            Resolved = resolved,
            Acquisition = [],
            Coverage = gaps,
            Summary = summary,
        };
    }

    public bool SameSources(SpatialEvidence other) => this.Sources.Count == other.Sources.Count
        && this.Sources.All(s => other.Sources.Any(o => o.Placement == s.Placement && o.DocumentKey == s.DocumentKey
            && o.Revision == s.Revision && o.Availability == s.Availability && o.ToHost.SequenceEqual(s.ToHost)));

    /// <summary>Refuse absent or corrupt basis before it can authorize a retained native measurement.</summary>
    public void RequireBasis(string documentKey, long revision) {
        if (this.DocumentKey != documentKey || this.Revision != revision || this.ObservedAt == default
            || this.Frame != HostInternalFt || !this.Resolved.AcquisitionRequested || this.Sources.Count == 0
            || this.Sources.Select(s => s.Placement).Distinct().Count() != this.Sources.Count
            || !this.Sources.Any(s => s.Placement.LinkUniqueId is null && s.DocumentKey == documentKey
                && s.Revision.Epoch == revision && s.Availability == SceneSourceState.Loaded)
            || this.Sources.Any(s => s.Placement.HostDocumentKey != documentKey
                || s.ToHost.Count != 16 || s.ToHost.Any(v => double.IsNaN(v) || double.IsInfinity(v))
                || s.Availability == SceneSourceState.Loaded && (s.DocumentKey is null || s.Revision.Kind != RevisionKind.Observed || s.Revision.Epoch is null))
            || this.Acquisition.Any(a => string.IsNullOrEmpty(a.SubjectUniqueId) || !this.Sources.Any(s => s.Placement == a.Placement))
            || this.Coverage.Any(g => g.Count < 1 || !this.Sources.Any(s => s.Placement == g.Placement)))
            throw new InvalidOperationException("Space evidence has no matching observed document basis.");
    }
}

public sealed record SpatialCoverageSummary(
    bool Complete,
    int SourceUnread,
    int PartialGeometry,
    int FailedGeometry,
    int Deferred,
    int Approximate,
    int TotalGaps,
    int OmittedGaps
);

public sealed record SpatialEvidenceSummary(
    bool Complete,
    SceneSourceCounts Sources,
    SceneAcquisitionCounts Acquisition,
    SpatialCoverageSummary Coverage,
    bool AcquisitionTruncated,
    string? FullEvidenceRef = null
) {
    public static SpatialEvidenceSummary From(
        SpatialEvidence evidence,
        int? keptGaps = null,
        bool acquisitionTruncated = false,
        string? fullEvidenceRef = null
    ) {
        var sources = new SceneSourceCounts(
            evidence.Sources.Count(s => s.Availability == SceneSourceState.Loaded),
            evidence.Sources.Count(s => s.Availability == SceneSourceState.Unloaded),
            evidence.Sources.Count(s => s.Availability == SceneSourceState.Unavailable));
        var acquisition = new SceneAcquisitionCounts(
            evidence.Acquisition.Count(a => a.Outcome == AcquisitionOutcome.Acquired),
            evidence.Acquisition.Count(a => a.Outcome == AcquisitionOutcome.Empty),
            evidence.Acquisition.Count(a => a.Outcome == AcquisitionOutcome.Partial),
            evidence.Acquisition.Count(a => a.Outcome == AcquisitionOutcome.Failed),
            evidence.Acquisition.Count(a => a.Outcome == AcquisitionOutcome.Deferred),
            evidence.Acquisition.Count(a => a.Outcome == AcquisitionOutcome.Approximate),
            evidence.Acquisition.Count(a => a.Outcome == AcquisitionOutcome.OutsideScope));
        var totalGaps = evidence.Coverage.Count;
        var omittedGaps = keptGaps is { } k && totalGaps > k ? totalGaps - k : 0;
        var complete = evidence.Resolved.AcquisitionRequested
            && sources.Loaded > 0
            && sources.Unloaded == 0
            && sources.Unavailable == 0
            && totalGaps == 0
            && acquisition.Partial == 0
            && acquisition.Failed == 0
            && acquisition.Deferred == 0
            && acquisition.Approximate == 0;
        var coverage = new SpatialCoverageSummary(
            Complete: complete,
            SourceUnread: evidence.Coverage.Where(g => g.Reason == CoverageReason.SourceUnread).Sum(g => g.Count),
            PartialGeometry: evidence.Coverage.Where(g => g.Reason == CoverageReason.PartialGeometry).Sum(g => g.Count),
            FailedGeometry: evidence.Coverage.Where(g => g.Reason == CoverageReason.FailedGeometry).Sum(g => g.Count),
            Deferred: evidence.Coverage.Where(g => g.Reason == CoverageReason.Deferred).Sum(g => g.Count),
            Approximate: evidence.Coverage.Where(g => g.Reason == CoverageReason.Approximate).Sum(g => g.Count),
            TotalGaps: totalGaps,
            OmittedGaps: omittedGaps);
        return new SpatialEvidenceSummary(complete, sources, acquisition, coverage, acquisitionTruncated, fullEvidenceRef);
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
