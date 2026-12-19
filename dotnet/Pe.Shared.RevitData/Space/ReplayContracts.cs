using System.ComponentModel;
using System.Runtime.Serialization;
using System.Text;
using Newtonsoft.Json;
using Newtonsoft.Json.Converters;
using Newtonsoft.Json.Serialization;

namespace Pe.Shared.RevitData.Space;

/// <summary>Shared protocol constants and canonical JSON serializer settings for offline spatial replay.</summary>
public static class SpaceReplayProtocol {
    public const int SchemaVersion = 1;
    public const int ChunkFormatVersion = 1;
    public const string DefaultRuleVersion = "space-replay/1";
    /// <summary>4-byte ASCII magic header for length-framed Pe.Space.Runner stdin messages.</summary>
    public const string FrameMagic = "PESR";
    /// <summary>4-byte ASCII magic header for binary source-local geometry chunks.</summary>
    public const string ChunkMagic = "PESG";
    /// <summary>Largest JSON request one Pe.Space.Runner frame carries (the host's encoder holds the same limit).</summary>
    public const int MaxJsonBytes = 32 * 1024 * 1024;

    public static JsonSerializerSettings CreateJsonSettings() => new() {
        NullValueHandling = NullValueHandling.Ignore,
        MissingMemberHandling = MissingMemberHandling.Error,
        DateTimeZoneHandling = DateTimeZoneHandling.Utc,
        ContractResolver = new CamelCasePropertyNamesContractResolver {
            NamingStrategy = new CamelCaseNamingStrategy {
                ProcessDictionaryKeys = false,
                OverrideSpecifiedNames = false
            }
        },
        Converters = [new StringEnumConverter()]
    };

    /// <summary>
    ///     Writes <paramref name="value" /> to <paramref name="output" /> as UTF-8 JSON (no BOM) with the canonical settings,
    ///     streaming: no whole-document string or byte array is ever held, so a large capture never asks the managed heap
    ///     for one contiguous block. Leaves <paramref name="output" /> open.
    /// </summary>
    public static void WriteJson(Stream output, object value) {
        using var text = new StreamWriter(output, new UTF8Encoding(encoderShouldEmitUTF8Identifier: false), 1 << 16, leaveOpen: true);
        using var json = new JsonTextWriter(text);
        JsonSerializer.Create(CreateJsonSettings()).Serialize(json, value);
    }
}

/// <summary>Vertex coordinate precision recorded inside a persisted source-local geometry chunk.</summary>
[JsonConverter(typeof(StringEnumConverter))]
public enum GeometryCoordinatePrecision {
    [EnumMember(Value = "float64")] Float64,
    [EnumMember(Value = "float32")] Float32
}

/// <summary>Supported offline spatial replay questions over a persisted observation snapshot.</summary>
[JsonConverter(typeof(StringEnumConverter))]
public enum SpaceReplayQuestionKind {
    [EnumMember(Value = "route")] Route,
    [EnumMember(Value = "clearance")] Clearance,
    [EnumMember(Value = "containment")] Containment,
    [EnumMember(Value = "corridor")] Corridor,
    [EnumMember(Value = "census")] Census,
    [EnumMember(Value = "slice")] Slice,
    [EnumMember(Value = "probe")] Probe,
    [EnumMember(Value = "sweep")] Sweep,
    [EnumMember(Value = "scene")] Scene,
    [EnumMember(Value = "reconcile-ifc-direct")] ReconcileIfcDirect
}

/// <summary>Top-level replay outcome. <see cref="Gap" /> leaves clearance/containment UNKNOWN and never certifies CLEAR.</summary>
[JsonConverter(typeof(StringEnumConverter))]
public enum SpaceReplayStatus {
    [EnumMember(Value = "answered")] Answered,
    [EnumMember(Value = "gap")] Gap
}

/// <summary>Named reason a persisted observation could not certify an offline replay question.</summary>
[JsonConverter(typeof(StringEnumConverter))]
public enum SpaceReplayGapKind {
    [EnumMember(Value = "other-document")] OtherDocument,
    [EnumMember(Value = "other-opening")] OtherOpening,
    [EnumMember(Value = "incompatible-revision")] IncompatibleRevision,
    [EnumMember(Value = "outside-reach")] OutsideReach,
    [EnumMember(Value = "broader-rules")] BroaderRules,
    [EnumMember(Value = "omitted")] Omitted,
    [EnumMember(Value = "unloaded-source")] UnloadedSource,
    [EnumMember(Value = "incomplete-basis")] IncompleteBasis,
    [EnumMember(Value = "missing-chunk")] MissingChunk,
    [EnumMember(Value = "corrupt-chunk")] CorruptChunk,
    [EnumMember(Value = "invalid-snapshot")] InvalidSnapshot,
    [EnumMember(Value = "unsupported-question")] UnsupportedQuestion,
    /// <summary>A proposed edit could not be resolved over the evidence: its subject is absent, present but not acquired,
    /// or ambiguous, or its delta is not a proper rigid motion. <see cref="SpaceReplayGap.Proposal" /> names the edit.</summary>
    [EnumMember(Value = "proposal-unresolved")] ProposalUnresolved
}

/// <summary>Point containment verdict against closed solids in a replayed region.</summary>
[JsonConverter(typeof(StringEnumConverter))]
public enum PointContainmentVerdict {
    [EnumMember(Value = "UNKNOWN")] Unknown,
    [EnumMember(Value = "INSIDE")] Inside,
    [EnumMember(Value = "OUTSIDE")] Outside
}

/// <summary>Content-addressed metadata for one source-local geometry chunk (never pre-placed in host coordinates).</summary>
public sealed record GeometryChunkRef(
    string Sha256,
    long ByteLength,
    ObservationKey Key,
    string Category,
    GeometryCoordinatePrecision Precision,
    int RowCount,
    int TriangleCount,
    bool HasCurves = false,
    int FormatVersion = SpaceReplayProtocol.ChunkFormatVersion
);

/// <summary>One element observed under a specific placement, referencing a content-addressed local geometry chunk when acquired,
/// or carrying its parametric run / oriented-box representation for unified scene projection.</summary>
public sealed record PlacedElementRef(
    long ElementId,
    string SubjectUniqueId,
    string? ChunkSha256,
    AcquisitionOutcome Outcome,
    AcquisitionReason Reason,
    Aabb? HostBox = null,
    string? Category = null,
    long? CategoryId = null,
    HeightRole? HeightRole = null,
    SceneRun? Run = null,
    SceneOrientedBox? OrientedBox = null
) {
    /// <summary>Engine-only tag: the edit that put this element in the replayed world. Never on the wire, so observed
    /// evidence cannot carry it.</summary>
    [JsonIgnore] public string? Proposal { get; init; }
}

/// <summary>All elements observed through one placement (host or linked document instance).</summary>
public sealed record PlacedSourceSnapshot(
    int SourceIndex,
    SourceKind Kind,
    Placement Placement,
    string? DocumentKey,
    IReadOnlyList<PlacedElementRef> Elements,
    long? LinkInstanceId = null,
    string? Name = null,
    string? SdkSource = null
);

/// <summary>Immutable persisted observation snapshot binding observation identity, one attested
/// <see cref="EvidenceBasis" /> (host document, opening fence, revision, and full source placement inventory),
/// exact <see cref="Searches" /> (empty for focus-only/no-context captures; never a hull), placed elements, and
/// content-addressed chunks.</summary>
public sealed record SpaceObservationSnapshot(
    int SchemaVersion,
    string ObservationId,
    DateTime ObservedAt,
    string RuleVersion,
    string Frame,
    EvidenceBasis Basis,
    IReadOnlyList<SpaceSearch> Searches,
    IReadOnlyList<CoverageGap> Coverage,
    IReadOnlyList<PlacedSourceSnapshot> Sources,
    IReadOnlyList<GeometryChunkRef> Chunks,
    SceneLevels? Levels = null,
    IReadOnlyList<FocusReading>? FocusReadings = null
);

/// <summary>One staged file: lowercase SHA-256 and exact byte length of what Revit wrote.</summary>
public sealed record SpaceStagedFile(string Sha256, long ByteLength);

/// <summary>Operation-scoped private handoff: files live under &lt;host state&gt;/cache/space-staging/&lt;Token&gt;/
///     (<c>snapshot.json</c>, <c>chunks/&lt;sha&gt;.pesg</c>, <c>scene.psc1</c>). The host verifies lengths and digests, ingests via
///     SpaceObservations.publish, deletes the folder, strips this receipt and stamps the authority observation id.
///     <see cref="Snapshot" /> is null (and <see cref="Chunks" /> empty) when no complete region was searched; a scene still stages its PSC1.</summary>
public sealed record SpaceStagingReceipt(
    string Token,
    SpaceStagedFile? Snapshot,
    IReadOnlyList<SpaceStagedFile> Chunks,
    SpaceStagedFile? Scene,
    [property: JsonProperty(NullValueHandling = NullValueHandling.Ignore)] SpaceStagedFile? IfcDirect = null
);

/// <summary>Either a rectangular profile along a polyline or a proposed round run at zero clearance, in host feet.</summary>
public sealed record SweepClearanceRequest(
    double[][]? Polyline = null,
    double? WidthFt = null,
    double? HeightFt = null,
    double ClearanceFt = 0,
    FilterRequest? Filter = null,
    SpaceProposalShape? Proposal = null
);

/// <summary>Point containment query against closed solids in host internal feet.</summary>
public sealed record PointContainmentRequest(
    double[] Point,
    FilterRequest? Filter = null
);

/// <summary>Stamped point containment answer against closed solids in a covered region.</summary>
public sealed record PointContainmentAnswer(
    SpatialEvidence Evidence,
    PointContainmentVerdict Verdict,
    SubjectExclusion? ContainingSubject,
    Handle? ContainingHandle,
    string? Reason,
    double Ms
) : IEvidenced<SpatialEvidence>;

/// <summary>Corridor bounding-box obstacle query in host internal feet.</summary>
public sealed record CorridorQueryRequest(
    double[] Box,
    FilterRequest? Filter = null
);

/// <summary>One placed obstacle overlapping a queried corridor box.</summary>
public sealed record CorridorObstacle(
    Handle Handle,
    Placement Placement,
    Aabb Box,
    int Triangles
);

/// <summary>Stamped corridor obstacle query result over a covered region.</summary>
public sealed record CorridorQueryAnswer(
    SpatialEvidence Evidence,
    Searched Searched,
    IReadOnlyList<CorridorObstacle> Obstacles,
    double Ms
) : IEvidenced<SpatialEvidence>;

/// <summary>Focus by placed subject (source document, host/link placement and UniqueId), or explicit bounds, in host feet.
/// C# owns the validation bounds so TypeScript never hand-rolls a second copy.</summary>
public sealed record SceneReplayRequest(
    IReadOnlyList<SubjectExclusion> Focus,
    double ContextPaddingFt,
    SceneContextRepresentation ContextRepresentation,
    [property: DefaultValue(SceneReplayRequest.DefaultMaxTriangles), JsonProperty(DefaultValueHandling = DefaultValueHandling.Populate)]
    int MaxTriangles = SceneReplayRequest.DefaultMaxTriangles,
    Aabb? Bounds = null,
    IReadOnlyList<long>? UnresolvedElementIds = null
) {
    public const int MinTriangles = 1;
    public const int DefaultMaxTriangles = 1_500_000;
    public const int MaxAllowedTriangles = 3_000_000;
    public const double MinContextPaddingFt = 0;
    public const double MaxContextPaddingFt = 1_000;

    public string? Validate() {
        if (this.MaxTriangles is < MinTriangles or > MaxAllowedTriangles)
            return $"maxTriangles must be between {MinTriangles} and {MaxAllowedTriangles}.";
        if (!Enum.IsDefined(typeof(SceneContextRepresentation), this.ContextRepresentation))
            return "contextRepresentation must be overview, none or meshes.";
        if (double.IsNaN(this.ContextPaddingFt) || double.IsInfinity(this.ContextPaddingFt)
            || this.ContextPaddingFt < MinContextPaddingFt || this.ContextPaddingFt > MaxContextPaddingFt)
            return $"contextPaddingFt must be between {MinContextPaddingFt} and {MaxContextPaddingFt}.";
        if (this.Bounds is { } b) {
            if (double.IsNaN(b.MinX) || double.IsInfinity(b.MinX)
                || double.IsNaN(b.MinY) || double.IsInfinity(b.MinY)
                || double.IsNaN(b.MinZ) || double.IsInfinity(b.MinZ)
                || double.IsNaN(b.MaxX) || double.IsInfinity(b.MaxX)
                || double.IsNaN(b.MaxY) || double.IsInfinity(b.MaxY)
                || double.IsNaN(b.MaxZ) || double.IsInfinity(b.MaxZ)
                || b.MinX >= b.MaxX || b.MinY >= b.MaxY || b.MinZ >= b.MaxZ)
                return "bounds must be finite ordered host-internal-ft bounds.";
        }
        var hasFocus = this.Focus is { Count: > 0 };
        var hasUnresolved = this.UnresolvedElementIds is { Count: > 0 };
        if (!hasFocus && !hasUnresolved && this.Bounds is null)
            return "Scene projection requires at least one focus subject or explicit bounds.";
        if (hasFocus) {
            foreach (var f in this.Focus) {
                if (f is null || string.IsNullOrWhiteSpace(f.DocumentKey)
                    || f.Placement is null || string.IsNullOrWhiteSpace(f.Placement.HostDocumentKey)
                    || string.IsNullOrWhiteSpace(f.SubjectUniqueId))
                    return "Every focus subject must name a documentKey, placement, and subjectUniqueId.";
            }
        }
        if (hasUnresolved && this.UnresolvedElementIds!.Any(id => id <= 0))
            return "Every unresolvedElementId must be a positive host ElementId.";
        return null;
    }
}

/// <summary>Bounded receipt and explicit coverage/projection gaps for host pin binding.
/// Artifact.Evidence.Staging carries the private PSC1 handoff; focus membership is carried in the
/// PSC1 header elements (and missing focus disclosed in Omissions and Artifact.Scene.UnavailableElements).</summary>
public sealed record SceneReplayAnswer(
    SceneArtifact Artifact,
    IReadOnlyList<CoverageGap> Omissions
);

/// <summary>Requested routing policy for direct-IFC reconciliation behind <c>Pe.Space.Runner</c>.</summary>
[JsonConverter(typeof(StringEnumConverter))]
public enum IfcIngestMode {
    [EnumMember(Value = "hybrid")] Hybrid,
    [EnumMember(Value = "fast-only")] FastOnly,
    [EnumMember(Value = "helper-only")] HelperOnly
}

/// <summary>Which tier satisfied a direct-IFC reconciliation request, or native fallback when direct IFC cannot cover it.</summary>
[JsonConverter(typeof(StringEnumConverter))]
public enum IfcIngestRoute {
    [EnumMember(Value = "csharp-fast")] CSharpFast,
    [EnumMember(Value = "ifcopenshell-helper")] IfcOpenShellHelper,
    [EnumMember(Value = "native-fallback")] NativeFallback
}

/// <summary>Outcome of reconciling Revit's native attested inventory against external IFC geometry.</summary>
[JsonConverter(typeof(StringEnumConverter))]
public enum ReconcileIfcDirectStatus {
    [EnumMember(Value = "reconciled")] Reconciled,
    [EnumMember(Value = "native-fallback")] NativeFallback
}

/// <summary>One Revit-discovered IFC link element awaiting source-local mesh reconciliation from its external IFC file.
/// Lives strictly inside private ephemeral staging (<c>ifc-direct.json</c>); never persisted durably.</summary>
public sealed record IfcDirectPendingElement(
    long ElementId,
    string SubjectUniqueId,
    string IfcGlobalId,
    string? Category,
    long? CategoryId,
    HeightRole? HeightRole,
    Aabb LocalBounds,
    Aabb HostBounds,
    bool IsFocus
);

/// <summary>One Revit-attested IFC link placement bound to its exact document opening, revision, rigid transform,
/// authoritative IFC-to-link import transform, and private local external IFC path. Lives strictly inside private
/// ephemeral staging (<c>ifc-direct.json</c>); <see cref="PrivateIfcPath" /> must NEVER appear in durable snapshots,
/// SQLite, PSC1, public receipts, errors, or logs.</summary>
public sealed record IfcDirectSourceBinding(
    int SourceIndex,
    Placement Placement,
    string LinkDocumentKey,
    long? LinkInstanceId,
    string LinkRevitVersion,
    long LinkChangeRevision,
    DocumentOpenFence LinkFence,
    IReadOnlyList<double> ToHost,
    string PrivateIfcPath,
    long FileLength,
    string FileLastWriteUtcTicks,
    IReadOnlyList<IfcDirectPendingElement> Elements,
    IReadOnlyList<double>? AuthoritativeIfcToLinkTransform = null,
    string? ImportTransformAuthority = null
);

/// <summary>Private ephemeral staging manifest written by Revit beside <c>snapshot.json</c> inside
/// <c>cache/space-staging/&lt;token&gt;/ifc-direct.json</c>, verified and deleted by Host before reconciling
/// behind <c>Pe.Space.Runner</c>.</summary>
public sealed record IfcDirectStagingManifest(
    int SchemaVersion,
    string HostDocumentKey,
    DocumentOpenFence HostFence,
    long HostRevision,
    IReadOnlyList<IfcDirectSourceBinding> Sources
);

/// <summary>Direct-IFC reconciliation request executed behind <c>Pe.Space.Runner</c> against the exact
/// Revit-attested <see cref="SpaceReplayRequest.Snapshot" /> and its native chunks. One deadline covers Runner and helper.</summary>
public sealed record ReconcileIfcDirectRequest(
    IfcDirectStagingManifest PrivateManifest,
    IfcIngestMode Mode = IfcIngestMode.Hybrid,
    int Threads = 4,
    double DeadlineSeconds = 20.0,
    [property: JsonProperty(NullValueHandling = NullValueHandling.Ignore)] string? OutputStagingToken = null
);

/// <summary>Sanitized per-source reconciliation receipt. Contains ZERO file paths.</summary>
public sealed record ReconcileIfcSourceReceipt(
    Placement Placement,
    string LinkDocumentKey,
    IfcIngestRoute Route,
    string? FileSha256,
    long FileBytes,
    string? Schema,
    string? HelperVersion,
    int RequestedElements,
    int ReconciledElements,
    int UnresolvedElements,
    string? FallbackReason,
    double ParseMs,
    double HelperMs,
    double EncodeMs,
    long HelperVmRssBytes
);

/// <summary>Sanitized reconciliation answer from <c>Pe.Space.Runner</c>. Contains ZERO file paths and NEVER
/// authorizes native clearance or writes.</summary>
public sealed record ReconcileIfcDirectAnswer(
    ReconcileIfcDirectStatus Status,
    IfcIngestRoute Route,
    bool CanAuthorizeNativeClearanceOrWrite,
    string? FallbackReason,
    IReadOnlyList<string> Reasons,
    IReadOnlyList<ReconcileIfcSourceReceipt> Sources,
    SpaceStagingReceipt? Staging = null
);

/// <summary>Tagged question union executed by <c>Pe.Space.SpaceReplay</c> and <c>Pe.Space.Runner</c>.
/// <see cref="ProposalExclusions" /> names edits of <see cref="SpaceReplayRequest.Proposals" /> whose proposed geometry the
/// question must not see (a proposed pipe swept along its own path otherwise clashes with itself). It applies to the filtered
/// kinds (clearance, containment, corridor, census, slice, probe, sweep), is echoed on
/// <see cref="SpaceReplayProvenance.ProposalExclusions" />, and lives on this replay-only question rather than the shared
/// filter so live Revit ops never offer it.</summary>
public sealed record SpaceReplayQuestion(
    SpaceReplayQuestionKind Kind,
    RouteRequest? Route = null,
    SweepClearanceRequest? Clearance = null,
    PointContainmentRequest? Containment = null,
    CorridorQueryRequest? Corridor = null,
    CensusRequest? Census = null,
    SliceRequest? Slice = null,
    ProbeRequest? Probe = null,
    SweepRequest? Sweep = null,
    SceneReplayRequest? Scene = null,
    [property: JsonProperty(NullValueHandling = NullValueHandling.Ignore)] IReadOnlyList<string>? ProposalExclusions = null,
    [property: JsonProperty(NullValueHandling = NullValueHandling.Ignore)] ReconcileIfcDirectRequest? ReconcileIfcDirect = null
);

/// <summary>Engine-emitted focus acquisition need: subjects the host must capture live, with padding and detail.</summary>
public sealed record SpaceReplayNeededFocus(
    IReadOnlyList<SubjectExclusion> Subjects,
    double ContextPaddingFt,
    SceneContextRepresentation ContextRepresentation,
    SpaceDetail Detail
);

/// <summary>Named refusal describing why an offline replay could not certify an answer.
/// When <see cref="Kind" /> is <see cref="SpaceReplayGapKind.OutsideReach" />, <see cref="NeededBox" />
/// or <see cref="NeededFocus" /> tells the host what to acquire through <c>revit.detail.space-scene</c>.</summary>
public sealed record SpaceReplayGap {
    /// <summary>Half-extent (host internal feet) added to each side of a degenerate axis (<c>Min == Max</c>,
    /// such as a vertical probe column or containment point) so every <see cref="NeededBox" /> has strictly
    /// positive volume for <c>revit.detail.space-scene</c> while containing the asked geometry.</summary>
    public const double MinNeededBoxHalfExtentFt = 0.5;

    private readonly Aabb? _neededBox;

    public SpaceReplayGapKind Kind { get; init; }
    public string Reason { get; init; }
    public RegionGap? RegionGap { get; init; }
    public string? ChunkSha256 { get; init; }
    public Placement? Placement { get; init; }
    public string? SubjectUniqueId { get; init; }
    /// <summary>Only a digest conflict between captures authorizes replacing those captures on a fresh live read.</summary>
    [JsonProperty(NullValueHandling = NullValueHandling.Ignore)] public IReadOnlyList<string>? ConflictingObservationIds { get; init; }
    [JsonProperty(NullValueHandling = NullValueHandling.Ignore)] public IReadOnlyList<ObservationKey>? ConflictingChunkKeys { get; init; }
    public SpaceReplayNeededFocus? NeededFocus { get; init; }
    public SpaceDetail? NeededDetail { get; init; }
    /// <summary>The <see cref="SpaceProposalEdit.Id" /> a proposal gap refers to.</summary>
    [JsonProperty(NullValueHandling = NullValueHandling.Ignore)] public string? Proposal { get; init; }

    public Aabb? NeededBox {
        get => this._neededBox;
        init {
            if (value is { } b && !IsStrictlyOrderedFinite(b))
                throw new ArgumentException(
                    "NeededBox must be finite and strictly ordered (Min < Max on all three axes); use SpaceReplayGap.AcquirableBox.",
                    nameof(value));
            this._neededBox = value;
        }
    }

    public SpaceReplayGap(
        SpaceReplayGapKind Kind,
        string Reason,
        RegionGap? RegionGap = null,
        string? ChunkSha256 = null,
        Placement? Placement = null,
        string? SubjectUniqueId = null,
        Aabb? NeededBox = null,
        SpaceReplayNeededFocus? NeededFocus = null,
        SpaceDetail? NeededDetail = null,
        string? Proposal = null
    ) {
        this.Kind = Kind;
        this.Reason = Reason;
        this.RegionGap = RegionGap;
        this.ChunkSha256 = ChunkSha256;
        this.Placement = Placement;
        this.SubjectUniqueId = SubjectUniqueId;
        this.NeededBox = NeededBox;
        this.NeededFocus = NeededFocus;
        this.NeededDetail = NeededDetail;
        this.Proposal = Proposal;
    }

    /// <summary>Normalizes any finite ordered reach (<c>Min &lt;= Max</c>) into a strictly ordered capture box
    /// (<c>Min &lt; Max</c> on every axis) by expanding degenerate axes by <see cref="MinNeededBoxHalfExtentFt" />
    /// on each side; non-degenerate axes are unchanged.</summary>
    public static Aabb AcquirableBox(Aabb askedReach) {
        static (double Min, double Max) Axis(double min, double max) {
            if (double.IsNaN(min) || double.IsInfinity(min) || double.IsNaN(max) || double.IsInfinity(max) || min > max)
                throw new ArgumentException("Asked reach must be finite and ordered (Min <= Max).", nameof(askedReach));
            return min < max ? (min, max) : (min - MinNeededBoxHalfExtentFt, max + MinNeededBoxHalfExtentFt);
        }
        var (minX, maxX) = Axis(askedReach.MinX, askedReach.MaxX);
        var (minY, maxY) = Axis(askedReach.MinY, askedReach.MaxY);
        var (minZ, maxZ) = Axis(askedReach.MinZ, askedReach.MaxZ);
        return new Aabb(minX, minY, minZ, maxX, maxY, maxZ);
    }

    private static bool IsStrictlyOrderedFinite(Aabb b) =>
        !double.IsNaN(b.MinX) && !double.IsInfinity(b.MinX)
        && !double.IsNaN(b.MinY) && !double.IsInfinity(b.MinY)
        && !double.IsNaN(b.MinZ) && !double.IsInfinity(b.MinZ)
        && !double.IsNaN(b.MaxX) && !double.IsInfinity(b.MaxX)
        && !double.IsNaN(b.MaxY) && !double.IsInfinity(b.MaxY)
        && !double.IsNaN(b.MaxZ) && !double.IsInfinity(b.MaxZ)
        && b.MinX < b.MaxX && b.MinY < b.MaxY && b.MinZ < b.MaxZ;
}

/// <summary>Dated provenance preserved on every replay response, including gaps.</summary>
/// <param name="ProposalsSha256">Echo of <see cref="SpaceProposals.Sha256" /> for the request's proposals; null without proposals.</param>
/// <param name="ProposalExclusions">Echo of <see cref="SpaceReplayQuestion.ProposalExclusions" />: proposed edits whose geometry
/// this answer did not see.</param>
public sealed record SpaceReplayProvenance(
    string ObservationId,
    DateTime ObservedAt,
    string DocumentKey,
    DocumentOpenFence Fence,
    long Revision,
    string RuleVersion,
    int SchemaVersion,
    IReadOnlyList<SourceObservation> Sources,
    [property: JsonProperty(NullValueHandling = NullValueHandling.Ignore)] string? ProposalsSha256 = null,
    [property: JsonProperty(NullValueHandling = NullValueHandling.Ignore)] IReadOnlyList<string>? ProposalExclusions = null
);

/// <summary>Versioned replay request consumed by <c>Pe.Space.SpaceReplay</c> in-process and by <c>Pe.Space.Runner</c> over stdin.
/// When <see cref="Snapshot" /> is null, the engine answers with zero evidence: it validates <see cref="Question" /> and always
/// returns <see cref="SpaceReplayStatus.Gap" /> (<see cref="SpaceReplayGapKind.OutsideReach" /> naming the question's required
/// <see cref="SpaceReplayGap.NeededBox" />, or a box-less gap when a question cannot name a box without evidence).
/// Optional <see cref="AdditionalSnapshots" /> are composed with <see cref="Snapshot" /> only when all bases, transforms,
/// worksets, and rules are proven compatible. Optional <see cref="Proposals" /> are a design alternative's edits, applied once
/// over the verified evidence before any question reads it.</summary>
public sealed record SpaceReplayRequest(
    int SchemaVersion,
    SpaceObservationSnapshot? Snapshot,
    SpaceReplayQuestion Question,
    string? ExpectedDocumentKey = null,
    DocumentOpenFence? ExpectedFence = null,
    long? ExpectedRevision = null,
    IReadOnlyList<SourceObservation>? ExpectedSources = null,
    IReadOnlyList<SpaceObservationSnapshot>? AdditionalSnapshots = null,
    [property: JsonProperty(NullValueHandling = NullValueHandling.Ignore)] SpaceProposals? Proposals = null
);

/// <summary>Versioned replay response emitted by <c>Pe.Space.SpaceReplay</c> and <c>Pe.Space.Runner</c>.</summary>
public sealed record SpaceReplayResponse(
    int SchemaVersion,
    SpaceReplayStatus Status,
    SpaceReplayProvenance Provenance,
    SpaceReplayGap? Gap = null,
    RouteAnswer? Route = null,
    SweepAnswer? Clearance = null,
    PointContainmentAnswer? Containment = null,
    CorridorQueryAnswer? Corridor = null,
    CensusAnswer? Census = null,
    SliceAnswer? Slice = null,
    ProbeAnswer? Probe = null,
    SweepAnswer? Sweep = null,
    SceneReplayAnswer? Scene = null,
    double ReplayMs = 0,
    [property: JsonProperty(NullValueHandling = NullValueHandling.Ignore)] ReconcileIfcDirectAnswer? ReconcileIfcDirect = null
);
