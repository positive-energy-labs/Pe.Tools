using System.ComponentModel;
using Newtonsoft.Json;
using Newtonsoft.Json.Converters;
using Newtonsoft.Json.Linq;
using System.Globalization;
using System.Text.RegularExpressions;

namespace Pe.Shared.RevitData.Families;

[Description(
    "Portable authored truth for one family — the ONE portable profile schema (`family.json`).\n" +
    "No ElementIds, no Revit API objects, no recovery metadata; capture reconstructs it from the document\n" +
    "by NAME. Every section is a Revit element class or a Revit element property.\n            ")]
[JsonObject(MemberSerialization.OptIn)]
public sealed class FamilyModel {
    [JsonProperty("family", Required = Required.Always)]
    public FamilyModelHeader Family { get; init; } = new();

    [Description("Exact Revit parameter name → declaration. Family and shared parameters share this map (`shared: true`).")]
    [JsonProperty("parameters")]
    public Dictionary<string, FamilyModelParameter> Parameters { get; init; } = new(StringComparer.Ordinal);

    [Description(
        "The family's built-in family parameters, by exact Revit name, in the order Revit reports them.\n" +
        "The engine never creates or deletes one — the template owns them — but a formula may name one\n" +
        "(`Length` on a line-based family, `Width` on a door), so the document must declare the vocabulary\n" +
        "its own formulas resolve against. Capture censuses the document; an author lists only what a\n" +
        "formula names. An unlisted name in a formula stays a `formula-unknown-name` refusal.\n            ")]
    [JsonProperty("builtIns")]
    public List<string> BuiltIns { get; init; } = [];

    [Description(
        "Family type name → (exact parameter name → per-type value). Per-type OBJECTS: empty and uniform\n" +
        "types stay visible. The first in document order is the preview type. A canonical `family.json`\n" +
        "carries no deletion tombstones; patch semantics belong to FamilyPatch.\n            ")]
    [JsonProperty("types")]
    public Dictionary<string, Dictionary<string, PortableValue>> Types { get; init; } = new(StringComparer.Ordinal);

    [Description("Levels and template-shipped planes the document references, declared by name and normal.")]
    [JsonProperty("datums")]
    public Dictionary<string, FamilyModelDatum> Datums { get; init; } = new(StringComparer.Ordinal);

    [Description("Author-created `ReferencePlane`s keyed by Name.")]
    [JsonProperty("refPlanes")]
    public Dictionary<string, FamilyModelRefPlane> RefPlanes { get; init; } = new(StringComparer.Ordinal);

    [JsonProperty("refLines")]
    public Dictionary<string, FamilyModelRefLine> RefLines { get; init; } = new(StringComparer.Ordinal);

    [JsonProperty("dimensions")]
    public Dictionary<string, FamilyModelDim> Dimensions { get; init; } = new(StringComparer.Ordinal);

    [JsonProperty("forms")]
    public Dictionary<string, FamilyModelForm> Forms { get; init; } = new(StringComparer.Ordinal);

    [JsonProperty("nested")]
    public Dictionary<string, FamilyModelNested> Nested { get; init; } = new(StringComparer.Ordinal);

    [JsonProperty("arrays")]
    public Dictionary<string, FamilyModelArray> Arrays { get; init; } = new(StringComparer.Ordinal);

    [JsonProperty("connectors")]
    public Dictionary<string, FamilyModelConnector> Connectors { get; init; } = new(StringComparer.Ordinal);

    [JsonProperty("details")]
    public Dictionary<string, FamilyModelDetail> Details { get; init; } = new(StringComparer.Ordinal);

    [JsonProperty("settings", NullValueHandling = NullValueHandling.Ignore)]
    public FamilyModelSettings? Settings { get; init; }

    [Description("Embedded Revit size tables keyed by exact table name; the value is the Revit CSV verbatim.")]
    [JsonProperty("lookupTables")]
    public Dictionary<string, FamilyModelLookupTable> LookupTables { get; init; } = new(StringComparer.Ordinal);

    [JsonProperty("roomCalculationPoint", NullValueHandling = NullValueHandling.Ignore)]
    public FamilyModelRoomCalculationPoint? RoomCalculationPoint { get; init; }

    [Description(
        "Section JSON name → how much of it capture read. Emitted by capture only; an authored document\n" +
        "leaves it empty, which means \"authored, fully stated\". A section absent here after capture is\nNotRead.\n            ")]
    [JsonProperty("coverage")]
    public Dictionary<string, CoverageState> Coverage { get; init; } = new(StringComparer.Ordinal);

    [JsonProperty("unmodeled")]
    public List<FamilyModelUnmodeledFact> Unmodeled { get; init; } = [];

    [JsonIgnore]
    public List<Pe.Shared.RevitData.RevitDataIssue> CaptureIssues { get; init; } = [];

    public static readonly string[] SectionNames = [
        "parameters", "types", "datums", "refPlanes", "refLines", "dimensions", "forms", "nested", "arrays",
        "connectors", "details", "settings", "lookupTables", "roomCalculationPoint"
    ];
}

[JsonConverter(typeof(StringEnumConverter))]
public enum CoverageState { Read, Partial, NotRead }


[JsonObject(MemberSerialization.OptIn)]
public sealed class FamilyModelHeader {
    [JsonProperty("name", Required = Required.Always)]
    public string Name { get; init; } = string.Empty;

    [Description("The family category as a closed token; the English Revit label (`Generic Models`) is accepted on input.")]
    [JsonProperty("category", Required = Required.Always)]
    public FamilyCategory Category { get; init; }

    [Description("Stock template display name, e.g. `Generic Model`, `Plumbing Fixture wall based`. Resolved against the installed template table at lowering.")]
    [JsonProperty("template", Required = Required.Always)]
    public string Template { get; init; } = string.Empty;

    [Description("Mirrors `Autodesk.Revit.DB.FamilyPlacementType` by name. Never collapsed (c-revit §3 flagged the loss).")]
    [JsonProperty("placement", Required = Required.Always)]
    public FamilyModelPlacement Placement { get; init; }
}

[Description("Mirrors `Autodesk.Revit.DB.FamilyPlacementType` by name, verified against the Revit 2025 API.")]
[JsonConverter(typeof(FamilyModelPlacementConverter))]
public enum FamilyModelPlacement {
    OneLevelBased, OneLevelBasedHosted, TwoLevelsBased, ViewBased, WorkPlaneBased, CurveBased,
    CurveBasedDetail, CurveDrivenStructural, Adaptive
}

public sealed class FamilyModelPlacementConverter : JsonConverter<FamilyModelPlacement> {
    private static readonly Dictionary<string, FamilyModelPlacement> Aliases = new(StringComparer.OrdinalIgnoreCase) {
        ["Unhosted"] = FamilyModelPlacement.OneLevelBased,
        ["FaceHosted"] = FamilyModelPlacement.WorkPlaneBased,
        ["WallHosted"] = FamilyModelPlacement.OneLevelBasedHosted
    };

    public override FamilyModelPlacement ReadJson(JsonReader reader, Type objectType, FamilyModelPlacement existingValue, bool hasExistingValue, JsonSerializer serializer) {
        if (reader.TokenType == JsonToken.String) {
            var text = (string)reader.Value!;
            if (Aliases.TryGetValue(text, out var alias) || LenientEnumConverter<FamilyModelPlacement>.TryParse(text, out alias)) return alias;
        }
        throw new JsonSerializationException($"'{reader.Value}' is not a FamilyModelPlacement at {reader.Path}.");
    }

    public override void WriteJson(JsonWriter writer, FamilyModelPlacement value, JsonSerializer serializer) => writer.WriteValue(value.ToString());
}

[Description(
    "Family categories the templates in the corpus carry, as tokens. Adding a member is the only way to\n" +
    "admit a category. Input accepts the token or the English Revit label (spaces and punctuation ignored).\n            ")]
[JsonConverter(typeof(LenientEnumConverter<FamilyCategory>))]
public enum FamilyCategory {
    GenericModels, AirTerminals, MechanicalEquipment, ElectricalEquipment, ElectricalFixtures, LightingFixtures,
    PlumbingFixtures, PipeAccessories, PipeFittings, DuctAccessories, DuctFittings, Sprinklers, Furniture, Casework,
    SpecialtyEquipment, DataDevices, FireAlarmDevices, CommunicationDevices, SecurityDevices, NurseCallDevices,
    TelephoneDevices, DetailItems, GenericAnnotations
}


[Description(
    "One family-scoped parameter. Shared = true means a shared parameter: its name resolves\n" +
    "to a shared-parameter definition that owns data type and tooltip, so those two slots are FORBIDDEN on\n" +
    "it (`shared-owns-datatype`). A family parameter MUST carry DataType (critic F18: the\n" +
    "corpus has 35 nulls, and every type-dependent rule rests on it). Value XOR formula.\n            ")]
[JsonObject(MemberSerialization.OptIn)]
public sealed class FamilyModelParameter {
    [JsonProperty("shared", NullValueHandling = NullValueHandling.Ignore)]
    public bool? Shared { get; init; }

    [JsonProperty("sharedGuid", NullValueHandling = NullValueHandling.Ignore)]
    public Guid? SharedGuid { get; init; }

    [Description("Exact native shared spec id. Together with sharedGuid this embeds an offline definition.")]
    [JsonProperty("sharedSpecId", NullValueHandling = NullValueHandling.Ignore)]
    public string? SharedSpecId { get; init; }

    [JsonProperty("sharedVisible", NullValueHandling = NullValueHandling.Ignore)]
    public bool? SharedVisible { get; init; }

    [JsonProperty("sharedUserModifiable", NullValueHandling = NullValueHandling.Ignore)]
    public bool? SharedUserModifiable { get; init; }

    [JsonProperty("dataType", NullValueHandling = NullValueHandling.Ignore)]
    public DataType? DataType { get; init; }

    [Description("The one parameter grouping contract; no UI may add a second.")]
    [JsonProperty("propertiesGroup", NullValueHandling = NullValueHandling.Ignore)]
    public string? PropertiesGroup { get; init; }

    [JsonProperty("isInstance", NullValueHandling = NullValueHandling.Ignore)]
    public bool? IsInstance { get; init; }

    [JsonProperty("tooltip", NullValueHandling = NullValueHandling.Ignore)]
    public string? Tooltip { get; init; }

    [Description("Uniform value across types. A literal in the unit grammar, a number, `Yes`/`No`, or text; never `param:`.")]
    [JsonProperty("value", NullValueHandling = NullValueHandling.Ignore)]
    public PortableValue? Value { get; init; }

    [Description("Revit formula text. Name tokens are resolved against Parameters.")]
    [JsonProperty("formula", NullValueHandling = NullValueHandling.Ignore)]
    public string? Formula { get; init; }

    [Description(
        "Explicit source candidates, ranked by populated type count with authored-order ties. Existing\n" +
        "destination wins. Transfer references before removing user-defined sources, even when source values differ.\n            ")]
    [JsonProperty("wasNamed", NullValueHandling = NullValueHandling.Ignore)]
    public List<string>? WasNamed { get; init; }

    [Description("For an existing destination only, fill blank cells from ranked wasNamed sources. Explicit values always win.")]
    [JsonProperty("fillBlanksFromSources", NullValueHandling = NullValueHandling.Ignore)]
    public bool? FillBlanksFromSources { get; init; }

    [Description("How each source value is carried into this destination; omitted means CoerceByStorageType.")]
    [JsonProperty("mappingStrategy", NullValueHandling = NullValueHandling.Ignore)]
    public MappingStrategy? MappingStrategy { get; init; }

    [Description(
        "The unit a bare source number (Number, Integer, or text naming no unit) is written in, e.g. `Btu/h`, `in`, `V`: such a value\n" +
        "converts into this measured destination through it. Never the project's display units. One of MappingUnits for the\ndestination spec.\n            ")]
    [JsonProperty("mappingUnit", NullValueHandling = NullValueHandling.Ignore)]
    public string? MappingUnit { get; init; }

    [Description("Exact source string values treated as missing for this mapping; other mappings retain normal coercion.")]
    [JsonProperty("sourceValuesTreatedAsMissing", NullValueHandling = NullValueHandling.Ignore)]
    public List<string>? SourceValuesTreatedAsMissing { get; init; }
}

[Description(
    "Closed data-type token set, one member per `SpecTypeId` family (critic F17/F18, VERDICTS-R2). The\n" +
    "document carries the TOKEN. On input DataTypeConverter also accepts the Revit UI label\n" +
    "(`Length (Common)`, `Yes/No`) and the forge id (`autodesk.spec.aec:length-2.0.1`) and normalizes\n" +
    "them; capture emits the token. The forge-id stems are LORE until the per-year alias table is\n" +
    "generated from `RevitLabelCatalog`; an unknown spelling is a parse error naming the legal tokens.\n            ")]
[JsonConverter(typeof(DataTypeConverter))]
public enum DataType {
    Length, Area, Volume, Angle, Integer, Number, YesNo, Text, Url, Material, MultilineText,
    ElectricalPotential, Current, ApparentPower, Wattage, NumberOfPoles, AirFlow, Pressure, Temperature,
    PipingFlow, PipeSize, DuctSize, HvacVelocity, Slope, Currency, LoadClassification
}

public static class DataTypes {
    public static DataType Measure(this DataType dt) => dt is DataType.PipeSize or DataType.DuctSize ? DataType.Length : dt;
}


[Description(
    "One level or template-shipped plane the document refers to, e.g. `Ref. Level` (a Level),\n" +
    "`Center (Left/Right)`, `Center (Front/Back)`, `Back` on wall templates. Declared, never assumed.\n" +
    "Carries no seed: the template owns its position.\n            ")]
[JsonObject(MemberSerialization.OptIn)]
public sealed class FamilyModelDatum {
    [Description(
        "RULING (kaitpw, 2026-09-06): a datum normal is an UNSIGNED axis token, `X`, `Y`, or `Z`.\n" +
        "Revit stores a signed normal for a template plane, and the stored sign varies. The\n" +
        "`Center (Front/Back)` plane reads `MinusY` in both real families, and the fixtures declared it\n" +
        "`PlusY`. Neither spelling is more true than the other.\n" +
        "A datum carries no seed, so the sign of a datum normal drives nothing. The sign records which\n" +
        "template built the family, and the diff then reports a difference that is not a change.\n" +
        "Capture folds the stored sign away and emits the unsigned axis token. The author writes the same\n" +
        "token. The validator refuses a signed token here, and names the unsigned token it wanted.\n" +
        "A refPlane keeps a SIGNED normal, because the author's seed runs along it. See\nNormal.\n            ")]
    [JsonProperty("normal", Required = Required.Always)]
    public Axis Normal { get; init; }

    [Description("True for a `Level` (`Ref. Level`, `Lower Ref. Level`); false or absent for a template `ReferencePlane`.")]
    [JsonProperty("isLevel", NullValueHandling = NullValueHandling.Ignore)]
    public bool? IsLevel { get; init; }
}

[Description(
    "One author `ReferencePlane`, keyed by its Name. At is a numeric SEED along\n" +
    "Normal from the family origin: Revit moves the plane to satisfy its labeled dimension on\n" +
    "regen, so the seed is never truth, only the initial placement and the only slot where a negative\n" +
    "length is legal. It is a literal, never `param:` (`seed-is-literal`).\n            ")]
[JsonObject(MemberSerialization.OptIn)]
public sealed class FamilyModelRefPlane {
    [Description(
        "RULING (kaitpw, 2026-09-06): a refPlane normal stays SIGNED, `PlusX` through `MinusZ`.\n" +
        "The author owns a refPlane, and the author's At seed runs along this normal. A\n" +
        "flipped normal therefore flips the seed, and puts the refPlane on the other side of the family\n" +
        "origin. The sign here is authored truth, and capture emits the sign as read.\n" +
        "The validator refuses an unsigned token in a refPlane normal, and names a signed token it\n" +
        "wanted. A datum normal is unsigned, because a datum carries no seed. See\nNormal.\n            ")]
    [JsonProperty("normal", Required = Required.Always)]
    public Axis Normal { get; init; }

    [JsonProperty("at", Required = Required.Always)]
    public PortableLength At { get; init; }

    [Description("Revit \"Is Reference\" (`ELEM_REFERENCE_NAME`). Default `NotAReference`.")]
    [JsonProperty("isReference", NullValueHandling = NullValueHandling.Ignore)]
    public RefStrength? IsReference { get; init; }

    [JsonProperty("subcategory", NullValueHandling = NullValueHandling.Ignore)]
    public string? Subcategory { get; init; }
}

[Description(
    "Family axis tokens. The SIGNED tokens address a refPlane normal and an array direction, where the\n" +
    "sign is authored truth. The UNSIGNED tokens address a datum normal, where Revit's stored sign varies\n" +
    "and drives nothing (kaitpw ruling 2026-09-06).\n            ")]
[JsonConverter(typeof(StringEnumConverter))]
public enum Axis { PlusX, MinusX, PlusY, MinusY, PlusZ, MinusZ, X, Y, Z }

public static class AxisTokens {
    public static bool IsSigned(this Axis a) => a <= Axis.MinusZ;

    public static Axis Unsigned(this Axis a) => a.IsSigned() ? (Axis)(((int)a / 2) + (int)Axis.X) : a;
}

[Description("Mirrors the `ELEM_REFERENCE_NAME` value set by name.")]
[JsonConverter(typeof(StringEnumConverter))]
public enum RefStrength {
    NotAReference, WeakReference, StrongReference, Left, CenterLeftRight, Right, Front, CenterFrontBack, Back,
    Bottom, CenterElevation, Top
}

[Description(
    "One reference line (`ModelCurve` with `IsReferenceLine`), keyed `line-<n>` in document order\n" +
    "(RULING kaitpw 2026-09-06; Revit gives a reference line no user name, so the key is positional and\n" +
    "the scheme is a placeholder — see `FamilyModelCapturer.RefLines`), drawn on work plane\n" +
    "On from the intersection of two crossing planes. With Angle it is the\n" +
    "rotation hinge: a labeled angular dimension from AngleFrom (`MakeRefLines`, live-proven).\n" +
    "A capture noun first: puck-style families roundtrip honestly. Its end work plane is addressable as\n" +
    "`line:<Name>.end` for POSITION only; the compiler refuses a form sketched on a line or its\n" +
    "endpoint (`SketchPlane.Create` rejects both, live-proven; GROUNDING gotcha 27) with\nFormSketchPlaneOnReferenceLine.\n            ")]
[JsonObject(MemberSerialization.OptIn)]
public sealed class FamilyModelRefLine {
    [JsonProperty("on", Required = Required.Always)]
    public string On { get; init; } = string.Empty;

    [JsonProperty("from", Required = Required.Always)]
    public List<string> From { get; init; } = [];

    [Description("The line's length from its start, a literal or `param:`. Exactly one of this and To.")]
    [JsonProperty("length", NullValueHandling = NullValueHandling.Ignore)]
    public PortableLength? Length { get; init; }

    [Description(
        "Two planes that cross On at the line's END, the way From fixes its start: the line\n" +
        "is pinned at both ends, so it points wherever those four planes put it, through every direction in\n" +
        "On (an angular dimension only reaches 0 to 180 degrees). Takes no Length and no\nAngle. The two ends must not meet on any type.\n            ")]
    [JsonProperty("to", NullValueHandling = NullValueHandling.Ignore)]
    public List<string>? To { get; init; }

    [JsonProperty("angleFrom", NullValueHandling = NullValueHandling.Ignore)]
    public string? AngleFrom { get; init; }

    [JsonProperty("angle", NullValueHandling = NullValueHandling.Ignore)]
    public PortableAngle? Angle { get; init; }
}

[Description(
    "One Revit `Dimension`. Two or more references in Between; Label is the\n" +
    "exact parameter name (`FamilyLabel`); Equality is the EQ toggle and needs three or more\n" +
    "references. Capture emits only dimensions that are labeled, locked, or EQ: an unlabeled unlocked\n" +
    "dimension drives nothing and is annotation, not authored truth.\n            ")]
[JsonObject(MemberSerialization.OptIn)]
public sealed class FamilyModelDim {
    [JsonProperty("between", Required = Required.Always)]
    public List<string> Between { get; init; } = [];

    [JsonProperty("label", NullValueHandling = NullValueHandling.Ignore)]
    public string? Label { get; init; }

    [JsonProperty("equality", NullValueHandling = NullValueHandling.Ignore)]
    public bool? Equality { get; init; }

    [Description("Locked literal distance. Label XOR locked; a locked labeled dimension is a Revit error.")]
    [JsonProperty("locked", NullValueHandling = NullValueHandling.Ignore)]
    public PortableLength? Locked { get; init; }

    [Description("Stock view the dimension lives in; default is the plan for Z-normal references, Front otherwise.")]
    [JsonProperty("view", NullValueHandling = NullValueHandling.Ignore)]
    public StockView? View { get; init; }
}

[JsonConverter(typeof(StringEnumConverter))]
public enum StockView { RefLevel, Front, Back, Left, Right, PlacementSide, Backside }


[Description(
    "One `Extrusion` (the only GenericForm kind in the vocabulary), or, in AUTHORED TEXT\n" +
    "ONLY, one macro. Kind selects the slot set; slots from another kind are\n" +
    "`slot-not-legal-for-kind`.\n" +
    "Extrusion: Profile loops sketched on SketchPlane, each line\n" +
    "locked `on` a plane (`NewAlignment`, LAW); the extrusion spans Start (default the sketch\n" +
    "plane) to End.\n" +
    "Prism macro: Width, Depth, Height centred on\n" +
    "Center rising from Bottom. Cylinder macro: Diameter,\n" +
    "Height. Both expand at parse time (FamilyModelMacros); a parsed model\n" +
    "holds only extrusions.\nSweeps, blends, revolves stay closed until a checked-in family forces one.\n            ")]
[JsonObject(MemberSerialization.OptIn)]
public sealed class FamilyModelForm {
    [JsonProperty("kind", Required = Required.Always)]
    public FormKind Kind { get; init; }

    [JsonProperty("void", NullValueHandling = NullValueHandling.Ignore)]
    public bool? Void { get; init; }

    [JsonProperty("subcategory", NullValueHandling = NullValueHandling.Ignore)]
    public string? Subcategory { get; init; }

    [Description("`param:` of a Material parameter, or a material name.")]
    [JsonProperty("material", NullValueHandling = NullValueHandling.Ignore)]
    public string? Material { get; init; }

    [Description("`param:` of a Yes/No parameter, associated to `IS_VISIBLE_PARAM` (live-proven both directions).")]
    [JsonProperty("visible", NullValueHandling = NullValueHandling.Ignore)]
    public string? Visible { get; init; }

    [JsonProperty("visibility", NullValueHandling = NullValueHandling.Ignore)]
    public FamilyModelVisibilityViews? Visibility { get; init; }

    [JsonProperty("sketchPlane", NullValueHandling = NullValueHandling.Ignore)]
    public string? SketchPlane { get; init; }

    [JsonProperty("profile", NullValueHandling = NullValueHandling.Ignore)]
    public List<FamilyModelLoop>? Profile { get; init; }

    [JsonProperty("start", NullValueHandling = NullValueHandling.Ignore)]
    public string? Start { get; init; }

    [JsonProperty("end", NullValueHandling = NullValueHandling.Ignore)]
    public string? End { get; init; }

    [Description("Two crossing planes the macro is centred on. Required: no reference resolves by assumption.")]
    [JsonProperty("center", NullValueHandling = NullValueHandling.Ignore)]
    public List<string>? Center { get; init; }

    [Description("The plane the macro rises from. Required for a macro.")]
    [JsonProperty("bottom", NullValueHandling = NullValueHandling.Ignore)]
    public string? Bottom { get; init; }

    [JsonProperty("width", NullValueHandling = NullValueHandling.Ignore)]
    public PortableLength? Width { get; init; }

    [JsonProperty("depth", NullValueHandling = NullValueHandling.Ignore)]
    public PortableLength? Depth { get; init; }

    [JsonProperty("height", NullValueHandling = NullValueHandling.Ignore)]
    public PortableLength? Height { get; init; }

    [JsonProperty("diameter", NullValueHandling = NullValueHandling.Ignore)]
    public PortableLength? Diameter { get; init; }
}

[JsonConverter(typeof(StringEnumConverter))]
public enum FormKind { Extrusion, Prism, Cylinder }

[Description("One closed loop of sketch curves. Consecutive lines must lie on crossing planes.")]
[JsonObject(MemberSerialization.OptIn)]
public sealed class FamilyModelLoop {
    [JsonProperty("curves", Required = Required.Always)]
    public List<FamilyModelSketchCurve> Curves { get; init; } = [];
}

[Description(
    "One sketch curve. A `Line` is locked to the plane it lies On; its endpoints are the\n" +
    "intersections with its neighbours. A `Circle` sits on the intersection of two planes with a labeled\n(or locked) diameter dimension.\n            ")]
[JsonObject(MemberSerialization.OptIn)]
public sealed class FamilyModelSketchCurve {
    [JsonProperty("kind", Required = Required.Always)]
    public CurveKind Kind { get; init; }

    [JsonProperty("on", NullValueHandling = NullValueHandling.Ignore)]
    public string? On { get; init; }

    [JsonProperty("center", NullValueHandling = NullValueHandling.Ignore)]
    public List<string>? Center { get; init; }

    [JsonProperty("diameter", NullValueHandling = NullValueHandling.Ignore)]
    public PortableLength? Diameter { get; init; }
}

[JsonConverter(typeof(StringEnumConverter))]
public enum CurveKind { Line, Circle }

[Description("Mirrors `FamilyElementVisibilitySettings` booleans by name (LAW for GenericForm).")]
[JsonObject(MemberSerialization.OptIn)]
public sealed class FamilyModelVisibilityViews {
    [JsonProperty("planRcp", NullValueHandling = NullValueHandling.Ignore)] public bool? PlanRcp { get; init; }
    [JsonProperty("frontBack", NullValueHandling = NullValueHandling.Ignore)] public bool? FrontBack { get; init; }
    [JsonProperty("leftRight", NullValueHandling = NullValueHandling.Ignore)] public bool? LeftRight { get; init; }
    [JsonProperty("onlyWhenCut", NullValueHandling = NullValueHandling.Ignore)] public bool? OnlyWhenCut { get; init; }
    [JsonProperty("coarse", NullValueHandling = NullValueHandling.Ignore)] public bool? Coarse { get; init; }
    [JsonProperty("medium", NullValueHandling = NullValueHandling.Ignore)] public bool? Medium { get; init; }
    [JsonProperty("fine", NullValueHandling = NullValueHandling.Ignore)] public bool? Fine { get; init; }
}


[Description(
    "One nested `FamilyInstance`. Family names a family model in the model directory (a JSON member whose `$schema` is the family model " +
    "schema and whose `family.name` is Family) built\n" +
    "first, or in the bulk lane a family already loaded by that name, else refuse (VERDICTS-R1 §5).\n" +
    "Host is the work plane (a datum, a ref plane, or `line:<Name>.end`, position only);\n" +
    "FamilyModelAlign locks the instance's own named reference planes to host planes (the puck method,\n" +
    "live-proven; `FamilyInstance.GetReferences(FamilyInstanceReferenceType)` resolves them by name, no\n" +
    "`EditFamily` needed); Associate maps instance parameter → `param:` host parameter,\n" +
    "including `Elevation from Level`. Visible is the `IS_VISIBLE_PARAM` binding. Rotation\n" +
    "is a binding into the nested family (`_conn angle` → puck `_angle`, live-proven), never a slot here.\n            ")]
[JsonObject(MemberSerialization.OptIn)]
public sealed class FamilyModelNested {
    [JsonProperty("family", Required = Required.Always)]
    public string Family { get; init; } = string.Empty;

    [JsonProperty("type", Required = Required.Always)]
    public string Type { get; init; } = string.Empty;

    [JsonProperty("host", Required = Required.Always)]
    public string Host { get; init; } = string.Empty;

    [JsonProperty("align", NullValueHandling = NullValueHandling.Ignore)]
    public List<FamilyModelAlign>? Align { get; init; }

    [JsonProperty("associate", NullValueHandling = NullValueHandling.Ignore)]
    public Dictionary<string, string>? Associate { get; init; }

    [JsonProperty("visible", NullValueHandling = NullValueHandling.Ignore)]
    public string? Visible { get; init; }
}

[Description("Lock the nested instance's reference plane Instance to host plane To.")]
[JsonObject(MemberSerialization.OptIn)]
public sealed class FamilyModelAlign {
    [JsonProperty("instance", Required = Required.Always)]
    public string Instance { get; init; } = string.Empty;

    [JsonProperty("to", Required = Required.Always)]
    public string To { get; init; } = string.Empty;
}

[Description(
    "One `LinearArray`. Exactly Revit's fields: a member, a direction, a labeled Integer count, and whether\n" +
    "the count is measured to the second or the last member (`ArrayAnchorMember`). `MoveTo: Last` locks the\n" +
    "last member to SpacingPlane; `MoveTo: Second` sets the pitch to Spacing.\n" +
    "A centred array is two arrays, as in `PE GRD Exhaust.rfa` (LAW). Radial arrays stay out of scope.\n            ")]
[JsonObject(MemberSerialization.OptIn)]
public sealed class FamilyModelArray {
    [JsonProperty("member", Required = Required.Always)]
    public string Member { get; init; } = string.Empty;

    [JsonProperty("direction", Required = Required.Always)]
    public Axis Direction { get; init; }

    [Description("`param:` of an Integer parameter; Revit's array label. No literal: a count that cannot vary is not an array.")]
    [JsonProperty("label", Required = Required.Always)]
    public string Label { get; init; } = string.Empty;

    [JsonProperty("moveTo", Required = Required.Always)]
    public ArrayAnchor MoveTo { get; init; }

    [JsonProperty("spacing", NullValueHandling = NullValueHandling.Ignore)]
    public PortableLength? Spacing { get; init; }

    [JsonProperty("spacingPlane", NullValueHandling = NullValueHandling.Ignore)]
    public string? SpacingPlane { get; init; }
}

[JsonConverter(typeof(StringEnumConverter))]
public enum ArrayAnchor { Second, Last }

[Description(
    "One `ConnectorElement`, addressed by the plane its own FACE lies on, On (any declared\n" +
    "plane, tangent planes included: the Grinder Pump Basin discharge sits on a plane tangent to a\n" +
    "cylinder) plus the two in-plane positioning planes At (four Zehnder duct connectors\n" +
    "share one top plane and differ only in `at`). Critic F10/F11, both PROVEN on the corpus. The connector normal is\n" +
    "the plane normal; there is no direction slot to get wrong. Identity and diff key: (domain, on, at).\n" +
    "Size slots are lengths; Associate maps connector parameter → `param:` host parameter\n(gotcha 7 skip-list applies at lowering).\n            ")]
[JsonObject(MemberSerialization.OptIn)]
public sealed class FamilyModelConnector {
    [JsonProperty("domain", Required = Required.Always)]
    public ConnectorDomain Domain { get; init; }

    [JsonProperty("systemType", Required = Required.Always)]
    public ConnectorSystemType SystemType { get; init; }

    [Description(
        "RULING (kaitpw, 2026-09-06): On is the plane the connector FACE lies on. It is not\n" +
        "the plane the connector's stub starts from.\n" +
        "`MakeConnectors` sketches the stub on On, starts the stub one stub depth inward,\n" +
        "and ends the stub on On, so the terminal face of the stub is coplanar with the\n" +
        "plane. Capture reads the connector face, finds the named plane the face lies on, and emits that\n" +
        "plane here. Capture therefore reads back exactly the name the author wrote.\n" +
        "A connector whose face lies on no named plane is `unmodeled` with reason\n" +
        "ConnectorFaceNotOnPlane. The author declares the missing plane and\n" +
        "the connector becomes addressable.\n" +
        "On may instead be a reference line's end, `line:line-N.end`: the connector is hosted on that\n" +
        "end, faces along the line and follows it, so one connector moves between faces. Such a connector takes no\n" +
        "At. A Duct one is Rectangular and the LINE is its stub: a solid from the line's start to its\n" +
        "end, Height across the line and Width along the line's rotation axis (the normal\n" +
        "of the line's `on` plane), so the line's length is the stub depth and it takes no Stub.\n            ")]
    [JsonProperty("on", Required = Required.Always)]
    public string On { get; init; } = string.Empty;

    [Description(
        "Two entries that cross on On at the connector centre, each containing the normal. An entry is a\n" +
        "named plane, or `midway:A|B` (ConnectorAt): the plane parallel to the named planes A and B and\n" +
        "equidistant from them, for a connector centred between two planes that no named plane crosses\n" +
        "(RULING kaitpw 2026-10-06, option A). Revit centres a face-hosted connector on its face, midway between the\n" +
        "face's bounding planes. Capture writes the named plane through the centre when one exists, else the nearest\n" +
        "midway pair, A and B in ordinal order; coincident candidate planes tie to the ordinal-first name. Apply makes a\n" +
        "midway entry a real plane (PlaneName) held by an EQ dimension between A and B, and\n" +
        "locks a plane-hosted connector's two centre references to its two `at` planes. Capture reads `at` back from\n" +
        "those locks, or from the stub the connector sits on, before it falls back to geometry, and folds the generated\n" +
        "plane back into its `midway:A|B` entry.\n" +
        "A connector with neither a crossing plane nor a midway pair in one in-face direction is `unmodeled` with\n" +
        "reason ConnectorCenterNotOnPlanes.\n" +
        "A connector on a reference line's end has no `at` and the slot is not written; on any other connector a\n" +
        "missing `at` is `center-two-planes`, not `invalid-json`.\n            ")]
    [JsonProperty("at")]
    public List<string> At { get; init; } = [];

    public bool ShouldSerializeAt() => this.At.Count > 0;

    [JsonProperty("shape", NullValueHandling = NullValueHandling.Ignore)]
    public ConnectorShape? Shape { get; init; }

    [JsonProperty("diameter", NullValueHandling = NullValueHandling.Ignore)]
    public PortableLength? Diameter { get; init; }

    [JsonProperty("width", NullValueHandling = NullValueHandling.Ignore)]
    public PortableLength? Width { get; init; }

    [JsonProperty("height", NullValueHandling = NullValueHandling.Ignore)]
    public PortableLength? Height { get; init; }

    [JsonProperty("flowDirection", NullValueHandling = NullValueHandling.Ignore)]
    public FlowDirection? FlowDirection { get; init; }

    [JsonProperty("flowConfiguration", NullValueHandling = NullValueHandling.Ignore)]
    public FlowConfiguration? FlowConfiguration { get; init; }

    [JsonProperty("lossMethod", NullValueHandling = NullValueHandling.Ignore)]
    public LossMethod? LossMethod { get; init; }

    [Description("Rotation of the connector about its own normal.")]
    [JsonProperty("angle", NullValueHandling = NullValueHandling.Ignore)]
    public PortableAngle? Angle { get; init; }

    [JsonProperty("associate", NullValueHandling = NullValueHandling.Ignore)]
    public Dictionary<string, string>? Associate { get; init; }

    [Description(
        "RULING (kaitpw, 2026-11-23): every Duct and Pipe connector sits on its own stub solid, so it reacts to its\n" +
        "sizes and shows where it is without selecting the family. There is no stubless Duct or Pipe connector. This\n" +
        "slot is AUTHORED TEXT ONLY and only overrides the stub depth, a literal or `param:` (default\n" +
        "DefaultStubDepth).\n" +
        "FamilyModelMacros expands every such connector at parse time into plane `s.stub` one depth behind\n" +
        "On (against its normal), a locked or labeled depth dimension, and Extrusion `s.stub` from that\n" +
        "plane to On whose profile is the connector's own: a circle on the two At entries\n" +
        "with Diameter, or four generated planes held EQ about them and sized by Width and\n" +
        "Height (height runs along Z on a vertical face; on a horizontal face width runs along X).\n" +
        "`MakeConnectors` hosts a duct or pipe connector on the form face centred on its position, so the connector\n" +
        "follows the stub. A connector that already has its stub (a form named `s.stub`, or a solid extrusion with one\n" +
        "end on On centred on the At entries by its own constraints, which is how capture\n" +
        "reads one back) is left alone, and restating this slot on it re-drives the one dimension that holds that\n" +
        "stub's depth, or is refused when no single dimension does. A parsed model never carries this slot and capture\n" +
        "never emits it.\n" +
        "RULING (main agent, 2026-11-23): the stub is mandatory for a connector the engine CREATES. A connector a\n" +
        "captured family already holds, which a patch leaves as it is, is never expanded\n" +
        "(`FamilyReconciler.Desired`): no stub, no planes, no refusal.\n            ")]
    [JsonProperty("stub", NullValueHandling = NullValueHandling.Ignore)]
    public PortableLength? Stub { get; set; }
}

[JsonConverter(typeof(StringEnumConverter))]
public enum ConnectorDomain { Duct, Pipe, Electrical, CableTray, Conduit }

[Description("Union of `DuctSystemType`, `PipeSystemType`, `ElectricalSystemType` by name; the validator scopes it by domain.")]
[JsonConverter(typeof(StringEnumConverter))]
public enum ConnectorSystemType {
    SupplyAir, ReturnAir, ExhaustAir, OtherAir, Global,
    DomesticColdWater, DomesticHotWater, Sanitary, HydronicSupply, HydronicReturn, FireProtectionWet, FireProtectionDry,
    FireProtectionPreAction, FireProtectionOther, Vent, OtherPipe, Fitting,
    PowerCircuit, PowerBalanced, PowerUnBalanced, Data, Telephone, Security, FireAlarm, NurseCall, Controls, Communication
}

[JsonConverter(typeof(StringEnumConverter))]
public enum ConnectorShape { Round, Rectangular, Oval }

[JsonConverter(typeof(StringEnumConverter))]
public enum FlowDirection { In, Out, Bidirectional }

[JsonConverter(typeof(StringEnumConverter))]
public enum FlowConfiguration { Preset, Calculated, System, Demand }

[JsonConverter(typeof(StringEnumConverter))]
public enum LossMethod { NotDefined, Coefficient, SpecificLoss, Table }

public static class ConnectorAt {
    public const string MidwayPrefix = "midway:";

    public static string Midway(string a, string b) =>
        string.CompareOrdinal(a, b) <= 0 ? $"{MidwayPrefix}{a}|{b}" : $"{MidwayPrefix}{b}|{a}";

    public static bool IsMidway(string entry) => entry.StartsWith(MidwayPrefix, StringComparison.Ordinal);

    public static bool TryMidway(string entry, out string a, out string b) {
        (a, b) = (string.Empty, string.Empty);
        if (!IsMidway(entry)) return false;
        var parts = entry[MidwayPrefix.Length..].Split('|');
        if (parts.Length != 2 || parts.Any(string.IsNullOrWhiteSpace)) return false;
        (a, b) = (parts[0], parts[1]);
        return true;
    }

    public const string PlanePrefix = "Midway (";

    public static string PlaneName(string a, string b) =>
        string.CompareOrdinal(a, b) <= 0 ? $"{PlanePrefix}{a} + {b})" : $"{PlanePrefix}{b} + {a})";

    public static IReadOnlyList<string> Planes(string entry) => TryMidway(entry, out var a, out var b) ? [a, b] : [entry];
}

public static class ConnectorRevitNames {
    private static readonly Dictionary<ConnectorSystemType, string> Renamed = new() {
        [ConnectorSystemType.HydronicSupply] = "SupplyHydronic",
        [ConnectorSystemType.HydronicReturn] = "ReturnHydronic",
        [ConnectorSystemType.FireProtectionWet] = "FireProtectWet",
        [ConnectorSystemType.FireProtectionDry] = "FireProtectDry",
        [ConnectorSystemType.FireProtectionPreAction] = "FireProtectPreaction",
        [ConnectorSystemType.FireProtectionOther] = "FireProtectOther"
    };

    public static string RevitName<T>(T value) where T : struct, Enum =>
        value is ConnectorSystemType s && Renamed.TryGetValue(s, out var name) ? name : value.ToString();

    public static T? FromRevitName<T>(string revitName) where T : struct, Enum {
        if (typeof(T) == typeof(ConnectorSystemType) && revitName == "DataCircuit") revitName = nameof(ConnectorSystemType.Data);
        foreach (T value in Enum.GetValues(typeof(T)))
            if (RevitName(value) == revitName) return value;
        return null;
    }
}

[Description(
    "One detail element in one stock view: a nested Detail Item family instance (Family set)\n" +
    "or a loop of symbolic lines locked to planes (Curves set). Exactly one of the two.\n            ")]
[JsonObject(MemberSerialization.OptIn)]
public sealed class FamilyModelDetail {
    [JsonProperty("view", Required = Required.Always)]
    public StockView View { get; init; }

    [JsonProperty("family", NullValueHandling = NullValueHandling.Ignore)]
    public string? Family { get; init; }

    [JsonProperty("type", NullValueHandling = NullValueHandling.Ignore)]
    public string? Type { get; init; }

    [JsonProperty("curves", NullValueHandling = NullValueHandling.Ignore)]
    public List<FamilyModelLoop>? Curves { get; init; }

    [JsonProperty("align", NullValueHandling = NullValueHandling.Ignore)]
    public List<FamilyModelAlign>? Align { get; init; }

    [JsonProperty("visible", NullValueHandling = NullValueHandling.Ignore)]
    public string? Visible { get; init; }
}


[Description(
    "The closed set of family-GLOBAL Revit switches. Each key maps to exactly one Revit parameter on the\n" +
    "family element, named in its own doc-comment; there is no open bag, and an unknown key is a hard\n" +
    "parse failure. Omission means \"leave whatever the template produced\".\n            ")]
[JsonObject(MemberSerialization.OptIn)]
public sealed class FamilyModelSettings {
    [Description("`BuiltInParameter.FAMILY_ALWAYS_VERTICAL`, integer 0/1. No portable default: templates disagree.")]
    [JsonProperty("alwaysVertical", NullValueHandling = NullValueHandling.Ignore)]
    public bool? AlwaysVertical { get; init; }

    [Description("`BuiltInParameter.FAMILY_SHARED`, integer 0/1. Portable default `false`.")]
    [JsonProperty("shared", NullValueHandling = NullValueHandling.Ignore)]
    public bool? Shared { get; init; }

    [Description("`BuiltInParameter.FAMILY_ALLOW_CUT_WITH_VOIDS`, integer 0/1. Portable default `false`.")]
    [JsonProperty("cutWithVoidsWhenLoaded", NullValueHandling = NullValueHandling.Ignore)]
    public bool? CutWithVoidsWhenLoaded { get; init; }

    [Description(
        "`BuiltInParameter.FAMILY_CONTENT_PART_TYPE`, an integer whose values are `Autodesk.Revit.DB.PartType`.\n" +
        "FamilyPartType mirrors that enum by NAME; the number is not portable. Many categories\n" +
        "do not carry the parameter at all, and then this key is absent rather than `Undefined`.\n            ")]
    [JsonProperty("partType", NullValueHandling = NullValueHandling.Ignore)]
    public FamilyPartType? PartType { get; init; }

    [Description(
        "`BuiltInParameter.OMNICLASS_CODE`, a string such as `23.80.20.11.14`. Revit derives the description\n" +
        "from the code, so only the code is authored. Revit 2026 removed the parameter (`ClassificationEntries`\n" +
        "replaces it); the year split is the lowering's problem.\n            ")]
    [JsonProperty("omniClass", NullValueHandling = NullValueHandling.Ignore)]
    public string? OmniClass { get; init; }
}

[Description(
    "Mirrors `Autodesk.Revit.DB.PartType` by name, verified member-for-member against the Revit 2023 and\n" +
    "2026 API assemblies. Mapping is by name in both directions, so a member Revit renames fails loudly\n" +
    "instead of silently changing meaning.\n            ")]
[JsonConverter(typeof(StringEnumConverter))]
public enum FamilyPartType {
    Normal, DuctMounted, JunctionBox, AttachesTo, BreaksInto, Elbow, Tee, Transition, Cross, Cap, TapPerpendicular,
    TapAdjustable, Offset, Union, PanelBoard, Transformer, SwitchBoard, OtherPanel, EquipmentSwitch, Switch,
    ValveBreaksInto, SpudPerpendicular, SpudAdjustable, Damper, Wye, LateralTee, LateralCross, Pants, MultiPort,
    ValveNormal, JunctionBoxTee, JunctionBoxCross, PipeFlange, JunctionBoxElbow, ChannelCableTrayElbow,
    ChannelCableTrayVerticalElbow, ChannelCableTrayCross, ChannelCableTrayTee, ChannelCableTrayTransition,
    ChannelCableTrayUnion, ChannelCableTrayOffset, ChannelCableTrayMultiPort, LadderCableTrayElbow,
    LadderCableTrayVerticalElbow, LadderCableTrayCross, LadderCableTrayTee, LadderCableTrayTransition,
    LadderCableTrayUnion, LadderCableTrayOffset, LadderCableTrayMultiPort, InlineSensor, Sensor, EndCap,
    HandrailBracketHardware, PanelBracketHardware, TerminationHardware, Rails, Handrails, TopRails,
    PipeMechanicalCoupling, Undefined
}

[Description(
    "One embedded Revit size table: the Revit CSV verbatim, including its `Name##type##unit` header row,\n" +
    "because that is exactly what `FamilySizeTableManager` imports and exports. `LookupTableCsvCodec`\n" +
    "stays the one codec and runs at lowering; the validator checks only the header shape.\n            ")]
[JsonObject(MemberSerialization.OptIn)]
public sealed class FamilyModelLookupTable {
    [JsonProperty("csv", Required = Required.Always)]
    public string Csv { get; init; } = string.Empty;
}

[Description(
    "The `SpatialElementCalculationPoint`. Offset is its distance from the family origin\n" +
    "along the direction the placement implies; omitted means the PE one-foot convention. Not a Revit\n" +
    "parameter, which is why it lives here and not in FamilyModelSettings.\n            ")]
[JsonObject(MemberSerialization.OptIn)]
public sealed class FamilyModelRoomCalculationPoint {
    [JsonProperty("enabled", Required = Required.Always)]
    public bool Enabled { get; init; }

    [JsonProperty("offset", NullValueHandling = NullValueHandling.Ignore)]
    public PortableLength? Offset { get; init; }
}

[JsonObject(MemberSerialization.OptIn)]
public sealed class FamilyModelUnmodeledFact {
    [JsonProperty("reason", Required = Required.Always)]
    public UnmodeledReason Reason { get; init; }

    [JsonProperty("path", Required = Required.Always)]
    public string Path { get; init; } = string.Empty;

    [JsonProperty("facts")]
    public Dictionary<string, string> Facts { get; init; } = new(StringComparer.Ordinal);
}

[Description("Closed. Each member names WHY the fact cannot be expressed by name; the path names WHERE.")]
[JsonConverter(typeof(StringEnumConverter))]
public enum UnmodeledReason {
    KindNotInVocabulary,
    CurveNotLineOrCircle,
    SketchLineUnlocked,
    PlaneNotAxisAligned,
    PlaneNotNamed,
    DimensionToFace,
    FormSketchPlaneOnReferenceLine,
    HingePlaneNotConstructible,
    NumericRotation,
    IdentityNotUnique,
    ArrayMemberNotNested,
    ArrayRadial,
    ArrayAnchorNotObservable,
    ConnectorOnCurvedFace,
    ConnectorFaceNotOnPlane,
    ConnectorCenterNotOnPlanes,
    ConnectorOnNestedFace,
    ConnectorSizeByRadius,
    FormulaNameNotDeclared,
    RefLineStartNotTwoPlanes,
    ParameterMetadataUnreadable,
    AssociationUnreadable,
    ParameterValueUnreadable,
    LookupTableUnreadable,
    PartTypeNotPortable,
    RoomPointNotOnAxis,
    TemplateUnknown,
    ViewNotStock,
    ThirdPartyStorage
}


[JsonConverter(typeof(PortableLengthConverter))]
public readonly record struct PortableLength(string? Parameter, double? Feet, string Text) {
    public bool IsParameter => this.Parameter != null;

    public static PortableLength Parse(string text) {
        if (text.StartsWith("param:", StringComparison.Ordinal) && text.Length > 6)
            return new PortableLength(text[6..], null, text);
        if (PortableScalar.TryParse(text, out var scalar) && scalar.Kind == PortableScalarKind.Length)
            return new PortableLength(null, scalar.Feet, text);
        throw new JsonSerializationException(
            $"'{text}' is not a length. Legal: param:<Length parameter> or a literal such as 6in, 1/2in, 150mm, 1' - 6\".");
    }

    public static PortableLength FromFeet(double feet) => new(null, feet, feet.ToString("R", CultureInfo.InvariantCulture) + "ft");

    public override string ToString() => this.Text;
}

[JsonConverter(typeof(PortableAngleConverter))]
public readonly record struct PortableAngle(string? Parameter, double? Degrees, string Text) {
    public bool IsParameter => this.Parameter != null;

    public static PortableAngle Parse(string text) {
        if (text.StartsWith("param:", StringComparison.Ordinal) && text.Length > 6)
            return new PortableAngle(text[6..], null, text);
        if (PortableScalar.TryParse(text, out var scalar) && scalar.Kind == PortableScalarKind.Angle)
            return new PortableAngle(null, scalar.Value, text);
        throw new JsonSerializationException(
            $"'{text}' is not an angle. Legal: param:<Angle parameter> or a literal such as 45deg.");
    }

    public override string ToString() => this.Text;
}

[JsonConverter(typeof(PortableValueConverter))]
public readonly record struct PortableValue(PortableValueKind Kind, string Text, double? Number, string? Unit = null) {
    public static PortableValue Measured(string value, string unit) =>
        !string.IsNullOrWhiteSpace(value) && !string.IsNullOrWhiteSpace(unit)
            ? new PortableValue(PortableValueKind.Measured, value.Trim(), null, unit.Trim())
            : throw new JsonSerializationException($"A measured value needs a value and a unit; got '{value}' '{unit}'.");

    public static PortableValue Parse(string text) {
        if (text.StartsWith("param:", StringComparison.Ordinal))
            throw new JsonSerializationException($"'{text}': a value may not reference a parameter; use formula.");
        if (PortableScalar.TryParse(text, out var scalar))
            return scalar.Kind == PortableScalarKind.Angle
                ? new PortableValue(PortableValueKind.Angle, text, scalar.Value)
                : new PortableValue(PortableValueKind.Length, text, scalar.Feet);
        if (text is "Yes" or "No")
            return new PortableValue(PortableValueKind.YesNo, text, text == "Yes" ? 1 : 0);
        if (long.TryParse(text, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out var integer))
            return new PortableValue(PortableValueKind.Integer, text, integer);
        if (double.TryParse(text, NumberStyles.Float, CultureInfo.InvariantCulture, out var number))
            return new PortableValue(PortableValueKind.Number, text, number);
        return new PortableValue(PortableValueKind.Text, text, null);
    }

    public override string ToString() => this.Text;
}

[JsonConverter(typeof(StringEnumConverter))]
public enum PortableValueKind { Length, Angle, YesNo, Integer, Number, Text, Measured }

public sealed class PortableLengthConverter : JsonConverter<PortableLength> {
    public override PortableLength ReadJson(JsonReader reader, Type objectType, PortableLength existingValue, bool hasExistingValue, JsonSerializer serializer) =>
        reader.TokenType == JsonToken.String
            ? PortableLength.Parse((string)reader.Value!)
            : throw new JsonSerializationException($"Expected a length string at {reader.Path}.");

    public override void WriteJson(JsonWriter writer, PortableLength value, JsonSerializer serializer) => writer.WriteValue(value.Text);
}

public sealed class PortableAngleConverter : JsonConverter<PortableAngle> {
    public override PortableAngle ReadJson(JsonReader reader, Type objectType, PortableAngle existingValue, bool hasExistingValue, JsonSerializer serializer) =>
        reader.TokenType == JsonToken.String
            ? PortableAngle.Parse((string)reader.Value!)
            : throw new JsonSerializationException($"Expected an angle string at {reader.Path}.");

    public override void WriteJson(JsonWriter writer, PortableAngle value, JsonSerializer serializer) => writer.WriteValue(value.Text);
}

public sealed class PortableValueConverter : JsonConverter<PortableValue> {
    public override PortableValue ReadJson(JsonReader reader, Type objectType, PortableValue existingValue, bool hasExistingValue, JsonSerializer serializer) =>
        reader.TokenType switch {
            JsonToken.String => PortableValue.Parse((string)reader.Value!),
            JsonToken.Integer or JsonToken.Float => PortableValue.Parse(Convert.ToString(reader.Value, CultureInfo.InvariantCulture)!),
            JsonToken.Boolean => PortableValue.Parse((bool)reader.Value! ? "Yes" : "No"),
            JsonToken.StartObject when JObject.Load(reader) is { Count: 2 } o && o["value"] is JValue { Type: JTokenType.String or JTokenType.Integer or JTokenType.Float } v && o["unit"] is JValue { Type: JTokenType.String } u =>
                PortableValue.Measured(Convert.ToString(v.Value, CultureInfo.InvariantCulture)!, (string)u!),
            _ => throw new JsonSerializationException($"Expected a value string or {{ value, unit }} at {reader.Path}.")
        };

    public override void WriteJson(JsonWriter writer, PortableValue value, JsonSerializer serializer) {
        if (value.Kind == PortableValueKind.Measured)
            new JObject { ["value"] = value.Text,["unit"] = value.Unit }.WriteTo(writer);
        else
            writer.WriteValue(value.Text);
    }
}

[Description(
    "The coercion a `wasNamed` mapping declares; the registered names of Pe.Revit's SetValue strategy registries. A migration carries\n" +
    "values across data type, unit spec and storage type under it, and refuses only a value it cannot carry (ruling-ff-coercion 2026-09-18).\n            ")]
[JsonConverter(typeof(LenientEnumConverter<MappingStrategy>))]
public enum MappingStrategy {
    Strict,
    CoerceByStorageType,
    CoerceMeasurableToNumber,
    CoerceElectrical
}

public sealed class LenientEnumConverter<T> : JsonConverter<T> where T : struct, Enum {
    private static readonly Dictionary<string, T> ByKey = ((T[])Enum.GetValues(typeof(T))).ToDictionary(v => Key(v.ToString()), v => v);

    public static string Key(string text) => new(text.Where(char.IsLetterOrDigit).Select(char.ToLowerInvariant).ToArray());

    public static bool TryParse(string text, out T value) => ByKey.TryGetValue(Key(text), out value);

    public override T ReadJson(JsonReader reader, Type objectType, T existingValue, bool hasExistingValue, JsonSerializer serializer) {
        if (reader.TokenType == JsonToken.String && TryParse((string)reader.Value!, out var value)) return value;
        throw new JsonSerializationException($"'{reader.Value}' is not a {typeof(T).Name} at {reader.Path}. Legal: {string.Join(", ", Enum.GetNames(typeof(T)))}");
    }

    public override void WriteJson(JsonWriter writer, T value, JsonSerializer serializer) => writer.WriteValue(value.ToString());
}

public sealed class DataTypeConverter : JsonConverter<DataType> {
    private static readonly Dictionary<string, DataType> Aliases = new[] {
        ("Length (Common)", "length", DataType.Length), ("Area (Common)", "area", DataType.Area),
        ("Volume (Common)", "volume", DataType.Volume), ("Angle (Common)", "angle", DataType.Angle),
        ("Integer (Common)", "spec.int", DataType.Integer), ("Number (Common)", "number", DataType.Number),
        ("Yes/No (Common)", "spec.bool", DataType.YesNo), ("Text (Common)", "spec.string", DataType.Text),
        ("URL (Common)", "spec.url", DataType.Url), ("Material (Common)", "material", DataType.Material),
        ("Multiline Text (Common)", "multilineText", DataType.MultilineText),
        ("Electrical Potential (Electrical)", "potential", DataType.ElectricalPotential),
        ("Current (Electrical)", "current", DataType.Current), ("Apparent Power (Electrical)", "apparentPower", DataType.ApparentPower),
        ("Wattage (Electrical)", "wattage", DataType.Wattage), ("Number of Poles (Electrical)", "numberOfPoles", DataType.NumberOfPoles),
        ("Air Flow (HVAC)", "airFlow", DataType.AirFlow), ("Pressure (HVAC)", "pressure", DataType.Pressure),
        ("Temperature (HVAC)", "temperature", DataType.Temperature), ("Flow (Piping)", "flow", DataType.PipingFlow),
        ("Pipe Size (Piping)", "pipeSize", DataType.PipeSize), ("Duct Size (HVAC)", "ductSize", DataType.DuctSize),
        ("Velocity (HVAC)", "velocity", DataType.HvacVelocity), ("Slope (Common)", "slope", DataType.Slope),
        ("Currency (Common)", "currency", DataType.Currency), ("Load Classification (Electrical)", "loadClassification", DataType.LoadClassification)
    }.SelectMany(a => new[] { (LenientEnumConverter<DataType>.Key(a.Item1), a.Item3), (a.Item2.ToLowerInvariant(), a.Item3) })
     .Concat(((DataType[])Enum.GetValues(typeof(DataType))).Select(v => (LenientEnumConverter<DataType>.Key(v.ToString()), v)))
     .GroupBy(p => p.Item1).ToDictionary(g => g.Key, g => g.First().Item2, StringComparer.Ordinal);

    public static bool TryParse(string text, out DataType value) {
        var t = text.Trim();
        if (Aliases.TryGetValue(LenientEnumConverter<DataType>.Key(t), out value)) return true;
        var colon = t.LastIndexOf(':');
        var stem = colon >= 0 ? t[(colon + 1)..] : t;
        var dash = stem.IndexOf('-');
        if (dash > 0) stem = stem[..dash];
        return Aliases.TryGetValue(stem.ToLowerInvariant(), out value);
    }

    public override DataType ReadJson(JsonReader reader, Type objectType, DataType existingValue, bool hasExistingValue, JsonSerializer serializer) {
        if (reader.TokenType == JsonToken.String && TryParse((string)reader.Value!, out var value)) return value;
        throw new JsonSerializationException($"'{reader.Value}' is not a dataType at {reader.Path}. Legal: {string.Join(", ", Enum.GetNames(typeof(DataType)))}");
    }

    public override void WriteJson(JsonWriter writer, DataType value, JsonSerializer serializer) => writer.WriteValue(value.ToString());
}

public readonly record struct PortableScalar(PortableScalarKind Kind, double Value, string Unit) {
    private const string Number = @"(?:\d+(?:\.\d+)?(?:[eE][+-]?\d+)?(?:\s+\d+/\d+)?|\d+/\d+)";

    private static readonly Regex Suffixed = new(
        $@"^\s*(?<number>[+-]?{Number})\s*(?<unit>mm|cm|in|ft|m|deg)\s*$",
        RegexOptions.CultureInvariant | RegexOptions.Compiled);

    private static readonly Regex FeetInches = new(
        $@"^\s*(?<sign>[+-])?\s*(?:(?<feet>{Number})\s*'\s*-?\s*)?(?:(?<inch>{Number})\s*"")?\s*$",
        RegexOptions.CultureInvariant | RegexOptions.Compiled);

    public double Feet => this.Unit switch {
        "mm" => this.Value / 304.8, "cm" => this.Value / 30.48, "m" => this.Value / 0.3048,
        "in" => this.Value / 12.0, _ => this.Value
    };

    public static bool TryParse(string? text, out PortableScalar scalar) {
        scalar = default;
        if (string.IsNullOrWhiteSpace(text)) return false;
        var match = Suffixed.Match(text!);
        if (match.Success && TryParseNumber(match.Groups["number"].Value, out var value)) {
            var unit = match.Groups["unit"].Value;
            scalar = new PortableScalar(unit == "deg" ? PortableScalarKind.Angle : PortableScalarKind.Length, value, unit);
            return true;
        }
        var fi = FeetInches.Match(text!);
        if (!fi.Success || !(fi.Groups["feet"].Success || fi.Groups["inch"].Success)) return false;
        var feet = 0.0;
        if (fi.Groups["feet"].Success && !TryParseNumber(fi.Groups["feet"].Value, out feet)) return false;
        var inches = 0.0;
        if (fi.Groups["inch"].Success && !TryParseNumber(fi.Groups["inch"].Value, out inches)) return false;
        var sign = fi.Groups["sign"].Value == "-" ? -1 : 1;
        scalar = new PortableScalar(PortableScalarKind.Length, sign * (feet + inches / 12.0), "ft");
        return true;
    }

    private static bool TryParseNumber(string text, out double value) {
        var sign = 1.0;
        var s = text.Trim();
        if (s.StartsWith("-", StringComparison.Ordinal)) { sign = -1; s = s[1..]; } else if (s.StartsWith("+", StringComparison.Ordinal)) s = s[1..];
        var parts = s.Split([' '], StringSplitOptions.RemoveEmptyEntries);
        if (parts.Length == 2 && double.TryParse(parts[0], NumberStyles.AllowDecimalPoint, CultureInfo.InvariantCulture, out var whole) && TryFraction(parts[1], out var f)) { value = sign * (whole + f); return true; }
        if (parts.Length == 1 && TryFraction(parts[0], out var only)) { value = sign * only; return true; }
        if (parts.Length == 1 && double.TryParse(parts[0], NumberStyles.Float, CultureInfo.InvariantCulture, out var n)) { value = sign * n; return true; }
        value = 0; return false;
    }

    private static bool TryFraction(string text, out double value) {
        var p = text.Split('/');
        if (p.Length == 2 && double.TryParse(p[0], NumberStyles.None, CultureInfo.InvariantCulture, out var a) && double.TryParse(p[1], NumberStyles.None, CultureInfo.InvariantCulture, out var b) && b != 0) { value = a / b; return true; }
        value = 0; return false;
    }
}

[JsonConverter(typeof(StringEnumConverter))]
public enum PortableScalarKind { Length, Angle }


public sealed record FamilyModelDiagnostic(string Code, string Path, string Message);

public sealed record FamilyModelParseResult(FamilyModel? Value, IReadOnlyList<FamilyModelDiagnostic> Diagnostics);

public static class FamilyModelJson {
    public static readonly JsonSerializerSettings Settings = new() {
        MissingMemberHandling = MissingMemberHandling.Error,
        NullValueHandling = NullValueHandling.Ignore,
        Formatting = Formatting.Indented
    };

    public static FamilyModelParseResult Parse(string json, Func<string, FamilyModelConnector, bool>? existingConnector = null) {
        try {
            var token = JToken.Parse(json, new JsonLoadSettings { DuplicatePropertyNameHandling = DuplicatePropertyNameHandling.Error });
            if (token is JObject o) {
                o.Remove("$schema");
                YesNoValue.Canonicalize(o);
            }
            var model = token.ToObject<FamilyModel>(JsonSerializer.Create(Settings))
                        ?? throw new JsonSerializationException("Family model deserialized to null.");
            var diagnostics = FamilyModelMacros.Expand(model, existingConnector);
            if (diagnostics.Count > 0) return new FamilyModelParseResult(null, diagnostics);
            return new FamilyModelParseResult(model, FamilyModelValidator.Validate(model));
        } catch (JsonException ex) {
            return new FamilyModelParseResult(null, [new FamilyModelDiagnostic(FamilyModelDiagnosticCodes.InvalidJson, "$", ex.Message)]);
        }
    }

    public static string Serialize(FamilyModel model) => JsonConvert.SerializeObject(model, Settings);

    public static string? FindModel(string directory, string name, string schemaPath) {
        var matches = Directory.EnumerateFiles(directory, "*.json").Where(path => {
            try {
                return JToken.Parse(File.ReadAllText(path)) is JObject o
                       && o["$schema"] is JValue { Value: string schema } && schema.EndsWith(schemaPath, StringComparison.OrdinalIgnoreCase)
                       && o["family"] is JObject family && family["name"] is JValue { Value: string declared } && declared == name;
            } catch (JsonException) {
                return false;
            }
        }).OrderBy(path => path, StringComparer.Ordinal).ToList();
        return matches.Count switch {
            0 => null,
            1 => matches[0],
            _ => throw new InvalidOperationException($"Nested family '{name}' matches {matches.Count} family models: {string.Join(", ", matches.Select(Path.GetFileName))}.")
        };
    }
}

public static class FamilyModelMacros {
    public static readonly string[] PrismSuffixes = [".left", ".right", ".front", ".back", ".top"];

    public static IReadOnlyList<FamilyModelDiagnostic> Expand(FamilyModel m, Func<string, FamilyModelConnector, bool>? existingConnector = null) {
        var d = new List<FamilyModelDiagnostic>();
        foreach (var (name, detail) in m.Details.Where(p => p.Value.Family is null && p.Value.Curves is { Count: > 1 }).ToList()) {
            var names = Enumerable.Range(1, detail.Curves!.Count).Select(i => $"{name}.loop-{i}").ToList();
            if (names.Any(m.Details.ContainsKey)) {
                d.Add(new(FamilyModelDiagnosticCodes.MacroNameCollision, $"$.details.{name}", "Generated loop name is already declared."));
                continue;
            }
            m.Details.Remove(name);
            for (var i = 0; i < names.Count; i++)
                m.Details[names[i]] = new FamilyModelDetail { View = detail.View, Curves = [detail.Curves[i]], Visible = detail.Visible, Align = detail.Align };
        }
        foreach (var (slug, f) in m.Forms.Where(f => f.Value.Kind != FormKind.Extrusion).ToList()) {
            var path = $"$.forms.{slug}";
            var prism = f.Kind == FormKind.Prism;
            Forbid(path, d, ("sketchPlane", f.SketchPlane != null), ("profile", f.Profile != null), ("start", f.Start != null), ("end", f.End != null),
                (prism ? "diameter" : "width", prism ? f.Diameter != null : f.Width != null), (prism ? "" : "depth", !prism && f.Depth != null));
            var missing = prism
                ? new[] { ("width", f.Width is null), ("depth", f.Depth is null), ("height", f.Height is null), ("center", f.Center is null), ("bottom", f.Bottom is null) }
                : [("diameter", f.Diameter is null), ("height", f.Height is null), ("center", f.Center is null), ("bottom", f.Bottom is null)];
            foreach (var (slot, absent) in missing) if (absent) d.Add(new(FamilyModelDiagnosticCodes.Required, $"{path}.{slot}", $"{f.Kind} needs {slot}."));
            if (f.Center is { Count: not 2 }) d.Add(new(FamilyModelDiagnosticCodes.CenterTwoPlanes, $"{path}.center", "Two plane names."));
            if (d.Count > 0) continue;

            var (a, b, bot) = (f.Center![0], f.Center[1], f.Bottom!);
            var h = f.Height!.Value;
            var names = (prism ? PrismSuffixes : [".top"]).Select(s => slug + s)
                .Concat(prism ? [".eq-lr", ".eq-fb", ".width", ".depth", ".height"] : [".height"]).ToList();
            foreach (var n in names.Where(n => m.RefPlanes.ContainsKey(n) || m.Datums.ContainsKey(n) || m.Dimensions.ContainsKey(n)))
                d.Add(new(FamilyModelDiagnosticCodes.MacroNameCollision, path, $"'{n}' is already declared; the macro would emit it."));
            if (d.Count > 0) continue;

            if (prism) {
                var (w, dp) = (f.Width!.Value, f.Depth!.Value);
                var (hw, hd) = (Seed(m, w) / 2, Seed(m, dp) / 2);
                m.RefPlanes[slug + ".left"] = new FamilyModelRefPlane { Normal = Axis.PlusX, At = PortableLength.FromFeet(-hw) };
                m.RefPlanes[slug + ".right"] = new FamilyModelRefPlane { Normal = Axis.PlusX, At = PortableLength.FromFeet(hw) };
                m.RefPlanes[slug + ".front"] = new FamilyModelRefPlane { Normal = Axis.PlusY, At = PortableLength.FromFeet(-hd) };
                m.RefPlanes[slug + ".back"] = new FamilyModelRefPlane { Normal = Axis.PlusY, At = PortableLength.FromFeet(hd) };
                m.Dimensions[slug + ".eq-lr"] = new FamilyModelDim { Between = [slug + ".left", a, slug + ".right"], Equality = true };
                m.Dimensions[slug + ".eq-fb"] = new FamilyModelDim { Between = [slug + ".front", b, slug + ".back"], Equality = true };
                m.Dimensions[slug + ".width"] = Driven([slug + ".left", slug + ".right"], w, null);
                m.Dimensions[slug + ".depth"] = Driven([slug + ".front", slug + ".back"], dp, null);
            }
            m.RefPlanes[slug + ".top"] = new FamilyModelRefPlane { Normal = Axis.PlusZ, At = PortableLength.FromFeet(Seed(m, h)) };
            m.Dimensions[slug + ".height"] = Driven([bot, slug + ".top"], h, StockView.Front);
            var loop = prism
                ? new FamilyModelLoop { Curves = new[] { ".left", ".back", ".right", ".front" }.Select(s => new FamilyModelSketchCurve { Kind = CurveKind.Line, On = slug + s }).ToList() }
                : new FamilyModelLoop { Curves = [new FamilyModelSketchCurve { Kind = CurveKind.Circle, Center = [a, b], Diameter = f.Diameter }] };
            m.Forms[slug] = new FamilyModelForm {
                Kind = FormKind.Extrusion, Void = f.Void, Subcategory = f.Subcategory, Material = f.Material, Visible = f.Visible, Visibility = f.Visibility,
                SketchPlane = bot, Start = bot, End = slug + ".top", Profile = [loop]
            };
        }
        foreach (var c in m.Connectors.Values)
            for (var i = 0; i < c.At.Count; i++)
                if (ConnectorAt.TryMidway(c.At[i], out var ma, out var mb)) c.At[i] = ConnectorAt.Midway(ma, mb);
        foreach (var (slug, c) in m.Connectors.ToList()) {
            if (c.Domain is not (ConnectorDomain.Duct or ConnectorDomain.Pipe)) {
                if (c.Stub is not null) d.Add(new(FamilyModelDiagnosticCodes.SlotNotLegalForKind, $"$.connectors.{slug}.stub", "Only a Duct or Pipe connector has a stub."));
            } else if (existingConnector?.Invoke(slug, c) == true) {
            } else if (c.On.StartsWith("line:", StringComparison.Ordinal)) LineStub(m, slug, c, d);
            else if (StubOf(m, slug, c) is not { } stub) Stub(m, slug, c, d);
            else if (c.Stub is { } depth) Restub(m, slug, c, stub, depth, d);
        }
        return d;
    }

    public static readonly PortableLength DefaultStubDepth = PortableLength.Parse("2in");

    public static string? StubOf(FamilyModel m, string slug, FamilyModelConnector c) {
        if (m.Forms.ContainsKey(slug + ".stub")) return slug + ".stub";
        var at = new HashSet<string>(c.At, StringComparer.Ordinal);
        var eq = m.Dimensions.Values.Where(x => x.Equality == true && x.Between.Count == 3).Select(x => x.Between).ToList();
        string? Middle(string a, string b) => eq.Where(x => x.Contains(a) && x.Contains(b)).Select(x => x.First(n => n != a && n != b)).FirstOrDefault(at.Contains);
        static bool Same(PortableLength? a, PortableLength? b) => a is { } x && b is { } y &&
            (x.IsParameter || y.IsParameter ? x.Parameter == y.Parameter : Math.Abs(x.Feet!.Value - y.Feet!.Value) < 1e-6);
        bool Apart(string a, string b, PortableLength? size) => a != b && m.Dimensions.Values.Any(x => x.Equality != true && x.Between.Count == 2 &&
            x.Between.Contains(a) && x.Between.Contains(b) && Same(x.Label is { } label ? new PortableLength(label, null, "param:" + label) : x.Locked, size));
        var round = c.Shape is null or ConnectorShape.Round;
        return m.Forms.FirstOrDefault(e => e.Value is { Kind: FormKind.Extrusion, Profile: [{ Curves: var curves }] } f && f.Void != true && (f.End == c.On || f.Start == c.On) && (
            round ? curves is [{ Kind: CurveKind.Circle, Center: { Count: 2 } centre, Diameter: var diameter }] && at.SetEquals(centre) && Same(diameter, c.Diameter)
            : curves.Count == 4 && curves.All(x => x.On is not null) && Middle(curves[0].On!, curves[2].On!) is { } p && Middle(curves[1].On!, curves[3].On!) is { } q && p != q &&
              ((Apart(curves[0].On!, curves[2].On!, c.Width) && Apart(curves[1].On!, curves[3].On!, c.Height)) ||
               (Apart(curves[0].On!, curves[2].On!, c.Height) && Apart(curves[1].On!, curves[3].On!, c.Width))))).Key;
    }

    private static void Restub(FamilyModel m, string slug, FamilyModelConnector c, string stub, PortableLength depth, List<FamilyModelDiagnostic> d) {
        var form = m.Forms[stub];
        var back = form.End == c.On ? form.Start ?? form.SketchPlane : form.End;
        var held = m.Dimensions.Where(x => x.Value.Equality != true && x.Value.Between.Count == 2 && x.Value.Between.Contains(c.On) && x.Value.Between.Contains(back!)).ToList();
        var before = d.Count;
        string Refuse(string why) => $"Connector '{slug}' already has its stub (form '{stub}'), {why}";
        if (back is null || back == c.On || held.Count != 1)
            d.Add(new(FamilyModelDiagnosticCodes.SlotNotLegalForKind, $"$.connectors.{slug}.stub", Refuse($"and no single dimension between '{c.On}' and '{back}' holds its depth. Change that form or its dimensions instead of restating stub.")));
        else if (depth.IsParameter) m.Dimensions[held[0].Key] = Driven(held[0].Value.Between, depth, held[0].Value.View);
        else if (held[0].Value.Locked is not { Feet: { } now } || Math.Abs(now - depth.Feet!.Value) > 1e-6)
            d.Add(new(FamilyModelDiagnosticCodes.SlotNotLegalForKind, $"$.connectors.{slug}.stub", Refuse($"whose depth dimension '{held[0].Key}' holds {(held[0].Value.Label is { } label ? $"parameter '{label}'" : held[0].Value.Locked?.Text)}. A literal depth cannot move an existing plane: restate stub as a `param:` length, which drives it, or change that parameter.")));
        if (d.Count == before) c.Stub = null;
    }

    private static void LineStub(FamilyModel m, string slug, FamilyModelConnector c, List<FamilyModelDiagnostic> d) {
        var path = $"$.connectors.{slug}";
        var line = c.On.LastIndexOf('.') > 5 ? c.On[5..c.On.LastIndexOf('.')] : c.On[5..];
        if (c.Stub is not null) d.Add(new(FamilyModelDiagnosticCodes.SlotNotLegalForKind, $"{path}.stub", "A connector on a reference line end has the line as its stub; the line's length is the stub depth."));
        // TODO: 2026-12-21 Add cylindrical line-end stubs before supporting moving round discharges.
        if (c.Shape != ConnectorShape.Rectangular || c.Width is null || c.Height is null || !c.On.EndsWith(".end", StringComparison.Ordinal)) {
            d.Add(new(FamilyModelDiagnosticCodes.SlotNotLegalForKind, path, "A Duct or Pipe connector on a reference line is a Rectangular Duct connector on the line's end with width and height; the line is its stub."));
            return;
        }
        if (!m.RefLines.TryGetValue(line, out var host) || m.RefPlanes.ContainsKey(line + ".w1")) return;
        if (Centre(m, host.On) is { } centre) Pair(m, line, "w", (host.On, centre), c.Width.Value, line + ".width");
    }

    private static void Pair(FamilyModel m, string prefix, string key, (string Name, (Axis Axis, double Coord) Plane) centre, PortableLength size, string sizeDim) {
        var (axis, coord) = centre.Plane;
        var normal = (Axis)(((int)axis - (int)Axis.X) * 2);
        var half = Seed(m, size) / 2;
        m.RefPlanes[$"{prefix}.{key}1"] = new FamilyModelRefPlane { Normal = normal, At = PortableLength.FromFeet(coord - half) };
        m.RefPlanes[$"{prefix}.{key}2"] = new FamilyModelRefPlane { Normal = normal, At = PortableLength.FromFeet(coord + half) };
        m.Dimensions[$"{prefix}.eq-{key}"] = new FamilyModelDim { Between = [$"{prefix}.{key}1", centre.Name, $"{prefix}.{key}2"], Equality = true };
        m.Dimensions[sizeDim] = Driven([$"{prefix}.{key}1", $"{prefix}.{key}2"], size, null);
    }

    private static void Stub(FamilyModel m, string slug, FamilyModelConnector c, List<FamilyModelDiagnostic> d) {
        var path = $"$.connectors.{slug}";
        var s = slug + ".stub";
        var before = d.Count;
        var round = c.Shape is null or ConnectorShape.Round;
        foreach (var (slot, absent) in round ? new[] { ("diameter", c.Diameter is null) } : [("width", c.Width is null), ("height", c.Height is null)])
            if (absent) d.Add(new(FamilyModelDiagnosticCodes.Required, $"{path}.{slot}", $"A stub is sized by the connector's {slot}."));
        if (c.At.Count != 2) d.Add(new(FamilyModelDiagnosticCodes.CenterTwoPlanes, $"{path}.at", "Two positioning planes that cross on the connector plane."));
        var on = m.RefPlanes.TryGetValue(c.On, out var onPlane) ? (Normal: onPlane.Normal, At: onPlane.At.Feet ?? 0)
            : m.Datums.TryGetValue(c.On, out var onDatum) && onDatum.IsLevel == true ? (Normal: Axis.PlusZ, At: 0d) : ((Axis Normal, double At)?)null;
        if (on is null) d.Add(new(FamilyModelDiagnosticCodes.UnknownReference, $"{path}.on", $"A Duct or Pipe connector's stub runs behind it, so '{c.On}' must be a declared refPlane or a level; a template plane's normal has no sign."));
        var at = c.At.Select(entry => (Name: entry, Plane: Centre(m, entry))).ToList();
        foreach (var (name, _) in at.Where(a => a.Plane is null)) d.Add(new(FamilyModelDiagnosticCodes.UnknownReference, $"{path}.at", $"No declared plane '{name}'."));
        var names = new[] { s, s + ".depth" }.Concat(round ? [] : new[] { ".w1", ".w2", ".h1", ".h2", ".eq-w", ".eq-h", ".width", ".height" }.Select(x => s + x));
        foreach (var n in names.Where(n => m.RefPlanes.ContainsKey(n) || m.Datums.ContainsKey(n) || m.Dimensions.ContainsKey(n) || m.Forms.ContainsKey(n)))
            d.Add(new(FamilyModelDiagnosticCodes.MacroNameCollision, path, $"'{n}' is already declared; the stub would emit it."));
        if (d.Count > before) return;

        var depth = c.Stub ?? DefaultStubDepth;
        FamilyModelLoop loop;
        if (round) loop = new FamilyModelLoop { Curves = [new FamilyModelSketchCurve { Kind = CurveKind.Circle, Center = [.. c.At], Diameter = c.Diameter }] };
        else {
            var onAxis = on!.Value.Normal.Unsigned();
            var heightAxis = onAxis == Axis.Z ? Axis.Y : Axis.Z;
            var h = at.FirstOrDefault(a => a.Plane!.Value.Axis == heightAxis);
            var w = at.FirstOrDefault(a => a.Name != h.Name);
            if (h.Plane is null || w.Plane is null || w.Plane.Value.Axis == onAxis || w.Plane.Value.Axis == heightAxis) {
                d.Add(new(FamilyModelDiagnosticCodes.CenterParallel, $"{path}.at", "A rectangular stub needs on and the two at planes on three different axes."));
                return;
            }
            Pair(m, s, "w", (w.Name, w.Plane.Value), c.Width!.Value, s + ".width");
            Pair(m, s, "h", (h.Name, h.Plane.Value), c.Height!.Value, s + ".height");
            loop = new FamilyModelLoop { Curves = new[] { ".w1", ".h1", ".w2", ".h2" }.Select(x => new FamilyModelSketchCurve { Kind = CurveKind.Line, On = s + x }).ToList() };
        }
        m.RefPlanes[s] = new FamilyModelRefPlane { Normal = on!.Value.Normal, At = PortableLength.FromFeet(on.Value.At - Seed(m, depth)) };
        m.Dimensions[s + ".depth"] = Driven([c.On, s], depth, null);
        m.Forms[s] = new FamilyModelForm { Kind = FormKind.Extrusion, SketchPlane = c.On, Start = s, End = c.On, Profile = [loop] };
        c.Stub = null;
    }

    private static (Axis Axis, double Coord)? Centre(FamilyModel m, string entry) {
        if (ConnectorAt.TryMidway(entry, out var a, out var b))
            return Centre(m, a) is { } pa && Centre(m, b) is { } pb ? (pa.Axis, (pa.Coord + pb.Coord) / 2) : null;
        if (m.RefPlanes.TryGetValue(entry, out var plane))
            return (plane.Normal.Unsigned(), (plane.At.Feet ?? 0) * (plane.Normal is Axis.MinusX or Axis.MinusY or Axis.MinusZ ? -1 : 1));
        return m.Datums.TryGetValue(entry, out var datum) ? (datum.Normal.Unsigned(), 0) : null;
    }

    private static FamilyModelDim Driven(List<string> between, PortableLength driver, StockView? view) =>
        driver.IsParameter ? new FamilyModelDim { Between = between, Label = driver.Parameter, View = view } : new FamilyModelDim { Between = between, Locked = driver, View = view };

    private static double Seed(FamilyModel m, PortableLength driver) {
        if (driver.Feet is { } feet) return feet;
        if (m.Parameters.TryGetValue(driver.Parameter!, out var p) && p.Value is { Kind: PortableValueKind.Length, Number: { } n }) return n;
        return 1.0;
    }

    private static void Forbid(string path, List<FamilyModelDiagnostic> d, params (string Slot, bool Present)[] slots) {
        foreach (var (slot, present) in slots) if (present && slot.Length > 0) d.Add(new(FamilyModelDiagnosticCodes.SlotNotLegalForKind, $"{path}.{slot}", $"{slot} is not a slot of this kind."));
    }
}

internal static class KeyValuePairDeconstruct {
    public static void Deconstruct<TKey, TValue>(this KeyValuePair<TKey, TValue> pair, out TKey key, out TValue value) {
        key = pair.Key;
        value = pair.Value;
    }
}
