using System.ComponentModel;
using System.Runtime.Serialization;
using Newtonsoft.Json;
using Newtonsoft.Json.Converters;

namespace Pe.Shared.RevitData.Space;

[Description("full-clear: every surface was read and none comes within the clearance. full-blocked: something does; obstructions name it. sampled-gap and unknown: part of the surroundings could not be read, so this is not an answer that the run fits.")]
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

[Description("Where to look. space.query takes kind \"box\" with box only; revit.detail.space-rows also takes kind \"room\" or \"space\" with uniqueId.")]
public sealed record Region(
    [property: Description("\"box\", or for revit.detail.space-rows \"room\" or \"space\".")] string Kind,
    [property: Description("UniqueId of the room or space, for kind room or space.")] string? UniqueId = null,
    [property: Description("[minX, minY, minZ, maxX, maxY, maxZ] in host internal feet, each min below its max.")] double[]? Box = null);

[Description("Read rows passing Filter; omitted axes use the resolved defaults in the answer stamp.")]
public sealed record RowsRequest(Region Region, FilterRequest? Filter = null);

[Description("What is in this box: element and triangle counts by source (host, Revit link, IFC link), category and kind, and the largest elements. Answers \"what is above this ceiling\", \"what does the architect's link hold here\", \"is anything in this shaft\".")]
public sealed record CensusRequest(
    [property: Description("[minX, minY, minZ, maxX, maxY, maxZ] in host internal feet.")] double[] Box,
    FilterRequest? Filter = null);

[Description("The cut lines of every element crossing a horizontal band, for drawing a plan at a height. Returns, per element, small flat polygons [x0, y0, x1, y1, ...] in plan feet, not a picture: draw each as a filled polygon.")]
public sealed record SliceRequest(
    Region Region,
    [property: Description("Bottom of the band, feet. Must lie inside the region.")] double Z0,
    [property: Description("Top of the band, feet, above z0 and inside the region.")] double Z1,
    FilterRequest? Filter = null,
    [property: Description("Stop after this many line pieces; the answer then says truncated.")] int? MaxPieces = null);

[Description("From one point, the nearest surface straight down and straight up. Answers \"what is the floor to ceiling height here\" and \"how much room is above this ceiling\" (probe again from just above the ceiling it found).")]
public sealed record ProbeRequest(
    [property: Description("A box that contains the point.")] Region Region,
    [property: Description("[x, y, z] in host internal feet.")] double[] At,
    FilterRequest? Filter = null,
    [property: Description("How far up and down to look, feet. Default 200.")] double? MaxDistanceFt = null,
    [property: Description("Obstructions (default) stops at any surface. RoomHeights stops only at a floor below and a floor, ceiling or roof above, passing through ducts, pipes and beams, and needs the host's levels.")] ProbePurpose? Purpose = null);

[Description("Does a rectangular run of this outside size fit along this centreline with this much clearance, and what is in the way. Answers \"will a 24x12 fit down this corridor\", \"how close is my duct to that beam\", \"what if we drop it 6 inches\" (ask again at the new z). Only verdict full-clear means clear; sampled-gap and unknown mean something could not be read.")]
public sealed record SweepRequest(
    [property: Description("A box that contains every point of the polyline.")] Region Region,
    [property: Description("The centreline, two or more [x, y, z] points in host internal feet.")] double[][] Polyline,
    [property: Description("Outside width in feet (24 in is 2).")] double WidthFt,
    [property: Description("Outside height in feet (12 in is 1).")] double HeightFt,
    [property: Description("Required gap around the run in feet (2 in is 0.167). 0 asks only whether it touches.")] double ClearanceFt,
    FilterRequest? Filter = null);

[Description("Narrows what counts. Every axis is optional; leave the filter out to consider everything read.")]
public sealed record FilterRequest(
    [property: Description("Any of Host, RevitLink, IfcLink.")] IReadOnlyList<string>? Sources = null,
    [property: Description("Revit category names as the model spells them, such as Ducts or Structural Framing. A census lists the names present.")] IReadOnlyList<string>? Categories = null,
    [property: Description("Any of Solid, Mesh, Curve2D, Element.")] IReadOnlyList<string>? Kinds = null,
    [property: Description("DWG layer names, for CAD imports.")] IReadOnlyList<string>? Layers = null,
    [property: Description("Elements to ignore, such as the duct being checked so it does not block itself.")] IReadOnlyList<SubjectExclusion>? Exclusions = null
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
