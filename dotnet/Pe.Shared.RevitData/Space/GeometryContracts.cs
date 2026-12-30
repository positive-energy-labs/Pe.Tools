using System.ComponentModel;
using System.Numerics;

namespace Pe.Shared.RevitData.Space;

/// <summary>Geometry primitive origin classification for spatial meshes and 2D curves.</summary>
/// <finds>prim kind, solid, mesh, curve2d</finds>
/// <stability>stable</stability>
[Description(
    "What a triangle came from. Curve2D is a DWG 2D layer raised into a vertical\n" +
    "ribbon; it is never an obstructor unless a filter names it.\n            ")]
public enum PrimKind {
    Solid, Mesh, Curve2D,
    Element
}

[Description("Which document a partition reads. One partition per source.")]
public enum SourceKind { Host, RevitLink, IfcLink }

/// <summary>Flags identifying whether a primitive acts as a floor or overhead boundary for height probes.</summary>
/// <finds>height role, floor, overhead, ceiling</finds>
/// <stability>stable</stability>
[Description(
    "Architectural height authority, independent of collision geometry. None means never a height.\n" +
    "ByGeometry is an element with no category role (an IFC proxy slab or roof is a nameless Generic\n" +
    "Model) whose triangles answer for it, per HeightRoles.\n            ")]
[Flags]
public enum HeightRole { None = 0, Floor = 1, Overhead = 2, ByGeometry = 4 }

/// <summary>Selects whether a vertical probe checks arbitrary obstructions or architectural room heights.</summary>
/// <finds>probe purpose, obstructions, room heights</finds>
/// <stability>stable</stability>
public enum ProbePurpose { Obstructions, RoomHeights }

[Description(
    "How far a 2D DWG layer was raised and why. A ribbon is an assumption wearing geometry, so the\n" +
    "assumption travels on the row and into the Handle. Heights are per polyline, so one row holds\n" +
    "the tallest band it emitted and the distinct reasons behind all of them.\n            ")]
public sealed record Extrusion(double MaxHeightFt, IReadOnlyList<string> Reasons);

[Description(
    "One element's triangles. Box is their tight bounds. Extent also holds the box Revit reports for the whole element,\n" +
    "so it covers faces the triangles miss. Null means no independent box, or a failed or partial read.")]
public sealed record PrimRow(
    int Source,
    long ElementId,
    string UniqueId,
    string Category,
    PrimKind Kind,
    Aabb Box,
    int Triangles,
    string? Layer = null,
    Extrusion? Extrusion = null,
    HeightRole HeightRole = HeightRole.None,
    Aabb? Extent = null
) {
    [Newtonsoft.Json.JsonIgnore] public string? Proposal { get; init; }
}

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

[Description(
    "The address of one element. Enough for the host to select it. Proposal names the design-alternative\n" +
    "            edit the geometry comes from: a moved or replaced subject keeps its UniqueId; an added shape has an empty UniqueId and\n" +
    "            ElementId 0, never a minted Revit identity.")]
public sealed record Handle(
    string DocumentKey,
    long ElementId,
    string UniqueId,
    long? LinkInstanceId,
    string Category,
    PrimKind Kind,
    string? Layer = null,
    Extrusion? Extrusion = null,
    HeightRole HeightRole = HeightRole.None,
    string? LinkInstanceUniqueId = null,
    [property: Newtonsoft.Json.JsonProperty(NullValueHandling = Newtonsoft.Json.NullValueHandling.Ignore)] string? Proposal = null
);

[Description(
    "The options a verb actually ran with, after defaults were applied. Never null and never a\n" +
    "silence: a caller who passed no filter reads back Kinds: [Solid, Mesh] and the sources\n" +
    "and categories spelled out. This is the gate that was in force, not the outcome; what the\nverb then had to touch is Searched.\n            ")]
public sealed record Resolved(
    IReadOnlyList<SourceKind> Sources,
    IReadOnlyList<string> Categories,
    IReadOnlyList<PrimKind> Kinds,
    IReadOnlyList<string> Layers,
    IReadOnlyList<SubjectExclusion> Exclusions,
    Aabb? Scope = null,
    IReadOnlyList<IReadOnlyList<double>>? Reach = null,
    SpaceDetail Detail = SpaceDetail.Mesh,
    bool AcquisitionRequested = true
);

public sealed record Filter(
    IReadOnlyList<SourceKind>? Sources = null,
    IReadOnlyList<string>? Categories = null,
    IReadOnlyList<PrimKind>? Kinds = null,
    IReadOnlyList<string>? Layers = null,
    IReadOnlyList<SubjectExclusion>? Exclusions = null
) {
    public static readonly Filter Default = new();

    public IReadOnlyList<string>? ProposalExclusions { get; init; }

    public bool Wants(SourceKind kind) => this.Sources is null || this.Sources.Contains(kind);

    public bool Wants(PrimRow row, string documentKey, Placement placement) =>
        (this.Kinds is null ? row.Kind is PrimKind.Solid or PrimKind.Mesh : this.Kinds.Contains(row.Kind))
        && (this.Categories is null || this.Categories.Contains(row.Category, StringComparer.OrdinalIgnoreCase))
        && (this.Layers is null || Matches(row.Layer, this.Layers))
        && (this.Exclusions is null || !this.Exclusions.Any(e => e.DocumentKey == documentKey && e.Placement == placement && e.SubjectUniqueId == row.UniqueId))
        && (this.ProposalExclusions is null || row.Proposal is null || !this.ProposalExclusions.Contains(row.Proposal));

    private static bool Matches(string? layer, IReadOnlyList<string> patterns) {
        if (layer is null) return false;
        foreach (var p in patterns) {
            if (p.Length > 0 && p[^1] == '*') {
                if (layer.StartsWith(p[..^1], StringComparison.OrdinalIgnoreCase)) return true;
            } else if (string.Equals(layer, p, StringComparison.OrdinalIgnoreCase)) {
                return true;
            }
        }

        return false;
    }
}

[Description("How much of the world the verb had to touch to answer. The honesty counter.")]
public sealed record Searched(
    int Docs,
    int Categories,
    int Candidates,
    int Examined,
    int Skipped
);
