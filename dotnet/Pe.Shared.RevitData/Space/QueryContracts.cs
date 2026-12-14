namespace Pe.Shared.RevitData.Space;

/// <summary>One distinct obstacle element witnessed by a sweep segment.</summary>
public sealed record SweepWitness(
    Handle Handle,
    string Relation,
    double DistanceFt,
    double[] ClosestPoint,
    double[] ZSpanFt,
    string Category
);

/// <summary>One segment of a swept profile and what it found.</summary>
public sealed record SweepSegment(
    int Index,
    string Verdict,
    double? MinGapFt,
    Handle? Nearest,
    double[]? ClosestPoint,
    string SurfaceObservation,
    string ClearanceReason,
    IReadOnlyList<SweepWitness>? Witnesses = null,
    int TotalWitnesses = 0,
    double? MinClearanceFt = null
);

/// <summary>Stamped clearance verdicts for each consecutive polyline segment, with search accounting and elapsed milliseconds.</summary>
public sealed record SweepAnswer(SpatialEvidence Evidence, Searched Searched, IReadOnlyList<SweepSegment> Segments, double Ms) : IEvidenced<SpatialEvidence>;

/// <summary>
///     One element's 2D footprint inside a slab: its Handle once, and its convex pieces, each a flat
///     <c>x0, y0, x1, y1, ...</c> ring of 3 to 5 points. One Handle per element rather than per piece,
///     because a knee band on project-a is 164 k pieces over 6.6 k elements.
/// </summary>
public sealed record SliceElement(Handle Handle, IReadOnlyList<double[]> Pieces);

/// <summary>One element's merged and simplified 2D footprint inside a horizontal slice band.</summary>
public sealed record SliceFootprint(
    Handle Handle,
    double[] Box2D,
    double[] Hull,
    double AreaSqFt,
    int RawPieces,
    double[]? ZSpanFt = null
);

public sealed record SliceAnswer(
    SpatialEvidence Evidence,
    Searched Searched,
    IReadOnlyList<SliceElement> Elements,
    int Pieces,
    double Ms
) : IEvidenced<SpatialEvidence>;

/// <summary>What a vertical probe met, and how far away it was.</summary>
public sealed record ProbeHit(Handle Handle, double DistanceFt, double Z);

/// <summary>Compact ceiling-plenum headroom summary at one probe point.</summary>
public sealed record ProbePointSample(
    double[] At,
    double? FloorZ,
    double? CeilingSoffitZ,
    double? LowestStructureZ,
    double? LowestMepZ,
    double? ClearBandFt
);

/// <summary>Uniform 2D XY grid specification at elevation Z for batch probing.</summary>
public sealed record ProbeGridRequest(
    double Z,
    double StepFt,
    double[]? Box2D = null,
    int? MaxPoints = null
);

/// <summary>
///     What is under and over one point (or a batch of points in <see cref="Samples" />).
///     <see cref="Floor" /> and <see cref="Ceiling" /> are null when nothing was hit inside the search
///     distance, which is the honest answer for a point outside the building rather than a fabricated elevation.
/// </summary>
public sealed record ProbeAnswer(
    SpatialEvidence Evidence,
    Searched Searched,
    ProbeHit? Floor,
    ProbeHit? Ceiling,
    double MaxDistanceFt,
    double Ms,
    ProbePurpose Purpose = ProbePurpose.Obstructions,
    IReadOnlyList<ProbePointSample>? Samples = null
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
public sealed record RowsRequest(Region Region, FilterRequest? Filter = null, bool? IncludeFullEvidence = null);

/// <summary>Read Source's BVH through MaxDepth inclusive. Source defaults to host (0), depth to 8.</summary>
public sealed record TreeRequest(Region Region, int? Source = null, int? MaxDepth = null, bool? IncludeFullEvidence = null);

/// <summary>Count rows overlapping Box, six ordered host-internal-feet bounds, under Filter.</summary>
public sealed record CensusRequest(double[] Box, FilterRequest? Filter = null, bool? IncludeFullEvidence = null);

/// <summary>
/// Slice z0..z1 inside the declared Region in host internal feet.
/// Mode defaults to "footprints" (one merged 2D hull + box per element, capped by MaxElements default 16);
/// pass Mode="pieces" for raw triangle slivers capped by MaxPieces (default 50000).
/// </summary>
public sealed record SliceRequest(
    Region Region,
    double Z0,
    double Z1,
    FilterRequest? Filter = null,
    int? MaxPieces = null,
    string? Mode = null,
    int? MaxElements = null,
    bool? IncludeFullEvidence = null
);

/// <summary>
/// Probe one point (At), explicit Points[], or a 2D Grid in one shared SpaceWorld prepare.
/// MaxDistanceFt defaults to 200. Purpose defaults to Obstructions; RoomHeights applies architectural height-role predicates.
/// </summary>
public sealed record ProbeRequest(
    Region Region,
    double[]? At = null,
    FilterRequest? Filter = null,
    double? MaxDistanceFt = null,
    ProbePurpose? Purpose = null,
    double[][]? Points = null,
    ProbeGridRequest? Grid = null,
    bool? IncludeFullEvidence = null
);

/// <summary>Sweep a positive width/height profile in feet along at least two host-coordinate triples, with nonnegative clearance.</summary>
public sealed record SweepRequest(
    Region Region,
    double[][] Polyline,
    double WidthFt,
    double HeightFt,
    double ClearanceFt,
    FilterRequest? Filter = null,
    int? MaxWitnesses = null,
    bool? IncludeFullEvidence = null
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

/// <summary>
///     A <see cref="SliceAnswer" /> projected for Pea or the browser: either merged per-element
///     <see cref="Footprints" /> (<see cref="Mode" /> = "footprints") or raw clipped triangle
///     <see cref="Elements" /> (<see cref="Mode" /> = "pieces"). <see cref="Total" /> is total raw
///     clipped pieces found regardless of capping.
/// </summary>
public sealed record SliceCapped(
    SpatialEvidence Evidence,
    Searched Searched,
    IReadOnlyList<SliceElement> Elements,
    int Pieces,
    int Total,
    bool Truncated,
    double Ms,
    string Mode = "pieces",
    IReadOnlyList<SliceFootprint>? Footprints = null,
    int TotalElements = 0
) : IEvidenced<SpatialEvidence>;

/// <summary>One source BVH, through MaxDepth inclusive, in post-order with the root last.</summary>
public sealed record TreeAnswer(SpatialEvidence Evidence, int Source, int MaxDepth, IReadOnlyList<BvhNode> Nodes, double Ms) : IEvidenced<SpatialEvidence>;

/// <summary>One BVH node: its index, depth, leaf flag, subtree triangle count, and six host-feet bounds.</summary>
public readonly record struct BvhNode(int Index, int Depth, bool Leaf, int Triangles, float[] Box);

/// <summary>One duct endpoint pose in host internal feet: origin, optional outward normal, and straight lead-out length.</summary>
public sealed record RoutePortRequest(
    double[] Origin,
    double[]? Normal = null,
    double? LeadFt = null
);

/// <summary>Search 3D free space inside Region and certify up to MaxOptions (default 4) distinct duct routes via exact Sweep.</summary>
public sealed record SpaceRouteRequest(
    Region Region,
    RoutePortRequest From,
    RoutePortRequest To,
    double WidthFt,
    double HeightFt,
    double? ClearanceFt = null,
    bool? IsRound = null,
    double? VoxelSizeFt = null,
    int? MaxOptions = null,
    bool? Allow45 = null,
    double[][]? KeepOuts = null,
    double[][]? Waypoints = null,
    FilterRequest? Filter = null,
    bool? IncludeFullEvidence = null
);

/// <summary>One exact-Sweep-certified 3D route option returned by revit.detail.space-route.</summary>
public sealed record SpaceRouteOption(
    string Label,
    IReadOnlyList<double[]> Polyline,
    double LengthFt,
    int BendCount,
    int ElevationChanges,
    double? MinClearanceFt,
    string Verdict,
    string? ClearanceReason,
    IReadOnlyList<SweepSegment> Segments,
    double Score
);

/// <summary>Ranked 3D corridor routing options with exact triangle certification and stage timings.</summary>
public sealed record SpaceRouteAnswer(
    SpatialEvidence Evidence,
    Searched Searched,
    IReadOnlyList<SpaceRouteOption> Options,
    double GridBuildMs,
    double SearchMs,
    double CertifyMs,
    int RefinementRounds,
    int ActiveVoxels,
    double Ms
) : IEvidenced<SpatialEvidence>;
