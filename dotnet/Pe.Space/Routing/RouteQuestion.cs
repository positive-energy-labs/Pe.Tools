namespace Pe.Space.Routing;

// Engine-local route records. The op wire contract (Pe.Shared.RevitData/Space/RouteContracts.cs) is
// owned by the Revit adapter slice; it maps onto these and never decides clearance itself.

/// <summary>Point and signed unit axis in host feet. Only the named subject's outward contact
/// face at this point can be exempt from the end clearance. Quantized contact is advisory.</summary>
public sealed record RoutePort(double[] Point, double[] Direction, double LeadFt, SubjectExclusion? Connection = null);

/// <summary>Orthogonal route in host internal feet. Bounds are [minX,minY,minZ,maxX,maxY,maxZ].
/// Waypoints are exact, ordered centreline points. CheckPolyline requests verification of an
/// entire edited path instead of a search. Width starts horizontal and follows the bends
/// without roll. A vertical start reserves the larger dimension on both axes throughout.
/// The router answers on whatever acquisition the caller hands it; that acquisition's
/// evidence, not a fresh read per call, is what every verdict is stamped with.</summary>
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
public enum RouteVerdict { Unknown, Blocked, Clear }

/// <summary>A proposal and the first obstruction or uncertainty found on it.
/// Index is zero-based, naming the segment or the vertex for a bend.</summary>
public sealed record RouteOption(double[][] Polyline, double LengthFt, RouteVerdict Verdict,
    string? Reason, int? Index, SubjectExclusion? Obstacle, int? KeepOutIndex);

/// <summary>Only Certified paths cleared the specified sweep and bend envelopes on this observation.
/// Recheck any edit, including changes to the document, before using a path.</summary>
public sealed record RouteAnswer(
    SpatialEvidence Evidence,
    IReadOnlyList<RouteOption> Certified,
    IReadOnlyList<RouteOption> Advisory,
    string? Refusal,
    double AcquisitionMs,
    double SearchMs,
    double VerificationMs,
    double TotalMs
);
