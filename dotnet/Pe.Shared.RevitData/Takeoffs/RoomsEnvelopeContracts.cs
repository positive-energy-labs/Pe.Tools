using System.ComponentModel;
using System.Runtime.Serialization;

namespace Pe.Shared.RevitData.Takeoffs;

public enum Beyond {
    [EnumMember(Value = "unresolved")] Unresolved,
    [EnumMember(Value = "outdoors")] Outdoors,
    [EnumMember(Value = "region")] Region,
    [EnumMember(Value = "enclosed")] Enclosed,
    [EnumMember(Value = "ground")] Ground
}

public enum EnvelopeRegionSource {
    [EnumMember(Value = "none")] None,
    [EnumMember(Value = "room-regions")] RoomRegions,
    [EnumMember(Value = "drawn-regions")] DrawnRegions,
    [EnumMember(Value = "architect-rooms")] ArchitectRooms
}

public enum OpeningKind {
    [EnumMember(Value = "unresolved")] Unresolved,
    [EnumMember(Value = "window")] Window,
    [EnumMember(Value = "glass-door")] GlassDoor,
    [EnumMember(Value = "opaque-door")] OpaqueDoor,
    [EnumMember(Value = "skylight")] Skylight
}

public sealed record RoomsEnvelopeRequest(
    [property: Description("UniqueIds of the plan views to read. Give every storey of the house: rooms above and below are matched only among these views.")] List<string> Views);

public sealed record RoomsEnvelopeResponse(Reading Reading, RoomsEnvelopeData Envelope);

[Description("Plan coordinates are host model feet. Azimuths are degrees clockwise from true north and point out of the room.")]
public sealed record RoomsEnvelopeData(
    IReadOnlyList<EnvelopeFrame> Frames,
    IReadOnlyList<EnvelopeView> Views,
    IReadOnlyList<EnvelopeRegion> Regions,
    IReadOnlyList<EnvelopeOpening> Openings,
    IReadOnlyList<EnvelopeType> Types,
    EnvelopeCoverage Coverage);

[Description("How one source model sits against true north. PlanUpAzimuthDegrees is the true direction of the host's plan-up as this source states it. LooksDefault means the site was probably never set, so confirm north against a site plan.")]
public sealed record EnvelopeFrame(
    int Source, string Name, long? LinkInstanceId, double LinkRotationDegrees, double ProjectAngleDegrees, double PlanUpAzimuthDegrees,
    string SiteName, string Address, double LatitudeDegrees, double LongitudeDegrees, bool LooksDefault, double WallFeet);

public sealed record EnvelopeView(
    string View, string Name, double FloorZ, EnvelopeRegionSource RegionSource, IReadOnlyList<string> Problems);

public sealed record EnvelopeRegion(
    string Id, string View, string Name, double Sqft, IReadOnlyList<IReadOnlyList<double[]>> Loops, int? Frame,
    EnvelopeCeiling? Ceiling, IReadOnlyList<EnvelopeCover> Above, IReadOnlyList<EnvelopeCover> Below, IReadOnlyList<EnvelopeFace> Faces);

[Description("Heights above the view's level, from Share of the region's sample points. The rest had nothing overhead.")]
public sealed record EnvelopeCeiling(double LowestFt, double AverageFt, double HighestFt, double Share);

[Description("What lies past the ceiling or floor over a share of the region. GapFt is the average clear space behind an enclosed share.")]
public sealed record EnvelopeCover(Beyond Beyond, string? Region, double Share, double? GapFt, IReadOnlyList<string> Types);

public sealed record EnvelopeFace(
    string Id, double[] From, double[] To, double LengthFt, double? AzimuthDegrees, Beyond Beyond, string? Region,
    [property: Description("Modelled ground outside this face, above the view's level. Null when the model has no ground there.")] double? GroundFt,
    IReadOnlyList<EnvelopeRun> Walls);

public sealed record EnvelopeRun(string Type, double LengthFt);

public sealed record EnvelopeOpening(
    string Id, int Source, long ElementId, OpeningKind Kind, string Type, string? WallType,
    IReadOnlyList<EnvelopeOpeningRegion> Regions, Beyond Beyond,
    double WidthFt, double HeightFt, double AreaSqft,
    [property: Description("type: the family's Width and Height. shape: the drawn solid, trim included. unit: the outline of touching glass panels and their frame.")] string SizeFrom,
    [property: Description("Bottom of the opening above the region's level.")] double? SillFt,
    double? AzimuthDegrees, double? TiltDegrees,
    [property: Description("What the direction was read from: host-wall, wall-beside, own-shape or glass-plane.")] string DirectionFrom,
    double? OverhangDepthFt, double? OverhangAboveFt,
    [property: Description("One face of glass measured from materials. Null when no glass material was found.")] double? GlassSqft,
    double[] Centre, IReadOnlyList<string> Unresolved,
    [property: Description("UniqueIds of every door, window and curtain panel element this opening was made from.")] IReadOnlyList<string> Elements);

public sealed record EnvelopeOpeningRegion(string Region, double Share, string? Face);

[Description("A construction type in use. Ratings are only values a person or manufacturer put on the type; Revit's own analytic defaults are left out.")]
public sealed record EnvelopeType(
    string Id, int Source, string Category, string Family, string Name, IReadOnlyList<EnvelopeLayer> Layers, IReadOnlyList<EnvelopeRating> Ratings);

public sealed record EnvelopeLayer(string Function, double ThicknessInches, string Material);

public sealed record EnvelopeRating(string Kind, double Value, string From);

public sealed record EnvelopeElement(int Source, string Id, long ElementId, string Type);

public sealed record EnvelopeUnread(int Source, string Id, long ElementId, string Type, string Reason);

public sealed record EnvelopePanels(string Type, int Count);

public sealed record EnvelopeCoverage(
    IReadOnlyList<string> UnreadLinks, int UnreadElements, int SkippedDemolishedOrOptional,
    [property: Description("Every door, window and curtain panel element found around the building. Each is in exactly one of: an opening's Elements, OpeningsBetweenRegions, OpeningsElsewhere, OpeningsNotRead or PanelsWithoutGlass.")] int OpeningElements,
    [property: Description("Left out of the openings because a region lies on both sides.")] IReadOnlyList<EnvelopeElement> OpeningsBetweenRegions,
    [property: Description("Left out because no region is near and outdoors is not on the other side.")] IReadOnlyList<EnvelopeElement> OpeningsElsewhere,
    [property: Description("Left out because the model gives no shape to read, or the element is demolished or in an option that is not used. Check these by hand: a real outside door can be here.")] IReadOnlyList<EnvelopeUnread> OpeningsNotRead,
    [property: Description("Curtain panels with no glass, read as wall.")] IReadOnlyList<EnvelopePanels> PanelsWithoutGlass,
    double WidthFt, double DepthFt, int Elements, int Triangles, double Ms);
