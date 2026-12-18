using System.Numerics;

namespace Pe.Shared.RevitData.Space;

/// <summary>
///     What a triangle came from. <see cref="Curve2D" /> is a DWG 2D layer raised into a vertical
///     ribbon; it is never an obstructor unless a filter names it.
/// </summary>
public enum PrimKind {
    Solid, Mesh, Curve2D,
    // Scene primitive addresses have native element identity without claiming a tessellated body kind.
    // Query ingestion never emits this kind; SceneElement.Representation owns the scene shape.
    Element
}

/// <summary>Which document a partition reads. One partition per source.</summary>
public enum SourceKind { Host, RevitLink, IfcLink }

/// <summary>
///     Architectural height authority, independent of collision geometry. None means never a height.
///     <see cref="ByGeometry" /> is an element with no category role (an IFC proxy slab or roof is a nameless Generic
///     Model) whose triangles answer for it, per <see cref="HeightRoles" />.
/// </summary>
[Flags]
public enum HeightRole { None = 0, Floor = 1, Overhead = 2, ByGeometry = 4 }

public enum ProbePurpose { Obstructions, RoomHeights }

/// <summary>
///     How far a 2D DWG layer was raised and why. A ribbon is an assumption wearing geometry, so the
///     assumption travels on the row and into the Handle. Heights are per polyline, so one row holds
///     the tallest band it emitted and the distinct reasons behind all of them.
/// </summary>
public sealed record Extrusion(double MaxHeightFt, IReadOnlyList<string> Reasons);

/// <summary>
///     One row per ingested element, except a DWG import, which owns one row per layer so a filter
///     can name a layer and a Handle can report one. <see cref="Layer" /> and
///     <see cref="Extrusion" /> are null on every Solid and Mesh row.
/// </summary>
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
    HeightRole HeightRole = HeightRole.None
) {
    /// <summary>Engine-only tag naming the proposed edit this row's geometry comes from; copied onto <see cref="Handle.Proposal" />.</summary>
    [Newtonsoft.Json.JsonIgnore] public string? Proposal { get; init; }
}

/// <summary>Axis-aligned bounds in host internal feet. Every coordinate is required on the wire: a missing one would
/// read as zero, so <c>{}</c> would arrive as a point box at the origin and prove absence there.</summary>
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

// LinkInstanceId is the link instance's session-local ElementId: payload for a Revit call, never identity.
// LinkInstanceUniqueId is its UniqueId, the SubjectRef placement of an element seen through that link (ADR 0035 rule 2).
/// <summary>The address of one element. Enough for the host to select it. <see cref="Proposal" /> names the design-alternative
/// edit the geometry comes from: a moved or replaced subject keeps its UniqueId; an added shape has an empty UniqueId and
/// ElementId 0, never a minted Revit identity.</summary>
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

/// <summary>
///     The options a verb actually ran with, after defaults were applied. Never null and never a
///     silence: a caller who passed no filter reads back <c>Kinds: [Solid, Mesh]</c> and the sources
///     and categories spelled out. This is the gate that was in force, not the outcome; what the
///     verb then had to touch is <see cref="Searched" />.
/// </summary>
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

/// <summary>What a verb is allowed to look at. Null means no restriction on that axis.</summary>
public sealed record Filter(
    IReadOnlyList<SourceKind>? Sources = null,
    IReadOnlyList<string>? Categories = null,
    IReadOnlyList<PrimKind>? Kinds = null,
    IReadOnlyList<string>? Layers = null,
    IReadOnlyList<SubjectExclusion>? Exclusions = null
) {
    public static readonly Filter Default = new();

    /// <summary>Engine-only: drops geometry by proposed edit id, the only way to ask "everything except my proposed pipe"
    /// since an added shape has no UniqueId to name in <see cref="Exclusions" />. Never on a live op's wire: the replay
    /// engine copies it from <c>SpaceReplayQuestion.ProposalExclusions</c>, and only proposal rows carry an id to match.</summary>
    public IReadOnlyList<string>? ProposalExclusions { get; init; }

    public bool Wants(SourceKind kind) => this.Sources is null || this.Sources.Contains(kind);

    /// <summary>
    ///     A null Kinds means the two obstructing kinds, never Curve2D: a DWG ribbon has to be asked
    ///     for by name. A set Layers means only rows carrying a matching layer, which excludes every
    ///     Solid and Mesh row by construction. Exclusions drops document-qualified placed elements, which
    ///     is the only way to ask "everything except me": a duct swept along its own centerline
    ///     otherwise reports itself, and dropping its whole category drops every other duct too.
    ///     ponytail: linear scan of the exclusion list per row. It holds one duct and its fittings,
    ///     not a thousand; make it a HashSet when someone excludes a whole system.
    /// </summary>
    public bool Wants(PrimRow row, string documentKey, Placement placement) =>
        (this.Kinds is null ? row.Kind is PrimKind.Solid or PrimKind.Mesh : this.Kinds.Contains(row.Kind))
        && (this.Categories is null || this.Categories.Contains(row.Category, StringComparer.OrdinalIgnoreCase))
        && (this.Layers is null || Matches(row.Layer, this.Layers))
        && (this.Exclusions is null || !this.Exclusions.Any(e => e.DocumentKey == documentKey && e.Placement == placement && e.SubjectUniqueId == row.UniqueId))
        && (this.ProposalExclusions is null || row.Proposal is null || !this.ProposalExclusions.Contains(row.Proposal));

    /// <summary>Exact name or a trailing-star prefix, case insensitive. No other wildcard.</summary>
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

/// <summary>How much of the world the verb had to touch to answer. The honesty counter.</summary>
public sealed record Searched(
    int Docs,
    int Categories,
    int Candidates,
    int Examined,
    int Skipped
);
