namespace Pe.Shared.RevitData.Space;

/// <summary>Point and signed unit axis in host feet. Only the named subject's outward contact
/// face at this point can be exempt from the end clearance. Quantized contact is advisory.</summary>
public sealed record RoutePort(double[] Point, double[] Direction, double LeadFt, SubjectExclusion? Connection = null);

/// <summary>Orthogonal route in host internal feet. Bounds are [minX,minY,minZ,maxX,maxY,maxZ].
/// Waypoints are exact, ordered centreline points. CheckPolyline requests verification of an
/// entire edited path instead of a search. Every request acquires a fresh corridor.</summary>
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

/// <summary>A proposal and the first obstruction or uncertainty found on it.
/// Index is zero-based, naming the segment or the vertex for a bend.</summary>
public sealed record RouteOption(double[][] Polyline, double LengthFt, string? Reason,
    int? Index, SubjectExclusion? Obstacle, int? KeepOutIndex) {
    public string Verdict => this.Reason is null ? "CLEAR" : "UNKNOWN";
}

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
) : IEvidenced<SpatialEvidence>;
