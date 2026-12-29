using System.ComponentModel;
using System.ComponentModel.DataAnnotations;
using System.Runtime.Serialization;
using Newtonsoft.Json;
using Newtonsoft.Json.Converters;

namespace Pe.Shared.RevitData.Space;

[Description("Which copy of a model an element sits in: the host itself, or one placed link instance of it. Numeric Revit ids are payload, never exclusion identity.")]
public sealed record Placement(
    [property: Description("The document key of the host model that was asked.")] string HostDocumentKey,
    [property: Description("UniqueId of the link instance, or null for an element of the host itself.")] string? LinkUniqueId);
[Description("One element, named the way every Space answer names it. Copy it from an answer's handle or obstruction.")]
public sealed record SubjectExclusion(
    [property: Description("The document key of the model the element belongs to: the host's, or the linked model's.")] string DocumentKey,
    Placement Placement,
    [property: Description("The element's UniqueId.")] string SubjectUniqueId);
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
[Description("OpenWorksets is the sorted list of open user workset ids, empty for an unshared document.")]
public sealed record SourceObservation(Placement Placement, string? DocumentKey, SourceRevision Revision,
    IReadOnlyList<double> ToHost, SceneSourceState Availability, string OpenWorksets);
public sealed record Acquisition(Placement Placement, string SubjectUniqueId, AcquisitionOutcome Outcome, AcquisitionReason Reason);
[Description(
    "What a reading left unread, counted. A subject gap names one element (Count 1). Subject null means\n" +
    "                the whole placement: an unread source, or with Deferred every element a capture deferred\n" +
    "                in it, counted exactly once, with Box bounding them all, or null when any one's extent was never read.\n" +
    "                A slice stop defers tens of thousands of elements, so they are never one gap each (Chadds SA 7 detailed: 35,377 gaps\n" +
    "                were 11 MB of one 39 MB snapshot, past the runner's 32 MiB frame).")]
public sealed record CoverageGap(Placement Placement, string? SubjectUniqueId, CoverageReason Reason,
    [property: Range(1, int.MaxValue)] [property: JsonConverter(typeof(StrictInt32Converter))] int Count, Aabb? Box = null);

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

[Description("Ordered capture/query geometry detail: Outline < Mesh < MeshWithCurves.\n            \"No context\" is zero SearchedBoxes, never a 4th level.")]
[JsonConverter(typeof(StringEnumConverter))]
public enum SpaceDetail {
    [EnumMember(Value = "outline")] Outline = 0,
    [EnumMember(Value = "mesh")] Mesh = 1,
    [EnumMember(Value = "mesh-with-curves")] MeshWithCurves = 2
}

public sealed record EvidenceBasis(string HostDocumentKey, DocumentOpenFence Fence, long Revision, IReadOnlyList<SourceObservation> Sources);
public sealed record SpaceCaptureRules(IReadOnlyList<SourceKind> Sources, IReadOnlyList<string> Categories,
    IReadOnlyList<PrimKind> Kinds, IReadOnlyList<string> Layers, IReadOnlyList<SubjectExclusion> Exclusions, bool AcquisitionRequested = true);
public sealed record SearchedBox(Aabb Box, SpaceDetail Detail, SpaceCaptureRules Rules, IReadOnlyList<Omission> Omissions);

public sealed record SpaceSearch(IReadOnlyList<Aabb> Boxes, SpaceDetail Detail, SpaceCaptureRules Rules, IReadOnlyList<Omission> Omissions);

[JsonConverter(typeof(StringEnumConverter))]
public enum FocusReadingStatus {
    [EnumMember(Value = "present")] Present,
    [EnumMember(Value = "confirmed-absent")] ConfirmedAbsent
}

public sealed record FocusReading(
    SubjectExclusion Subject,
    FocusReadingStatus Status,
    Aabb? Bounds = null
) {
    [Newtonsoft.Json.JsonIgnore] public string? RemovedByProposal { get; init; }
}

[JsonConverter(typeof(StringEnumConverter))]
public enum FocusOutcomeKind {
    [EnumMember(Value = "drawn")] Drawn,
    [EnumMember(Value = "cropped")] Cropped,
    [EnumMember(Value = "confirmed-absent")] ConfirmedAbsent,
    [EnumMember(Value = "failed")] Failed,
    [EnumMember(Value = "removed-by-proposal")] RemovedByProposal
}

public sealed record FocusOutcome(SubjectExclusion Subject, FocusOutcomeKind Kind, string? Reason = null, string? Proposal = null);

public enum RepresentationKind {
    [EnumMember(Value = "native-mesh")] NativeMesh,
    [EnumMember(Value = "native-curves")] NativeCurves,
    [EnumMember(Value = "ifc-mesh")] IfcMesh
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

public sealed record ObservationKey(string SourceDocumentKey, string UniqueId, string VersionGuid, RepresentationKind Representation);

[Description(
    "Something inside a searched reach that was not read. Box null means its extent is unknown,\n" +
    "            so it withholds the whole region. Subject null means the whole placement: an unread source, or with\n" +
    "            Deferred every deferral in it, its Box their union, or null when any one's extent was never read.")]
public sealed record Omission(Placement Placement, string? SubjectUniqueId, CoverageReason Reason, Aabb? Box = null);

[Description("Why a searched region cannot answer a question. Every one leaves the question UNKNOWN.")]
public enum RegionGap {
    [EnumMember(Value = "other-document")] OtherDocument,
    [EnumMember(Value = "other-opening")] OtherOpening,
    [EnumMember(Value = "outside-reach")] OutsideReach,
    [EnumMember(Value = "broader-rules")] BroaderRules,
    [EnumMember(Value = "omitted")] Omitted,
    [EnumMember(Value = "incomplete-interval")] IncompleteInterval
}

[Description(
    "One completed search: in this host opening at this revision, everything the rules admit inside\n" +
    "            Reach was read, except the listed omissions. It proves nothing outside Reach or beyond Rules.")]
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

[Description("How a set of SDK document changes affects a previously searched region.")]
public enum RegionRebaseKind {
    [EnumMember(Value = "outside-reach")] OutsideReach,
    [EnumMember(Value = "departure")] Departure,
    [EnumMember(Value = "entrant")] Entrant,
    [EnumMember(Value = "gap")] Gap
}

[Description("One element that entered or departed a searched region during rebase.")]
public sealed record RegionRebaseSubject(
    Placement Placement,
    string DocumentKey,
    string UniqueId,
    long ElementId,
    string? Category = null,
    Aabb? Box = null
);

[Description("One source opening's SDK edit interval examined during a region rebase.")]
public sealed record SourceRebaseSpan(
    Placement Placement,
    DocumentChangeSpan Span
);

[Description("Explanation of how SDK edits between a prior searched region and the current opening affected coverage and prior verdicts.")]
public sealed record RegionRebase(
    RegionRebaseKind Kind,
    IReadOnlyList<SourceRebaseSpan> Spans,
    IReadOnlyList<RegionRebaseSubject> Entrants,
    IReadOnlyList<RegionRebaseSubject> Departures,
    RegionGap? Gap = null,
    string? Reason = null
);

[Description("Observed basis and acquisition, never a claim that a retained answer is current.")]
public sealed record SpatialEvidence(string DocumentKey, long? Revision, DateTime ObservedAt, string Frame,
    Resolved Resolved, IReadOnlyList<SourceObservation> Sources, IReadOnlyList<Acquisition> Acquisition,
    IReadOnlyList<CoverageGap> Coverage) : IObserved {
    public const string HostInternalFt = "host-internal-ft";
    public const int DefaultMaxSummaryGaps = 16;
    private const int MaxSummaryReach = 8;
    public GeometryCost? GeometryCost { get; init; }
    [Description(
        "Null unless the acquisition searched one complete box under the recorded rules. A bounded projection\n" +
        "                (Summarize) carries only its reach, as SearchedReach.")]
    public SearchedRegion? SearchedRegion { get; init; }
    [Description("Set only by Summarize: the exact totals of everything the bounded projection dropped.")]
    public SpatialEvidenceSummary? Summary { get; init; }
    [Description("True when this answer reused an existing covering session acquisition instead of re-reading Revit geometry.")]
    public bool Reused { get; init; }
    [Description("Result of rebasing a prior searched region across SDK document changes, when a prior covering region existed.")]
    public RegionRebase? Rebase { get; init; }
    [Description("Immutable persisted observation id when this evidence came from a retained offline snapshot.")]
    public string? ObservationId { get; init; }
    [Description(
        "Private Revit-to-host handoff of this acquisition's replayable snapshot. The host ingests it, deletes the\n" +
        "                staging folder, strips this receipt and stamps ObservationId; no caller ever sees it.")]
    public SpaceStagingReceipt? Staging { get; init; }

    public bool HasCompleteCoverage() => SpatialEvidenceSummary.From(this).Complete && this.Summary?.Complete != false;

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

    public void RequireBasis(string documentKey, long revision, DocumentOpenFence opening) {
        if (this.DocumentKey != documentKey || this.Revision != revision || this.ObservedAt == default
            || this.Frame != HostInternalFt || !this.Resolved.AcquisitionRequested || this.Summary is not null
            || !SourceObservations.HasBasis(this.Sources, documentKey, revision, opening)
            || this.Acquisition.Any(a => string.IsNullOrEmpty(a.SubjectUniqueId) || !this.Sources.Any(s => s.Placement == a.Placement))
            || this.Coverage.Any(g => g.Count < 1 || !this.Sources.Any(s => s.Placement == g.Placement)))
            throw new InvalidOperationException("Space evidence has no matching observed document basis.");
    }
}

[Description(
    "Fixed-size account of one SpatialEvidence: exact source, acquisition and coverage totals, and\n" +
    "                what a bounded projection left out. Complete is the only reading that can certify clearance.\n" +
    "                SearchedReach is the one complete box the acquisition searched, null when it searched none.")]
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
            && acquisition is { Partial: 0, Failed: 0, Deferred: 0, Approximate: 0 };
        return new SpatialEvidenceSummary(complete, sources, acquisition,
            new SpatialCoverageSummary(evidence.Coverage.Count, Gap(CoverageReason.SourceUnread), Gap(CoverageReason.PartialGeometry),
                Gap(CoverageReason.FailedGeometry), Gap(CoverageReason.Deferred), Gap(CoverageReason.Approximate), Gap(CoverageReason.Nested)),
            evidence.SearchedRegion?.Reach);
    }
}

[Description("Every coverage gap counted: TotalGaps rows, and the subjects behind them by reason.")]
public sealed record SpatialCoverageSummary(int TotalGaps, int SourceUnread, int PartialGeometry, int FailedGeometry,
    int Deferred, int Approximate, int Nested);

[Description("Full scene evidence lives in PSC1. Both RPC evidence projections carry only these fixed counts and its reference.")]
public sealed record SceneEvidence(string DocumentKey, long? Revision, DateTime ObservedAt, string Frame,
    SceneEvidenceSummary Summary, SceneArtifactReference Artifact) : IObserved {
    [Description("Authority observation id the host stamped after ingesting Staging; null when the scene searched no complete region.")]
    public string? ObservationId { get; init; }
    [Description(
        "Private Revit-to-host handoff of the PSC1 bytes (always) and the replayable snapshot (when a complete region was\n" +
        "                searched). The host ingests it, deletes the staging folder and strips this receipt before any caller sees it.")]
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
[Description("Acquisition evidence, not a memory cap. Native geometry remains allocated until document close.")]
public sealed record GeometryCost(int PlannedCount, double PlannedCost, IReadOnlyList<GeometrySourceCost> PerSource,
    int NewlyTessellatedCount, int CumulativeTessellatedCount);
