using System.Runtime.Serialization;

namespace Pe.Shared.RevitData.Space;

public sealed record RoutePort(double[] Point, double[] Direction, double LeadFt, SubjectExclusion? Connection = null,
    int? ConnectionKeepOut = null);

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

public enum RouteVerdict {
    [EnumMember(Value = "UNKNOWN")] Unknown,
    [EnumMember(Value = "BLOCKED")] Blocked,
    [EnumMember(Value = "CLEAR")] Clear
}

public sealed record RouteOption(double[][] Polyline, double LengthFt, RouteVerdict Verdict,
    string? Reason, int? Index, SubjectExclusion? Obstacle, int? KeepOutIndex,
    [property: Newtonsoft.Json.JsonProperty(NullValueHandling = Newtonsoft.Json.NullValueHandling.Ignore)] string? ObstacleProposal = null);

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
