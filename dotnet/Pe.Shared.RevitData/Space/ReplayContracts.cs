using System.ComponentModel;
using System.Runtime.Serialization;
using System.Text;
using Newtonsoft.Json;
using Newtonsoft.Json.Converters;
using Newtonsoft.Json.Serialization;

namespace Pe.Shared.RevitData.Space;

public static class SpaceReplayProtocol {
    public const int SchemaVersion = 1;
    public const int ChunkFormatVersion = 2;
    public const string DefaultRuleVersion = "space-replay/1";
    public const string FrameMagic = "PESR";
    public const string ChunkMagic = "PESG";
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

    public static void WriteJson(Stream output, object value) {
        using var text = new StreamWriter(output, new UTF8Encoding(encoderShouldEmitUTF8Identifier: false), 1 << 16, leaveOpen: true);
        using var json = new JsonTextWriter(text);
        JsonSerializer.Create(CreateJsonSettings()).Serialize(json, value);
    }
}

[JsonConverter(typeof(StringEnumConverter))]
public enum GeometryCoordinatePrecision {
    [EnumMember(Value = "float64")] Float64,
    [EnumMember(Value = "float32")] Float32
}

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
    [EnumMember(Value = "scene")] Scene
}

[JsonConverter(typeof(StringEnumConverter))]
public enum SpaceReplayStatus {
    [EnumMember(Value = "answered")] Answered,
    [EnumMember(Value = "gap")] Gap
}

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
    [EnumMember(Value = "proposal-unresolved")] ProposalUnresolved
}

[JsonConverter(typeof(StringEnumConverter))]
public enum PointContainmentVerdict {
    [EnumMember(Value = "UNKNOWN")] Unknown,
    [EnumMember(Value = "INSIDE")] Inside,
    [EnumMember(Value = "OUTSIDE")] Outside
}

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
    [JsonIgnore] public string? Proposal { get; init; }
}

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

[Description("One staged file: lowercase SHA-256 and exact byte length of what Revit wrote.")]
public sealed record SpaceStagedFile(string Sha256, long ByteLength);

[Description(
    "Operation-scoped private handoff: files live under <host state>/cache/space-staging/<Token>/\n" +
    "                (snapshot.json, chunks/<sha>.pesg, scene.psc1). The host verifies lengths and digests, ingests via\n" +
    "                SpaceObservations.publish, deletes the folder, strips this receipt and stamps the authority observation id.\n" +
    "                Snapshot is null (and Chunks empty) when no complete region was searched; a scene still stages its PSC1.")]
public sealed record SpaceStagingReceipt(string Token, SpaceStagedFile? Snapshot, IReadOnlyList<SpaceStagedFile> Chunks, SpaceStagedFile? Scene);

public sealed record SweepClearanceRequest(
    double[][]? Polyline = null,
    double? WidthFt = null,
    double? HeightFt = null,
    double ClearanceFt = 0,
    FilterRequest? Filter = null,
    SpaceProposalShape? Proposal = null
);

public sealed record PointContainmentRequest(
    double[] Point,
    FilterRequest? Filter = null
);

public sealed record PointContainmentAnswer(
    SpatialEvidence Evidence,
    PointContainmentVerdict Verdict,
    SubjectExclusion? ContainingSubject,
    Handle? ContainingHandle,
    string? Reason,
    double Ms
) : IEvidenced<SpatialEvidence>;

public sealed record CorridorQueryRequest(
    double[] Box,
    FilterRequest? Filter = null
);

public sealed record CorridorObstacle(
    Handle Handle,
    Placement Placement,
    Aabb Box,
    int Triangles
);

public sealed record CorridorQueryAnswer(
    SpatialEvidence Evidence,
    Searched Searched,
    IReadOnlyList<CorridorObstacle> Obstacles,
    double Ms
) : IEvidenced<SpatialEvidence>;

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

public sealed record SceneReplayAnswer(
    SceneArtifact Artifact,
    IReadOnlyList<CoverageGap> Omissions
);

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
    [property: JsonProperty(NullValueHandling = NullValueHandling.Ignore)] IReadOnlyList<string>? ProposalExclusions = null
);

public sealed record SpaceReplayNeededFocus(
    IReadOnlyList<SubjectExclusion> Subjects,
    double ContextPaddingFt,
    SceneContextRepresentation ContextRepresentation,
    SpaceDetail Detail
);

public sealed record SpaceReplayGap {
    public const double MinNeededBoxHalfExtentFt = 0.5;

    private readonly Aabb? _neededBox;

    public SpaceReplayGapKind Kind { get; init; }
    public string Reason { get; init; }
    public RegionGap? RegionGap { get; init; }
    public string? ChunkSha256 { get; init; }
    public Placement? Placement { get; init; }
    public string? SubjectUniqueId { get; init; }
    [JsonProperty(NullValueHandling = NullValueHandling.Ignore)] public IReadOnlyList<string>? ConflictingObservationIds { get; init; }
    [JsonProperty(NullValueHandling = NullValueHandling.Ignore)] public IReadOnlyList<ObservationKey>? ConflictingChunkKeys { get; init; }
    public SpaceReplayNeededFocus? NeededFocus { get; init; }
    public SpaceDetail? NeededDetail { get; init; }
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

public sealed record SpaceReplayRequest(
    int SchemaVersion,
    SpaceObservationSnapshot? Snapshot,
    SpaceReplayQuestion Question,
    string? ExpectedDocumentKey = null,
    DocumentOpenFence? ExpectedFence = null,
    long? ExpectedRevision = null,
    IReadOnlyList<SourceObservation>? ExpectedSources = null,
    IReadOnlyList<SpaceObservationSnapshot>? AdditionalSnapshots = null,
    [property: JsonProperty(NullValueHandling = NullValueHandling.Ignore)] SpaceProposals? Proposals = null,
    [property: JsonProperty(NullValueHandling = NullValueHandling.Ignore)] IReadOnlyList<string>? HeldScenes = null
);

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
    double ReplayMs = 0
);
