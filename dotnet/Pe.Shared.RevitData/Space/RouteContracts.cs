using System.Runtime.Serialization;

namespace Pe.Shared.RevitData.Space;

/// <summary>Point and signed unit axis in host feet. Only the named subject's outward contact
/// face at this point can be exempt from the end clearance. Quantized contact is advisory.
/// ConnectionKeepOut names instead a keep-out that stands for a planned body the port leaves,
/// such as an undrafted trunk under its branch; the same exact outward-face contact applies.</summary>
public sealed record RoutePort(double[] Point, double[] Direction, double LeadFt, SubjectExclusion? Connection = null,
    int? ConnectionKeepOut = null);

/// <summary>Orthogonal route in host internal feet. Bounds are [minX,minY,minZ,maxX,maxY,maxZ].
/// Waypoints are exact, ordered centreline points. CheckPolyline requests verification of an
/// entire edited path instead of a search. Width starts horizontal and follows the bends
/// without roll. A vertical start reserves the larger dimension on both axes throughout.
/// Answers reuse a covering shared acquisition for the same opening, revision, sources and
/// placements when valid, and acquire missing reach honestly; every verdict is stamped with
/// the exact evidence of the acquisition used. Every acquired element is an obstacle: no wire
/// request can name a real element as the route's own.</summary>
public sealed record RouteRequest(
    double[] Corridor,
    RoutePort From,
    RoutePort To,
    double WidthFt,
    double HeightFt,
    double ClearanceFt,
    double CellFt,
    int MaxOptions,
    double[][]? KeepOuts = null,
    double[][]? Waypoints = null,
    double[][]? CheckPolyline = null
);

/// <summary>BLOCKED: the reserved envelope meets a keep-out, the route itself, or an obstacle's bounding box; not proof of physical contact.
/// UNKNOWN includes a gap smaller than the coordinate precision, missing coverage or a stale observation.</summary>
public enum RouteVerdict {
    [EnumMember(Value = "UNKNOWN")] Unknown,
    [EnumMember(Value = "BLOCKED")] Blocked,
    [EnumMember(Value = "CLEAR")] Clear
}

/// <summary>A proposal and the first obstruction or uncertainty found on it.
/// Index is zero-based, naming the segment or the vertex for a bend. ObstacleProposal names the proposed edit
/// whose geometry the obstacle is; an added shape's Obstacle has an empty UniqueId.</summary>
public sealed record RouteOption(double[][] Polyline, double LengthFt, RouteVerdict Verdict,
    string? Reason, int? Index, SubjectExclusion? Obstacle, int? KeepOutIndex,
    [property: Newtonsoft.Json.JsonProperty(NullValueHandling = Newtonsoft.Json.NullValueHandling.Ignore)] string? ObstacleProposal = null);

/// <summary>Only Certified paths cleared the specified sweep and bend envelopes on this observation.
/// Recheck any edit, including changes to the document, before using a path. When the search is boxed in
/// and finds no candidate, the lone Advisory option is an obstacle-blind diagnostic proposal that the same
/// verification still judged, not a searched candidate that was rejected.</summary>
public sealed record RouteAnswer(
    SpatialEvidence Evidence,
    IReadOnlyList<RouteOption> Certified,
    IReadOnlyList<RouteOption> Advisory,
    string? Refusal,
    double AcquisitionMs,
    double SearchMs,
    double VerificationMs,
    double TotalMs
) : IEvidenced<SpatialEvidence>;
