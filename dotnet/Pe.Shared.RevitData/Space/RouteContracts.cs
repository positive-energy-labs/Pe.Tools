using System.ComponentModel;
using System.Runtime.Serialization;

namespace Pe.Shared.RevitData.Space;

[Description("One end of a route: where it starts and which way it leaves.")]
public sealed record RoutePort(
    [property: Description("[x, y, z] in host internal feet.")] double[] Point,
    [property: Description("The way the run leaves this end: a signed unit axis, one of [1,0,0], [-1,0,0], [0,1,0], [0,-1,0], [0,0,1], [0,0,-1].")] double[] Direction,
    [property: Description("Straight length in feet before the first turn. Must be positive.")] double LeadFt,
    [property: Description("The placed element this end connects to, so it is not treated as an obstacle. Not with connectionKeepOut.")] SubjectExclusion? Connection = null,
    [property: Description("Index into keepOuts of the planned box this end leaves from. Not with connection.")] int? ConnectionKeepOut = null);

[Description("Find up to five clear paths for a rectangular run between two ends inside a corridor box. Answers \"can you find a way around it\" and \"give me a couple of options\". certified holds the options whose verdict is CLEAR; advisory holds blocked or unknown ones with the reason and the obstacle, and is never an answer that the run fits.")]
public sealed record RouteRequest(
    [property: Description("The search volume, [minX, minY, minZ, maxX, maxY, maxZ] in host internal feet. Both ends lie inside it. Keep it tight: everything in it is read from the model.")] double[] Corridor,
    RoutePort From,
    RoutePort To,
    [property: Description("Outside width in feet.")] double WidthFt,
    [property: Description("Outside height in feet.")] double HeightFt,
    [property: Description("Required gap around the run in feet.")] double ClearanceFt,
    [property: Description("Search grid size in feet. 0.25 is a good start; smaller finds tighter paths and takes longer.")] double CellFt,
    [property: Description("How many options to return, 1 to 5.")] int MaxOptions,
    [property: Description("Boxes the route must stay out of, each [minX, minY, minZ, maxX, maxY, maxZ]. At most 512.")] double[][]? KeepOuts = null,
    [property: Description("Points the route must pass through in order, each [x, y, z]. At most 16.")] double[][]? Waypoints = null,
    [property: Description("A hand-edited path to check instead of searching, 2 to 256 [x, y, z] points.")] double[][]? CheckPolyline = null
);

[Description("CLEAR: the path was rechecked against what was read and fits. BLOCKED: something is in the way; obstacle names it. UNKNOWN: part of the corridor could not be read, so this is not an answer that it fits.")]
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
