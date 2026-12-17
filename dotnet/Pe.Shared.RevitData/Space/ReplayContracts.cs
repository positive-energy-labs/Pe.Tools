using System.ComponentModel;
using System.Runtime.Serialization;
using Newtonsoft.Json;
using Newtonsoft.Json.Converters;
using Newtonsoft.Json.Linq;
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

    public static JsonSerializerSettings CreateJsonSettings() => new() {
        NullValueHandling = NullValueHandling.Ignore,
        DateTimeZoneHandling = DateTimeZoneHandling.Utc,
        ContractResolver = new CamelCasePropertyNamesContractResolver {
            NamingStrategy = new CamelCaseNamingStrategy {
                ProcessDictionaryKeys = false,
                OverrideSpecifiedNames = false
            }
        },
        Converters = [new StringEnumConverter()]
    };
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
    [EnumMember(Value = "scene")] Scene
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
    [EnumMember(Value = "unsupported-question")] UnsupportedQuestion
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
);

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

/// <summary>The opening one capture read: host document, opening fence, revision and every source's full SDK basis.</summary>
public sealed record ObservationBasis(
    string HostDocumentKey,
    DocumentOpenFence Fence,
    long Revision,
    IReadOnlyList<SourceObservation> Sources
);

/// <summary>Immutable persisted observation snapshot: the opening it read (<see cref="Basis" />), each box it proved it
/// searched (<see cref="SearchedRegions" />: none, one or many, every one a complete axis-aligned search at that basis, never
/// a hull of several), placed elements, content-addressed chunks, and the focus it was asked for but could not draw
/// (<see cref="UnavailableFocus" />). Only <c>SpaceReplay</c> decides whether it answers a question.</summary>
public sealed record SpaceObservationSnapshot(
    int SchemaVersion,
    string ObservationId,
    DateTime ObservedAt,
    string RuleVersion,
    string Frame,
    ObservationBasis Basis,
    IReadOnlyList<SearchedRegion> SearchedRegions,
    IReadOnlyList<CoverageGap> Coverage,
    IReadOnlyList<PlacedSourceSnapshot> Sources,
    IReadOnlyList<GeometryChunkRef> Chunks,
    SceneLevels? Levels = null,
    IReadOnlyList<SceneUnavailableElement>? UnavailableFocus = null
);

/// <summary>One staged file: lowercase SHA-256 and exact byte length of what Revit wrote.</summary>
public sealed record SpaceStagedFile(string Sha256, long ByteLength);

/// <summary>Operation-scoped private handoff: files live under &lt;host state&gt;/cache/space-staging/&lt;Token&gt;/
///     (<c>snapshot.json</c>, <c>chunks/&lt;sha&gt;.pesg</c>, <c>scene.psc1</c>). The host verifies lengths and digests, ingests via
///     SpaceObservations.publish, deletes the folder, strips this receipt and stamps the authority observation id.
///     A native capture always stages its snapshot; only an engine projection stages a picture alone.</summary>
public sealed record SpaceStagingReceipt(string Token, SpaceStagedFile? Snapshot, IReadOnlyList<SpaceStagedFile> Chunks, SpaceStagedFile? Scene);

/// <summary>Swept profile clearance check along an ordered polyline in host internal feet.</summary>
public sealed record SweepClearanceRequest(
    double[][] Polyline,
    double WidthFt,
    double HeightFt,
    double ClearanceFt,
    FilterRequest? Filter = null
) {
    [JsonExtensionData(WriteData = false)]
    private IDictionary<string, JToken>? _unknownFields;

    public IReadOnlyList<string> UnknownFields() =>
        this._unknownFields is { Count: > 0 } extra ? extra.Keys.OrderBy(k => k, StringComparer.Ordinal).ToArray() : [];
}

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
    Aabb? Bounds = null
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
        if (!hasFocus && this.Bounds is null)
            return "Scene projection requires at least one focus subject or explicit bounds.";
        if (hasFocus) {
            foreach (var f in this.Focus) {
                if (f is null || string.IsNullOrWhiteSpace(f.DocumentKey)
                    || f.Placement is null || string.IsNullOrWhiteSpace(f.Placement.HostDocumentKey)
                    || string.IsNullOrWhiteSpace(f.SubjectUniqueId))
                    return "Every focus subject must name a documentKey, placement, and subjectUniqueId.";
            }
        }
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

/// <summary>Tagged question union executed by <c>Pe.Space.SpaceReplay</c> and <c>Pe.Space.Runner</c>.</summary>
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
    SceneReplayRequest? Scene = null
) {
    [JsonExtensionData(WriteData = false)]
    private IDictionary<string, JToken>? _unknownFields;

    public IReadOnlyList<string> UnknownFields() =>
        this._unknownFields is { Count: > 0 } extra ? extra.Keys.OrderBy(k => k, StringComparer.Ordinal).ToArray() : [];
}

/// <summary>Named refusal describing why an offline replay could not certify an answer.
/// When <see cref="Kind" /> is <see cref="SpaceReplayGapKind.OutsideReach" />, <see cref="NeededBox" />
/// carries a finite, strictly ordered (<c>Min &lt; Max</c> on all three axes) host-internal-ft bounding box
/// the engine needs covered so the host can pass it straight to <c>revit.detail.space-scene</c>.</summary>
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
        Aabb? NeededBox = null
    ) {
        this.Kind = Kind;
        this.Reason = Reason;
        this.RegionGap = RegionGap;
        this.ChunkSha256 = ChunkSha256;
        this.Placement = Placement;
        this.SubjectUniqueId = SubjectUniqueId;
        this.NeededBox = NeededBox;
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
public sealed record SpaceReplayProvenance(
    string ObservationId,
    DateTime ObservedAt,
    string DocumentKey,
    DocumentOpenFence Fence,
    long Revision,
    string RuleVersion,
    int SchemaVersion,
    IReadOnlyList<SourceObservation> Sources
);

/// <summary>Versioned replay request consumed by <c>Pe.Space.SpaceReplay</c> in-process and by <c>Pe.Space.Runner</c> over stdin.
/// When <see cref="Snapshot" /> is null, the engine answers with zero evidence: it validates <see cref="Question" /> and always
/// returns <see cref="SpaceReplayStatus.Gap" /> (<see cref="SpaceReplayGapKind.OutsideReach" /> naming the question's required
/// <see cref="SpaceReplayGap.NeededBox" />, or a box-less gap when a question cannot name a box without evidence).
/// Optional <see cref="AdditionalSnapshots" /> are composed with <see cref="Snapshot" /> only when all bases, transforms,
/// worksets, and rules are proven compatible.</summary>
public sealed record SpaceReplayRequest(
    int SchemaVersion,
    SpaceObservationSnapshot? Snapshot,
    SpaceReplayQuestion Question,
    string? ExpectedDocumentKey = null,
    DocumentOpenFence? ExpectedFence = null,
    long? ExpectedRevision = null,
    IReadOnlyList<SourceObservation>? ExpectedSources = null,
    IReadOnlyList<SpaceObservationSnapshot>? AdditionalSnapshots = null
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
    double ReplayMs = 0
);
