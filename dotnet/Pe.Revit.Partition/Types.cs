using System.ComponentModel;
using NetTopologySuite.Geometries;
using Newtonsoft.Json;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;

namespace Pe.Revit.Partition;

public sealed record Enclosure(Filter Solids, Filter Ribbons) {
    public static readonly Enclosure Default = new(
        new Filter(
            [SourceKind.Host, SourceKind.RevitLink, SourceKind.IfcLink],
            ["Walls", "Generic Models", "Structural Framing", "Columns", "Doors"],
            [PrimKind.Solid, PrimKind.Mesh]),
        new Filter(
            null, null,
            [PrimKind.Curve2D],
            ["A_WALL*", "A_DOOR*", "A_GLAZ*", "A_STAR*"]));
}

public sealed record Knobs(
    double InkHalfWidthFt = 0.125,
    double CloseFt = 0.75,
    double FloorTolFt = 1.5,
    double MinHeadroomFt = 6.0,
    double MinRoomSqft = 30.0,
    double MinFeatureWidthFt = 2.5,
    double InkBackedAcceptMin = 0.5,
    // FOOTGUN: Newtonsoft supplies false for a missing constructor bool even when its optional argument defaults to true.
    [property: DefaultValue(true), JsonProperty(DefaultValueHandling = DefaultValueHandling.Populate)]
    bool FramingRails = true
) {
    public static readonly Knobs Default = new();
}

public enum Disposition { Accepted, Held, Void, Excluded }

public sealed record SharedEdge(int Other, double LengthFt, double Support);

public sealed record RoomProposal(string SourceKey, string Name, string Number, double[][] Loops) {
    public const string LockedPrefix = "locked|";

    public bool IsLocked => this.SourceKey.StartsWith(LockedPrefix, StringComparison.Ordinal);
}

public sealed record OriginalCurveEvidence(OriginalCurvesAnswer Knee, OriginalCurvesAnswer Header);

public sealed record PartitionInput(
    SliceAnswer Knee,
    SliceAnswer Header,
    double[][] ZoneLoops,
    double LevelZ,
    Knobs Knobs,
    IReadOnlyList<Resolved> Resolved,
    string EnclosureSource,
    IReadOnlyList<RoomProposal> Proposals,
    OriginalCurveEvidence? OriginalCurves = null,
    IReadOnlyList<double[]>? Rejected = null,
    IReadOnlyList<string>? Dropped = null
);

public enum FaceKind { Room, Contested, Band }

public sealed record FaceFacts(
    Polygon Shape,
    RoomProposal? Proposal,
    FaceKind Kind,
    double? BandWidthFt,
    bool OwnEdgeEmpty,
    double? FloorZ,
    double? CeilingZ,
    double? FloatingFt,
    bool Narrow,
    double Backed,
    double LabelX,
    double LabelY,
    IReadOnlyList<SharedEdge> Shared
);

public sealed record Room(
    int Index,
    Disposition Disposition,
    string? Reason,
    double[] Loop,
    double AreaSqft,
    double LabelX,
    double LabelY,
    double InkBacked,
    double? FloorZ,
    double? CeilingZ,
    IReadOnlyList<SharedEdge> Shared,
    IReadOnlyList<double[]>? Holes = null,
    RoomProposal? Proposal = null
);

public sealed record Accounting(double ZoneSqft, double Accepted, double Held, double Void, double Excluded);

public sealed record PartitionAnswer(
    SpatialEvidence Evidence,
    Searched Searched,
    Knobs Knobs,
    IReadOnlyList<Room> Rooms,
    Accounting Accounting,
    string? Hold,
    IReadOnlyList<Resolved> Resolved,
    string EnclosureSource,
    double Ms,
    Trace Trace
);

public sealed record TraceRail(double[] A, double[] B, double ThicknessFt, string Source, long ElementId, string Category, string? Layer);

public sealed record TraceSegment(double[] A, double[] B, SegKind Kind);

public sealed record TraceFace(int Index, FaceKind Kind, double? BandWidthFt, bool OwnEdgeEmpty, double? FloatingFt, bool Narrow, double Backed);

public sealed record Trace(
    IReadOnlyList<TraceRail> Rails,
    IReadOnlyList<TraceSegment> Segments,
    IReadOnlyList<Opening> Openings,
    IReadOnlyList<TraceFace> Faces
);

public sealed record PartitionRequest(
    long ZoneRegion,
    Enclosure? Enclosure = null,
    Knobs? Knobs = null,
    double[][]? Loops = null,
    long? View = null
);

public sealed class PartitionException(string message) : Exception(message);

public static class Reasons {
    public const string NoEnclosure = "no-enclosure";
    public const string Unbacked = "unbacked";
    public const string ZoneEdgeOnly = "zone-edge-only";
    public const string NoFloor = "no-floor";
    public const string NoCeiling = "no-ceiling";
    public const string LowHeadroom = "low-headroom";
    public const string TooSmall = "too-small";
    public const string TooSmallFloating = "too-small-floating-edge";
    public const string TooSmallTiny = "too-small-under-6sf";
    public const string TooNarrow = "too-narrow";
    public const string Wall = "wall";
    public const string NativeOverlap = "native-overlap";
    public const string UnbuildableLoop = "unbuildable-loop";
    public const string Rejected = "rejected";
}
