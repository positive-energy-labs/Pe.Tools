using System.Numerics;
using System.ComponentModel;
using System.Runtime.Serialization;

namespace Pe.Shared.RevitData.Space;

[Description("Overview acquires no native geometry. Every other choice is detailed and may retain substantial native memory.")]
public enum SceneContextRepresentation {
    [EnumMember(Value = "overview")] Overview,
    [EnumMember(Value = "none")] None,
    [EnumMember(Value = "meshes")] Meshes
}
public enum SceneRepresentation {
    [EnumMember(Value = "mesh")] Mesh,
    [EnumMember(Value = "oriented-box")] OrientedBox,
    [EnumMember(Value = "run")] Run
}
public enum SceneRunShape {
    [EnumMember(Value = "round")] Round,
    [EnumMember(Value = "rectangular")] Rectangular,
    [EnumMember(Value = "oval")] Oval
}
public enum SceneBoxFrame {
    [EnumMember(Value = "bounds")] Bounds,
    [EnumMember(Value = "symbol")] Symbol
}
public sealed record SceneRequest(
    IReadOnlyList<long>? ElementIds = null,
    [property: Description("Reach: context is what lies within this distance of each focus element's own box, never a crop around the whole focus.")]
    double ContextPaddingFt = 15,
    int MaxTriangles = 1500000,
    Aabb? Bounds = null,
    bool FocusOnly = false,
    SceneContextRepresentation ContextRepresentation = SceneContextRepresentation.Overview,
    Region? Region = null,
    int? SliceMaxElements = null,
    double? SliceMaxMilliseconds = null,
    IReadOnlyList<string>? UniqueIds = null,
    IReadOnlyList<SubjectExclusion>? LinkedFocus = null,
    bool YieldOnLimit = false,
    string? Resume = null,
    bool Picture = false
);

/// <summary>Axis-aligned bounding box in host internal feet (MinX..MaxZ).</summary>
/// <finds>aabb, bounding box, bounds, extents</finds>
/// <stability>stable</stability>
[Description(
    "Axis-aligned bounds in host internal feet. Every coordinate is required on the wire: a missing one would\n" +
    "            read as zero, so {} would arrive as a point box at the origin and prove absence there.")]
public readonly record struct Aabb(
    [property: Newtonsoft.Json.JsonProperty(Required = Newtonsoft.Json.Required.Always)] double MinX,
    [property: Newtonsoft.Json.JsonProperty(Required = Newtonsoft.Json.Required.Always)] double MinY,
    [property: Newtonsoft.Json.JsonProperty(Required = Newtonsoft.Json.Required.Always)] double MinZ,
    [property: Newtonsoft.Json.JsonProperty(Required = Newtonsoft.Json.Required.Always)] double MaxX,
    [property: Newtonsoft.Json.JsonProperty(Required = Newtonsoft.Json.Required.Always)] double MaxY,
    [property: Newtonsoft.Json.JsonProperty(Required = Newtonsoft.Json.Required.Always)] double MaxZ
) {
    public static readonly Aabb Empty = new(
        double.MaxValue, double.MaxValue, double.MaxValue,
        double.MinValue, double.MinValue, double.MinValue);

    public Aabb Include(Vector3 p) => new(
        Math.Min(this.MinX, p.X), Math.Min(this.MinY, p.Y), Math.Min(this.MinZ, p.Z),
        Math.Max(this.MaxX, p.X), Math.Max(this.MaxY, p.Y), Math.Max(this.MaxZ, p.Z));

    public Aabb Expand(double d) => new(
        this.MinX - d, this.MinY - d, this.MinZ - d,
        this.MaxX + d, this.MaxY + d, this.MaxZ + d);

    public bool Overlaps(Aabb o) =>
        this.MinX <= o.MaxX && this.MaxX >= o.MinX
        && this.MinY <= o.MaxY && this.MaxY >= o.MinY
        && this.MinZ <= o.MaxZ && this.MaxZ >= o.MinZ;
}

[Description("Which copy of a model an element sits in: the host itself, or one placed link instance of it. Numeric Revit ids are payload, never exclusion identity.")]
public sealed record Placement(
    [property: Description("The document key of the host model that was asked.")] string HostDocumentKey,
    [property: Description("UniqueId of the link instance, or null for an element of the host itself.")] string? LinkUniqueId);
[Description("One element, named the way every Space answer names it. Copy it from an answer's handle or obstruction.")]
public sealed record SubjectExclusion(
    [property: Description("The document key of the model the element belongs to: the host's, or the linked model's.")] string DocumentKey,
    Placement Placement,
    [property: Description("The element's UniqueId.")] string SubjectUniqueId);

[Description("Where to look. space.query takes kind \"box\" with box only; revit.detail.space-rows also takes kind \"room\" or \"space\" with uniqueId.")]
public sealed record Region(
    [property: Description("\"box\", or for revit.detail.space-rows \"room\" or \"space\".")] string Kind,
    [property: Description("UniqueId of the room or space, for kind room or space.")] string? UniqueId = null,
    [property: Description("[minX, minY, minZ, maxX, maxY, maxZ] in host internal feet, each min below its max.")] double[]? Box = null);
