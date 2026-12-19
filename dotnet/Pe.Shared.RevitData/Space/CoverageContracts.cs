using System.ComponentModel.DataAnnotations;
using System.Runtime.Serialization;
using Newtonsoft.Json;
using Newtonsoft.Json.Converters;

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
    [EnumMember(Value = "approximate")] Approximate,
    [EnumMember(Value = "nested")] Nested
}
public enum RevisionUnavailableReason {
    [EnumMember(Value = "not-recorded")] NotRecorded,
    [EnumMember(Value = "source-unread")] SourceUnread,
    [EnumMember(Value = "nested")] Nested
}
public sealed record SourceRevision(RevisionKind Kind, long? ChangeRevision, string? Version, RevisionUnavailableReason? Reason,
    DocumentOpenFence? Opening = null, DocumentBasisRef? Basis = null);
/// <summary>OpenWorksets is the sorted list of open user workset ids, empty for an unshared document.</summary>
public sealed record SourceObservation(Placement Placement, string? DocumentKey, SourceRevision Revision,
    IReadOnlyList<double> ToHost, SceneSourceState Availability, string OpenWorksets);
public sealed record Acquisition(Placement Placement, string SubjectUniqueId, AcquisitionOutcome Outcome, AcquisitionReason Reason);
/// <summary>What a reading left unread, counted. A subject gap names one element (<see cref="Count" /> 1). Subject null means
///     the whole placement: an unread source, or with <see cref="CoverageReason.Deferred" /> every element a capture deferred
///     in it, counted exactly once, with <see cref="Box" /> bounding them all, or null when any one's extent was never read.
///     A slice stop defers tens of thousands of elements, so they are never one gap each (Chadds SA 7 detailed: 35,377 gaps
///     were 11 MB of one 39 MB snapshot, past the runner's 32 MiB frame).</summary>
public sealed record CoverageGap(Placement Placement, string? SubjectUniqueId, CoverageReason Reason,
    [property: Range(1, int.MaxValue)] [property: JsonConverter(typeof(StrictInt32Converter))] int Count, Aabb? Box = null);

/// <summary>Reads only a JSON integer token in Int32 range, as TypeScript's <c>z.int().max(2147483647)</c> does. Newtonsoft
///     would otherwise coerce <c>"1"</c> to 1 and throw a reader exception for <c>1.5</c> or <c>2147483648</c>, so C# and TS
///     disagreed on the same count. A refused token is a <see cref="JsonSerializationException" /> at its path.</summary>
internal sealed class StrictInt32Converter : JsonConverter<int> {
    public override bool CanWrite => false;

    public override void WriteJson(JsonWriter writer, int value, JsonSerializer serializer) =>
        throw new NotSupportedException();

    public override int ReadJson(JsonReader reader, Type objectType, int existingValue, bool hasExistingValue,
        JsonSerializer serializer) {
        if (reader is { TokenType: JsonToken.Integer, Value: long value } && value is >= int.MinValue and <= int.MaxValue)
            return (int)value;
        var line = reader as IJsonLineInfo;
        throw new JsonSerializationException(
            $"Expected a whole number in Int32 range at '{reader.Path}', got {reader.TokenType} '{reader.Value}'.",
            reader.Path, line?.LineNumber ?? 0, line?.LinePosition ?? 0, null);
    }
}

/// <summary>Ordered capture/query geometry detail: <c>Outline &lt; Mesh &lt; MeshWithCurves</c>.
/// "No context" is zero <see cref="SearchedBox" />es, never a 4th level.</summary>
[JsonConverter(typeof(StringEnumConverter))]
public enum SpaceDetail {
    [EnumMember(Value = "outline")] Outline = 0,
    [EnumMember(Value = "mesh")] Mesh = 1,
    [EnumMember(Value = "mesh-with-curves")] MeshWithCurves = 2
}

/// <summary>One attested model state: host document, opening fence, revision, and full source placement inventory.</summary>
public sealed record EvidenceBasis(string HostDocumentKey, DocumentOpenFence Fence, long Revision, IReadOnlyList<SourceObservation> Sources);
/// <summary>Capture or query rule gate for one <see cref="SearchedBox" />.</summary>
public sealed record SpaceCaptureRules(IReadOnlyList<SourceKind> Sources, IReadOnlyList<string> Categories,
    IReadOnlyList<PrimKind> Kinds, IReadOnlyList<string> Layers, IReadOnlyList<SubjectExclusion> Exclusions, bool AcquisitionRequested = true);
/// <summary>Exactly one searched axis-aligned box with its detail, rules, and scoped omissions (never a hull). The coverage
/// engine's unit; a persisted snapshot records <see cref="SpaceSearch" />es, which <c>Pe.Space</c> resolves into these.</summary>
public sealed record SearchedBox(Aabb Box, SpaceDetail Detail, SpaceCaptureRules Rules, IReadOnlyList<Omission> Omissions);

/// <summary>One search a capture ran: the exact axis-aligned boxes it searched (never a hull) at one detail under one rule
/// set, and every omission it found, each recorded once. Each box answers for exactly the omissions that bear on it
/// (<c>Pe.Space.SpaceCoverage.ScopeTo</c>), so a box can never claim fewer than bear on it, and overlapping member boxes
/// no longer repeat one omission per box (Chadds SA 7: 501 boxes wrote 41 MB, past the runner's 32 MiB frame).</summary>
public sealed record SpaceSearch(IReadOnlyList<Aabb> Boxes, SpaceDetail Detail, SpaceCaptureRules Rules, IReadOnlyList<Omission> Omissions);

/// <summary>Whether a requested focus subject was observed in the document at this basis, or confirmed absent.</summary>
[JsonConverter(typeof(StringEnumConverter))]
public enum FocusReadingStatus {
    [EnumMember(Value = "present")] Present,
    [EnumMember(Value = "confirmed-absent")] ConfirmedAbsent
}

/// <summary>Per-subject focus reading recorded on an observation snapshot.</summary>
public sealed record FocusReading(
    SubjectExclusion Subject,
    FocusReadingStatus Status,
    Aabb? Bounds = null
) {
    /// <summary>Engine-only: the proposed edit that removed this subject from a design alternative. Observed evidence never
    /// carries it, so it is not on the wire.</summary>
    [Newtonsoft.Json.JsonIgnore] public string? RemovedByProposal { get; init; }
}

/// <summary>Post-emission outcome of one requested focus subject after clipping and triangle budgeting.</summary>
[JsonConverter(typeof(StringEnumConverter))]
public enum FocusOutcomeKind {
    [EnumMember(Value = "drawn")] Drawn,
    [EnumMember(Value = "cropped")] Cropped,
    [EnumMember(Value = "confirmed-absent")] ConfirmedAbsent,
    [EnumMember(Value = "failed")] Failed,
    /// <summary>The subject exists in observed reality but a proposed edit removed it from the alternative being drawn.</summary>
    [EnumMember(Value = "removed-by-proposal")] RemovedByProposal
}

/// <summary>Post-emission outcome for one requested focus subject, consumed by the SceneCompleteness finalizer.</summary>
public sealed record FocusOutcome(SubjectExclusion Subject, FocusOutcomeKind Kind, string? Reason = null, string? Proposal = null);

public enum RepresentationKind {
    [EnumMember(Value = "native-mesh")] NativeMesh,
    [EnumMember(Value = "native-curves")] NativeCurves,
    /// <summary>Source-local mesh reconciled from a private external IFC file behind Pe.Space.Runner.
    /// Approximate picture representation only; never authorizes strict clearance or writes.</summary>
    [EnumMember(Value = "ifc-direct-mesh")] IfcDirectMesh
}

public static class SourceObservations {
    public static bool SameSources(IReadOnlyList<SourceObservation> left, IReadOnlyList<SourceObservation> right) =>
        left.Count == right.Count && left.Select(s => s.Placement).Distinct().Count() == left.Count
        && left.All(s => right.Any(o => o.Placement == s.Placement && o.DocumentKey == s.DocumentKey
            && o.Revision == s.Revision && o.Availability == s.Availability && o.OpenWorksets == s.OpenWorksets
            && o.ToHost.SequenceEqual(s.ToHost)));

    public static bool HasBasis(IReadOnlyList<SourceObservation> sources, string key, long revision, DocumentOpenFence opening) =>
        sources is { Count: > 0 } && sources.Select(s => s.Placement).Distinct().Count() == sources.Count
        && sources.Any(s => s.Placement.LinkUniqueId is null && s.DocumentKey == key
            && s.Revision.ChangeRevision == revision && s.Revision.Opening == opening && s.Availability == SceneSourceState.Loaded)
        && sources.All(s => s.Placement.HostDocumentKey == key && s.OpenWorksets is not null
            && s.ToHost is { Count: 16 } && s.ToHost.All(v => !double.IsNaN(v) && !double.IsInfinity(v))
            && (s.Availability != SceneSourceState.Loaded || s.Revision.Kind == RevisionKind.Observed
                && s.Revision.Basis is { Fence: { } fence } basis && !string.IsNullOrWhiteSpace(basis.Key)
                && !string.IsNullOrWhiteSpace(basis.Source) && !string.IsNullOrWhiteSpace(fence.IncarnationId)
                && !string.IsNullOrWhiteSpace(fence.OpenId) && basis.Key == s.DocumentKey
                && fence == s.Revision.Opening && basis.Revision == s.Revision.ChangeRevision));
}

/// <summary>Source-local identity of one native reading. The same linked element read through two link
/// instances has one key: placement is never part of it, so a reading is reusable across placements.</summary>
public sealed record ObservationKey(string SourceDocumentKey, string UniqueId, string VersionGuid, RepresentationKind Representation);

/// <summary>Something inside a searched reach that was not read. Box null means its extent is unknown,
/// so it withholds the whole region. Subject null means the whole placement: an unread source, or with
/// <see cref="CoverageReason.Deferred" /> every deferral in it, its Box their union, or null when any one's extent was never read.</summary>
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
    IReadOnlyList<Omission> Omissions,
    IReadOnlyList<SourceObservation> Sources
) {
    public EvidenceBasis ToBasis() => new(this.HostDocumentKey, this.Fence, this.Revision, this.Sources);

    public SpaceCaptureRules ToCaptureRules() => new(
        this.Rules.Sources, this.Rules.Categories, this.Rules.Kinds,
        this.Rules.Layers, this.Rules.Exclusions, this.Rules.AcquisitionRequested);
}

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
    RegionGap? Gap = null,
    string? Reason = null
);

/// <summary>Observed basis and acquisition, never a claim that a retained answer is current.</summary>
public sealed record SpatialEvidence(string DocumentKey, long? Revision, DateTime ObservedAt, string Frame,
    Resolved Resolved, IReadOnlyList<SourceObservation> Sources, IReadOnlyList<Acquisition> Acquisition,
    IReadOnlyList<CoverageGap> Coverage) : IObserved {
    public const string HostInternalFt = "host-internal-ft";
    public const int DefaultMaxSummaryGaps = 16;
    private const int MaxSummaryReach = 8;
    public GeometryCost? GeometryCost { get; init; }
    /// <summary>Null unless the acquisition searched one complete box under the recorded rules. A bounded projection
    ///     (<see cref="Summarize" />) carries only its reach, as <see cref="SpatialEvidenceSummary.SearchedReach" />.</summary>
    public SearchedRegion? SearchedRegion { get; init; }
    /// <summary>Set only by <see cref="Summarize" />: the exact totals of everything the bounded projection dropped.</summary>
    public SpatialEvidenceSummary? Summary { get; init; }
    /// <summary>True when this answer reused an existing covering session acquisition instead of re-reading Revit geometry.</summary>
    public bool Reused { get; init; }
    /// <summary>Result of rebasing a prior searched region across SDK document changes, when a prior covering region existed.</summary>
    public RegionRebase? Rebase { get; init; }
    /// <summary>Immutable persisted observation id when this evidence came from a retained offline snapshot.</summary>
    public string? ObservationId { get; init; }
    /// <summary>Private Revit-to-host handoff of this acquisition's replayable snapshot. The host ingests it, deletes the
    ///     staging folder, strips this receipt and stamps <see cref="ObservationId" />; no caller ever sees it.</summary>
    public SpaceStagingReceipt? Staging { get; init; }

    /// <summary>
    ///     True only when acquisition was requested, every source is loaded, no coverage gap or searched-region omission exists,
    ///     and nothing was read partially, failed, deferred or approximated. Reads the rows still inline and the sealed
    ///     <see cref="Summary" />, so neither a bounded projection nor a later <c>with</c> edit can claim completeness it lacks.
    /// </summary>
    public bool HasCompleteCoverage() => SpatialEvidenceSummary.From(this).Complete && this.Summary?.Complete != false;

    /// <summary>
    ///     The bounded projection a caller reads: sources, the resolved gate and cost stay; per-element
    ///     <see cref="Acquisition" /> rows become counts, <see cref="Coverage" /> keeps its <paramref name="maxGaps" /> worst
    ///     gaps, the searched region keeps its reach and a rebase its first subjects. Every total is exact in
    ///     <see cref="Summary" />; <paramref name="fullEvidenceRef" /> names where the dropped rows were kept.
    ///     A bounded projection carries no basis: <see cref="RequireBasis" /> refuses it.
    /// </summary>
    public SpatialEvidence Summarize(int maxGaps = DefaultMaxSummaryGaps, string? fullEvidenceRef = null) {
        if (maxGaps < 0) throw new ArgumentOutOfRangeException(nameof(maxGaps));
        if (this.Summary is { } done)
            return fullEvidenceRef is null ? this : this with { Summary = done with { FullEvidenceRef = fullEvidenceRef } };
        static int Severity(CoverageReason reason) => reason switch {
            CoverageReason.SourceUnread => 0, CoverageReason.Nested => 1, CoverageReason.FailedGeometry => 2,
            CoverageReason.PartialGeometry => 3, CoverageReason.Deferred => 4, _ => 5
        };
        var reach = this.Resolved.Reach;
        var subjects = (this.Rebase?.Entrants.Count ?? 0) + (this.Rebase?.Departures.Count ?? 0);
        var rebase = this.Rebase is { } r && subjects > maxGaps
            ? r with { Entrants = r.Entrants.Take(maxGaps).ToArray(), Departures = r.Departures.Take(Math.Max(0, maxGaps - r.Entrants.Count)).ToArray() }
            : this.Rebase;
        return this with {
            Resolved = reach is { Count: > MaxSummaryReach } ? this.Resolved with { Reach = reach.Take(MaxSummaryReach).ToArray() } : this.Resolved,
            Acquisition = [],
            Coverage = this.Coverage.Count <= maxGaps ? this.Coverage : this.Coverage.OrderBy(g => Severity(g.Reason)).Take(maxGaps).ToArray(),
            SearchedRegion = null,
            Rebase = rebase,
            Summary = SpatialEvidenceSummary.From(this) with {
                OmittedGaps = Math.Max(0, this.Coverage.Count - maxGaps),
                OmittedReach = Math.Max(0, (reach?.Count ?? 0) - MaxSummaryReach),
                OmittedRebaseSubjects = Math.Max(0, subjects - maxGaps),
                FullEvidenceRef = fullEvidenceRef
            }
        };
    }

    /// <summary>Refuse absent, corrupt, or non-native (direct-IFC) basis before it can authorize a retained native measurement or write.</summary>
    public void RequireBasis(string documentKey, long revision, DocumentOpenFence opening) {
        if (this.DocumentKey != documentKey || this.Revision != revision || this.ObservedAt == default
            || this.Frame != HostInternalFt || !this.Resolved.AcquisitionRequested || this.Summary is not null
            || !SourceObservations.HasBasis(this.Sources, documentKey, revision, opening)
            || !SceneCompleteness.HasCompleteNativeProvenance(this)
            || this.Acquisition.Any(a => string.IsNullOrEmpty(a.SubjectUniqueId) || !this.Sources.Any(s => s.Placement == a.Placement))
            || this.Coverage.Any(g => g.Count < 1 || !this.Sources.Any(s => s.Placement == g.Placement)))
            throw new InvalidOperationException("Space evidence has no matching observed native document basis.");
    }
}

/// <summary>Fixed-size account of one <see cref="SpatialEvidence" />: exact source, acquisition and coverage totals, and
///     what a bounded projection left out. <see cref="Complete" /> is the only reading that can certify clearance.
///     SearchedReach is the one complete box the acquisition searched, null when it searched none.</summary>
public sealed record SpatialEvidenceSummary(
    bool Complete,
    SceneSourceCounts Sources,
    SceneAcquisitionCounts Acquisition,
    SpatialCoverageSummary Coverage,
    Aabb? SearchedReach = null,
    int OmittedGaps = 0,
    int OmittedReach = 0,
    int OmittedRebaseSubjects = 0,
    string? FullEvidenceRef = null
) {
    public static SpatialEvidenceSummary From(SpatialEvidence evidence) {
        int Outcome(AcquisitionOutcome outcome) => evidence.Acquisition.Count(a => a.Outcome == outcome);
        int Gap(CoverageReason reason) => evidence.Coverage.Where(g => g.Reason == reason).Sum(g => g.Count);
        var sources = new SceneSourceCounts(
            evidence.Sources.Count(s => s.Availability == SceneSourceState.Loaded),
            evidence.Sources.Count(s => s.Availability == SceneSourceState.Unloaded),
            evidence.Sources.Count(s => s.Availability == SceneSourceState.Unavailable));
        var acquisition = new SceneAcquisitionCounts(Outcome(AcquisitionOutcome.Acquired), Outcome(AcquisitionOutcome.Empty),
            Outcome(AcquisitionOutcome.Partial), Outcome(AcquisitionOutcome.Failed), Outcome(AcquisitionOutcome.Deferred),
            Outcome(AcquisitionOutcome.Approximate), Outcome(AcquisitionOutcome.OutsideScope));
        var complete = evidence.Resolved.AcquisitionRequested && sources is { Loaded: > 0, Unloaded: 0, Unavailable: 0 }
            && evidence.Coverage.Count == 0
            && (evidence.SearchedRegion is null || evidence.SearchedRegion.Omissions.Count == 0)
            && acquisition is { Partial: 0, Failed: 0, Deferred: 0, Approximate: 0 }
            && SceneCompleteness.HasCompleteNativeProvenance(evidence);
        return new SpatialEvidenceSummary(complete, sources, acquisition,
            new SpatialCoverageSummary(evidence.Coverage.Count, Gap(CoverageReason.SourceUnread), Gap(CoverageReason.PartialGeometry),
                Gap(CoverageReason.FailedGeometry), Gap(CoverageReason.Deferred), Gap(CoverageReason.Approximate), Gap(CoverageReason.Nested)),
            evidence.SearchedRegion?.Reach);
    }
}

/// <summary>Every coverage gap counted: <see cref="TotalGaps" /> rows, and the subjects behind them by reason.</summary>
public sealed record SpatialCoverageSummary(int TotalGaps, int SourceUnread, int PartialGeometry, int FailedGeometry,
    int Deferred, int Approximate, int Nested);

/// <summary>Full scene evidence lives in PSC1. Both RPC evidence projections carry only these fixed counts and its reference.</summary>
public sealed record SceneEvidence(string DocumentKey, long? Revision, DateTime ObservedAt, string Frame,
    SceneEvidenceSummary Summary, SceneArtifactReference Artifact) : IObserved {
    /// <summary>Authority observation id the host stamped after ingesting <see cref="Staging" />; null when the scene searched no complete region.</summary>
    public string? ObservationId { get; init; }
    /// <summary>Private Revit-to-host handoff of the PSC1 bytes (always) and the replayable snapshot (when a complete region was
    ///     searched). The host ingests it, deletes the staging folder and strips this receipt before any caller sees it.</summary>
    public SpaceStagingReceipt? Staging { get; init; }
    public static SceneEvidence From(SpatialEvidence evidence, SceneArtifactReference artifact) {
        var s = SpatialEvidenceSummary.From(evidence);
        return new(
            evidence.DocumentKey, evidence.Revision, evidence.ObservedAt, evidence.Frame,
            new SceneEvidenceSummary(evidence.Resolved.AcquisitionRequested, evidence.Resolved.Detail,
                s.Sources, s.Acquisition,
                new SceneCoverageCounts(s.Coverage.SourceUnread, s.Coverage.PartialGeometry, s.Coverage.FailedGeometry,
                    s.Coverage.Deferred, s.Coverage.Approximate, s.Coverage.Nested)),
            artifact);
    }
}
public sealed record SceneArtifactReference(string Id, string Url, long Bytes);
public sealed record SceneEvidenceSummary(bool AcquisitionRequested, SpaceDetail Detail,
    SceneSourceCounts Sources, SceneAcquisitionCounts Acquisition, SceneCoverageCounts Coverage);
public sealed record SceneSourceCounts(int Loaded, int Unloaded, int Unavailable);
public sealed record SceneAcquisitionCounts(int Acquired, int Empty, int Partial, int Failed, int Deferred, int Approximate, int OutsideScope);
public sealed record SceneCoverageCounts(int SourceUnread, int PartialGeometry, int FailedGeometry, int Deferred, int Approximate, int Nested = 0);

public sealed record GeometrySourceCost(string Source, long? LinkInstanceId, int Count, int LoadOnlyCount, double Cost);
/// <summary>Acquisition evidence, not a memory cap. Native geometry remains allocated until document close.</summary>
public sealed record GeometryCost(int PlannedCount, double PlannedCost, IReadOnlyList<GeometrySourceCost> PerSource,
    int NewlyTessellatedCount, int CumulativeTessellatedCount);
// ponytail: counts, not ids - a detailed SA 7 read touches ~56k elements, several MiB past the 2 MiB Readings frame cap.
