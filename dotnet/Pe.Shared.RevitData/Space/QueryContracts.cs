using System.ComponentModel;
using System.Runtime.Serialization;
using Newtonsoft.Json;
using Newtonsoft.Json.Converters;

namespace Pe.Shared.RevitData.Space;

[JsonConverter(typeof(StringEnumConverter))]
public enum SweepClearanceVerdict {
    [EnumMember(Value = "full-clear")] FullClear,
    [EnumMember(Value = "full-blocked")] FullBlocked,
    [EnumMember(Value = "sampled-gap")] SampledGap,
    [EnumMember(Value = "unknown")] Unknown
}

public sealed record SweepObstruction(
    int SegmentIndex,
    SubjectExclusion Subject,
    Handle Handle,
    string Verdict,
    double DistanceFt,
    double[]? ClosestPoint,
    string SurfaceObservation
);

public sealed record SweepSegment(
    int Index,
    string Verdict,
    double? MinGapFt,
    Handle? Nearest,
    double[]? ClosestPoint,
    string SurfaceObservation,
    string ClearanceReason
);

public sealed record SweepAnswer(
    SpatialEvidence Evidence,
    Searched Searched,
    IReadOnlyList<SweepSegment> Segments,
    double Ms,
    SweepClearanceVerdict Verdict,
    double? MinClearanceFt,
    IReadOnlyList<SweepObstruction> Obstructions,
    bool AttributionIncomplete
) : IEvidenced<SpatialEvidence>;

public sealed record SliceElement(Handle Handle, IReadOnlyList<double[]> Pieces);

public sealed record SliceAnswer(
    SpatialEvidence Evidence,
    Searched Searched,
    IReadOnlyList<SliceElement> Elements,
    int Pieces,
    double Ms,
    int? Total = null,
    bool Truncated = false
) : IEvidenced<SpatialEvidence>;

public sealed record ProbeHit(Handle Handle, double DistanceFt, double Z);

public sealed record ProbeAnswer(
    SpatialEvidence Evidence,
    Searched Searched,
    ProbeHit? Floor,
    ProbeHit? Ceiling,
    double MaxDistanceFt,
    double Ms,
    ProbePurpose Purpose = ProbePurpose.Obstructions
) : IEvidenced<SpatialEvidence>;

public sealed record CensusBucket(
    SourceKind Source,
    string Category,
    PrimKind Kind,
    int Elements,
    int Triangles,
    string? Layer = null,
    [property: JsonProperty(NullValueHandling = NullValueHandling.Ignore)] string? Proposal = null
);

public sealed record CensusTop(Handle Handle, int Triangles);

public sealed record CensusAnswer(
    SpatialEvidence Evidence,
    Searched Searched,
    IReadOnlyList<CensusBucket> Buckets,
    IReadOnlyList<CensusTop> Top,
    double Ms
) : IEvidenced<SpatialEvidence>;

[Description("A room or space UniqueId, or a box in host internal feet.")]
public sealed record Region(string Kind, string? UniqueId = null, double[]? Box = null);

[Description("Read rows passing Filter; omitted axes use the resolved defaults in the answer stamp.")]
public sealed record RowsRequest(Region Region, FilterRequest? Filter = null);

public sealed record CensusRequest(double[] Box, FilterRequest? Filter = null);

public sealed record SliceRequest(Region Region, double Z0, double Z1, FilterRequest? Filter = null, int? MaxPieces = null);

public sealed record ProbeRequest(Region Region, double[] At, FilterRequest? Filter = null, double? MaxDistanceFt = null, ProbePurpose? Purpose = null);

public sealed record SweepRequest(Region Region, double[][] Polyline, double WidthFt, double HeightFt, double ClearanceFt, FilterRequest? Filter = null);

[Description("The filter as the wire spells it: enum names as strings, every axis optional.")]
public sealed record FilterRequest(
    IReadOnlyList<string>? Sources = null,
    IReadOnlyList<string>? Categories = null,
    IReadOnlyList<string>? Kinds = null,
    IReadOnlyList<string>? Layers = null,
    IReadOnlyList<SubjectExclusion>? Exclusions = null
) {
    public Filter ToFilter() => new(
        this.Sources?.Select(s => (SourceKind)Enum.Parse(typeof(SourceKind), s, true)).ToList(),
        this.Categories,
        this.Kinds?.Select(k => (PrimKind)Enum.Parse(typeof(PrimKind), k, true)).ToList(),
        this.Layers,
        this.Exclusions);
}

[Description("One host level and its project elevation in host internal feet.")]
public sealed record LevelRow(string Name, double ElevationFt);

[Description("One partition's categories, so a filter can be built without a rows read.")]
public sealed record SourceCategories(int Source, IReadOnlyList<string> Categories);

[Description(
    "Summary of the operation's capture. Status alone reports Built false because it does not\n" +
    "capture geometry. Other query operations prepare their own World. Bounds union captured row boxes.\n            ")]
public sealed record StatusAnswer(
    SpatialEvidence Evidence,
    bool Built,
    int PendingIds,
    IReadOnlyList<SourceCategories> Categories,
    IReadOnlyList<LevelRow> Levels,
    Aabb? Bounds,
    double Ms
) : IEvidenced<SpatialEvidence>;

[Description(
    "Every row that passes the filter, as parallel arrays: index i across every array is one\n" +
    "PrimRow. Category, kind, layer and height role are indexes into the legend\n" +
    "lists, so a category name travels once. Box is six doubles per row; -1 means no layer.\n            ")]
public sealed record RowsAnswer(
    SpatialEvidence Evidence,
    Searched Searched,
    IReadOnlyList<string> Categories,
    IReadOnlyList<string> Kinds,
    IReadOnlyList<string> Layers,
    IReadOnlyList<string> HeightRoles,
    int[] Source,
    long[] ElementId,
    int[] Category,
    int[] Kind,
    int[] Layer,
    int[] HeightRole,
    int[] Triangles,
    double[] ExtrusionFt,
    double[] Box,
    double Ms
) : IEvidenced<SpatialEvidence>;

public readonly record struct BvhNode(int Index, int Depth, bool Leaf, int Triangles, float[] Box);
