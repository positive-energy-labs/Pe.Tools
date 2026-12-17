using System.Runtime.Serialization;
using Newtonsoft.Json;
using Newtonsoft.Json.Converters;

namespace Pe.Shared.RevitData.Space;

/// <summary>Host-derivable sweep clearance verdict matching Space pin verdicts.
/// <see cref="FullClear" /> is emitted only over complete coverage with verified closed-solid containment;
/// <see cref="SampledGap" /> stays distinct and never promotes to full clearance.</summary>
[JsonConverter(typeof(StringEnumConverter))]
public enum SweepClearanceVerdict {
    [EnumMember(Value = "full-clear")] FullClear,
    [EnumMember(Value = "full-blocked")] FullBlocked,
    [EnumMember(Value = "sampled-gap")] SampledGap,
    [EnumMember(Value = "unknown")] Unknown
}

/// <summary>One distinct obstructing subject observed within clearance along a swept polyline.</summary>
/// <param name="SegmentIndex">Zero-based polyline segment index where the nearest contact occurs.</param>
/// <param name="Subject">Placed subject identity of the obstructing element.</param>
/// <param name="Handle">Obstacle handle metadata.</param>
/// <param name="Verdict"><c>HIT</c> when penetrating or enclosed; <c>NEAR</c> when inside clearance.</param>
/// <param name="DistanceFt">Signed host feet: below zero the swept profile runs into the solid by that much (intrudes); zero touches. A clean outward exit from a launch element at the path's start cap is not reported as an obstruction.</param>
/// <param name="ClosestPoint">Closest surface witness point in host internal feet, or null when none.</param>
/// <param name="SurfaceObservation">How the obstruction was witnessed (e.g. <c>surface-witness</c> or <c>enclosed-in-solid</c>).</param>
public sealed record SweepObstruction(
    int SegmentIndex,
    SubjectExclusion Subject,
    Handle Handle,
    string Verdict,
    double DistanceFt,
    double[]? ClosestPoint,
    string SurfaceObservation
);

/// <summary>One segment of a swept profile and what it found.</summary>
public sealed record SweepSegment(
    int Index,
    string Verdict,
    double? MinGapFt,
    Handle? Nearest,
    double[]? ClosestPoint,
    string SurfaceObservation,
    string ClearanceReason
);

/// <summary>Stamped clearance verdicts for each consecutive polyline segment, with search accounting,
/// aggregate host-derivable verdict, minimum clearance distance, and distinct obstructing subjects.</summary>
/// <param name="Evidence">Stamped spatial evidence covering the swept reach.</param>
/// <param name="Searched">Search accounting across sources, categories, candidates, and examined triangles.</param>
/// <param name="Segments">Per-segment clearance verdicts in polyline order.</param>
/// <param name="Ms">Elapsed sweep execution time in milliseconds.</param>
/// <param name="Verdict">Aggregate host-derivable clearance verdict.</param>
/// <param name="MinClearanceFt">Signed host feet: below zero the swept profile runs into the solid by that much (intrudes); zero touches. Null when no obstruction lies within clearance; a clean outward exit from a launch element at the path's start cap is not reported as an obstruction.</param>
/// <param name="Obstructions">Distinct obstructing subjects ordered nearest first.</param>
public sealed record SweepAnswer(
    SpatialEvidence Evidence,
    Searched Searched,
    IReadOnlyList<SweepSegment> Segments,
    double Ms,
    SweepClearanceVerdict? Verdict = null,
    double? MinClearanceFt = null,
    IReadOnlyList<SweepObstruction>? Obstructions = null
) : IEvidenced<SpatialEvidence>;

/// <summary>One census row. <see cref="Layer" /> is the DWG layer on a Curve2D bucket, null otherwise.</summary>
/// <summary>
///     One element's 2D footprint inside a slab: its Handle once, and its convex pieces, each a flat
///     <c>x0, y0, x1, y1, ...</c> ring of 3 to 5 points. One Handle per element rather than per piece,
///     because a knee band on project-a is 164 k pieces over 6.6 k elements.
/// </summary>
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

/// <summary>What a vertical probe met, and how far away it was.</summary>
public sealed record ProbeHit(Handle Handle, double DistanceFt, double Z);

/// <summary>
///     What is under and over one point. <see cref="Floor" /> and <see cref="Ceiling" /> are null when
///     nothing was hit inside the search distance, which is the honest answer for a point outside the
///     building rather than a fabricated elevation.
/// </summary>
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
    string? Layer = null
);

public sealed record CensusTop(Handle Handle, int Triangles);

/// <summary>Stamped counts of matching rows by source kind, category, primitive kind and layer, plus the ten largest rows.</summary>
public sealed record CensusAnswer(
    SpatialEvidence Evidence,
    Searched Searched,
    IReadOnlyList<CensusBucket> Buckets,
    IReadOnlyList<CensusTop> Top,
    double Ms
) : IEvidenced<SpatialEvidence>;

/// <summary>A room or space UniqueId, or a box in host internal feet.</summary>
public sealed record Region(string Kind, string? UniqueId = null, double[]? Box = null);

/// <summary>Read rows passing Filter; omitted axes use the resolved defaults in the answer stamp.</summary>
public sealed record RowsRequest(Region Region, FilterRequest? Filter = null);

/// <summary>Count rows overlapping Box, six ordered host-internal-feet bounds, under Filter.</summary>
public sealed record CensusRequest(double[] Box, FilterRequest? Filter = null);

/// <summary>
/// Slice z0..z1 inside the declared Region in host internal feet.
/// MaxPieces defaults to 50000 and retains whole elements in source order; zero emits none.
/// </summary>
public sealed record SliceRequest(Region Region, double Z0, double Z1, FilterRequest? Filter = null, int? MaxPieces = null);

/// <summary>
/// Probe At (three host-internal-feet coordinates). MaxDistanceFt defaults to 200.
/// Purpose defaults to Obstructions; RoomHeights applies architectural height-role predicates.
/// </summary>
public sealed record ProbeRequest(Region Region, double[] At, FilterRequest? Filter = null, double? MaxDistanceFt = null, ProbePurpose? Purpose = null);

/// <summary>Sweep a positive width/height profile in feet along at least two host-coordinate triples, with nonnegative clearance.
/// Optional <paramref name="LaunchElement" /> is a public geometric option (never inferred from <paramref name="Filter" />) that
/// ignores only a verified outward start-cap exit at <c>Polyline[0]</c> on segment 0 while still blocking penetration, interior
/// starts, grazing, and re-entry (missing or non-closed launch geometry returns an <c>omitted</c> gap). On pins, the host always
/// sets <paramref name="LaunchElement" /> to the pin's own subject and refuses it from pin requests.</summary>
/// <param name="Region">Declared host box region containing the polyline.</param>
/// <param name="Polyline">Ordered host-coordinate triples (at least two points).</param>
/// <param name="WidthFt">Positive profile width in host feet.</param>
/// <param name="HeightFt">Positive profile height in host feet.</param>
/// <param name="ClearanceFt">Nonnegative clearance margin in host feet.</param>
/// <param name="Filter">Optional visibility filter.</param>
/// <param name="LaunchElement">Optional placed element for the geometric start-cap exit rule on segment 0.</param>
public sealed record SweepRequest(
    Region Region,
    double[][] Polyline,
    double WidthFt,
    double HeightFt,
    double ClearanceFt,
    FilterRequest? Filter = null,
    SubjectExclusion? LaunchElement = null
);

/// <summary>The filter as the wire spells it: enum names as strings, every axis optional.</summary>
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

/// <summary>One host level and its project elevation in host internal feet.</summary>
public sealed record LevelRow(string Name, double ElevationFt);

/// <summary>One partition's categories, so a filter can be built without a rows read.</summary>
public sealed record SourceCategories(int Source, IReadOnlyList<string> Categories);

/// <summary>
///     Summary of the operation's capture. Status alone reports Built false because it does not
///     capture geometry. Other query operations prepare their own World. Bounds union captured row boxes.
/// </summary>
public sealed record StatusAnswer(
    SpatialEvidence Evidence,
    bool Built,
    int PendingIds,
    IReadOnlyList<SourceCategories> Categories,
    IReadOnlyList<LevelRow> Levels,
    Aabb? Bounds,
    double Ms
) : IEvidenced<SpatialEvidence>;

/// <summary>
///     Every row that passes the filter, as parallel arrays: index i across every array is one
///     <see cref="PrimRow" />. Category, kind, layer and height role are indexes into the legend
///     lists, so a category name travels once. Box is six doubles per row; -1 means no layer.
/// </summary>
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

/// <summary>One BVH node: its index, depth, leaf flag, subtree triangle count, and six host-feet bounds.</summary>
public readonly record struct BvhNode(int Index, int Depth, bool Leaf, int Triangles, float[] Box);
