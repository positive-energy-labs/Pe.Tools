using System.ComponentModel;
using System.Runtime.Serialization;

namespace Pe.Shared.RevitData.Takeoffs;

public enum Beyond {
    [EnumMember(Value = "unresolved")] Unresolved,
    [EnumMember(Value = "outdoors")] Outdoors,
    [EnumMember(Value = "region")] Region,
    [EnumMember(Value = "enclosed")] Enclosed,
    [Description("Earth under a floor. A face never answers this: a buried wall answers outdoors or unresolved, with GroundFt."), EnumMember(Value = "ground")] Ground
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
    int Source, string Name, long? LinkInstanceId,
    [property: Description("Turn of the link in the host plan, counterclockwise. 0 for the host itself.")] double LinkRotationDegrees,
    [property: Description("The source's own angle between project north and true north, as Revit stores it. Use PlanUpAzimuthDegrees, which already includes it and the link's turn.")] double ProjectAngleDegrees,
    double PlanUpAzimuthDegrees,
    string SiteName, string Address, double LatitudeDegrees, double LongitudeDegrees, bool LooksDefault,
    [property: Description("Total length of this source's modelled walls, inside and outside. It shows which source is the building.")] double WallFeet);

public sealed record EnvelopeView(
    string View, string Name, [property: Description("Height of the view's level in host model feet.")] double FloorZ, EnvelopeRegionSource RegionSource, IReadOnlyList<string> Problems);

public sealed record EnvelopeRegion(
    string Id, string View, string Name, double Sqft, IReadOnlyList<IReadOnlyList<double[]>> Loops,
    [property: Description("Source number of the EnvelopeFrame its directions use. Null when no wall was found around it.")] int? Frame,
    EnvelopeCeiling? Ceiling, IReadOnlyList<EnvelopeCover> Above, IReadOnlyList<EnvelopeCover> Below, IReadOnlyList<EnvelopeFace> Faces);

[Description("Heights above the view's level, from Share of the region's sample points. The rest had nothing overhead.")]
public sealed record EnvelopeCeiling(double LowestFt, double AverageFt, double HighestFt,
    [property: Description("0 to 1.")] double Share);

[Description("What lies past the ceiling or floor over a share of the region, 0 to 1. GapFt is the average clear height between that ceiling or floor and the next surface past it. Null when there is no next surface, or when a region lies there.")]
public sealed record EnvelopeCover(Beyond Beyond, string? Region, double Share, double? GapFt, IReadOnlyList<string> Types);

[Description("One straight run of a region's edge. Beyond describes the air outside it at 4 ft above the floor and never answers ground. Where GroundFt is above 0 the wall is buried up to that height: split it there into a below-grade and an above-grade part.")]
public sealed record EnvelopeFace(
    string Id, double[] From, double[] To, double LengthFt, double? AzimuthDegrees, Beyond Beyond, string? Region,
    [property: Description("Top of the modelled ground 3 ft outside an outdoors or unresolved face, measured from the view's level. Above 0 the wall is buried to that height, below 0 the ground is under the floor. Null for other faces and when the model has no ground there.")] double? GroundFt,
    IReadOnlyList<EnvelopeRun> Walls);

public sealed record EnvelopeRun(string Type, double LengthFt);

public sealed record EnvelopeOpening(
    string Id, int Source, long ElementId, OpeningKind Kind, string Type, string? WallType,
    IReadOnlyList<EnvelopeOpeningRegion> Regions, Beyond Beyond,
    double WidthFt, double HeightFt,
    [property: Description("Area to use for this opening. Doors inside a glass unit are cut out of it and listed as their own openings, so it can be less than width times height.")] double AreaSqft,
    [property: Description("type: the family's Width and Height. shape: the drawn solid, trim included. unit: the outline of touching glass panels and their frame.")] string SizeFrom,
    [property: Description("Bottom of the opening above the region's level.")] double? SillFt,
    double? AzimuthDegrees, [property: Description("0 is flat, facing up. 90 is vertical.")] double? TiltDegrees,
    [property: Description("What the direction was read from: host-wall, wall-beside, own-shape or glass-plane.")] string DirectionFrom,
    [property: Description("How far unbroken cover reaches out from the wall face, up to 30. 0 means none. Null when the opening is a skylight or not outdoors.")] double? OverhangDepthFt,
    [property: Description("Height of that cover above the top of the opening. Slightly below 0 when the cover drops past the top. Null without cover.")] double? OverhangAboveFt,
    [property: Description("One face of glass measured from materials. Null when no glass material was found.")] double? GlassSqft,
    double[] Centre, IReadOnlyList<string> Unresolved,
    [property: Description("UniqueIds of every door, window and curtain panel element this opening was made from.")] IReadOnlyList<string> Elements);

[Description("A region just inside the opening, with the share of the opening's width in front of it, 0 to 1. Face is null when no face of the region lies along the opening.")]
public sealed record EnvelopeOpeningRegion(string Region, double Share, string? Face);

[Description("A construction type in use. Ratings are only values a person or manufacturer put on the type; Revit's own analytic defaults are left out.")]
public sealed record EnvelopeType(
    string Id, int Source, string Category, string Family, string Name, IReadOnlyList<EnvelopeLayer> Layers, IReadOnlyList<EnvelopeRating> Ratings);

public sealed record EnvelopeLayer(string Function, double ThicknessInches, string Material);

[Description("Kind is 'u' or 'shgc'. U is in Btu/(h ft2 F) when the parameter has Revit's heat transfer unit; a plain number or text parameter is given as typed, so check From. SHGC is a fraction, 0 to 1.")]
public sealed record EnvelopeRating(string Kind, double Value, string From);

public sealed record EnvelopeElement(int Source, string Id, long ElementId, string Type);

public sealed record EnvelopeLeftOut(int Source, string Id, long ElementId, string Type, string Reason);

[Description("An element left out of Openings because opening Repeats, by its Id in the same source, already covers the same place.")]
public sealed record EnvelopeRepeat(int Source, string Id, long ElementId, string Type, string Repeats);

public sealed record EnvelopePanels(string Type, int Count);

public sealed record EnvelopeCoverage(
    IReadOnlyList<string> UnreadLinks, int UnreadElements, int SkippedDemolishedOrOptional,
    [property: Description("Every door, window and curtain panel element found around the building. Each is in exactly one of: an opening's Elements, OpeningsRepeated, OpeningsBetweenRegions, OpeningsElsewhere, OpeningsNotRead or PanelsWithoutGlass.")] int OpeningElements,
    [property: Description("Modelled twice, so left out: adding up Openings counts each place once.")] IReadOnlyList<EnvelopeRepeat> OpeningsRepeated,
    [property: Description("Left out of the openings because a region lies on both sides.")] IReadOnlyList<EnvelopeElement> OpeningsBetweenRegions,
    [property: Description("Left out because no region is inside it and it is far from every region, too high or low for one, or not proven to face outdoors. Each names which. A real outside door can be here when its room has no region or it opens onto a covered porch.")] IReadOnlyList<EnvelopeLeftOut> OpeningsElsewhere,
    [property: Description("Left out because the model gives no shape to read, or the element is demolished or in an option that is not used. Check these by hand: a real outside door can be here.")] IReadOnlyList<EnvelopeLeftOut> OpeningsNotRead,
    [property: Description("Curtain panels with a shape but no glass, by type. They stand as wall when faces and openings are read, or as roof when a roof holds them.")] IReadOnlyList<EnvelopePanels> PanelsWithoutGlass,
    double WidthFt, double DepthFt, int Elements, int Triangles, double Ms);
