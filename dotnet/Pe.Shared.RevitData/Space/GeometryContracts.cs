using System.Numerics;

namespace Pe.Revit.Space;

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
);

/// <summary>Axis-aligned bounds in host internal feet.</summary>
public readonly record struct Aabb(
    double MinX,
    double MinY,
    double MinZ,
    double MaxX,
    double MaxY,
    double MaxZ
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

    internal double CoverageBy(Aabb drawn) {
        var spans = new[] { this.MaxX - this.MinX, this.MaxY - this.MinY, this.MaxZ - this.MinZ };
        var axis = Array.IndexOf(spans, spans.Max());
        var extent = axis == 0 ? drawn.MaxX - drawn.MinX : axis == 1 ? drawn.MaxY - drawn.MinY : drawn.MaxZ - drawn.MinZ;
        return spans[axis] > 0 ? extent / spans[axis] : 1;
    }

    internal double DistanceSquared(Aabb b) {
        static double Gap(double minA, double maxA, double minB, double maxB) => Math.Max(0, Math.Max(minA - maxB, minB - maxA));
        var x = Gap(this.MinX, this.MaxX, b.MinX, b.MaxX);
        var y = Gap(this.MinY, this.MaxY, b.MinY, b.MaxY);
        var z = Gap(this.MinZ, this.MaxZ, b.MinZ, b.MaxZ);
        return x * x + y * y + z * z;
    }

    internal bool Contains(Aabb o) =>
        this.MinX <= o.MinX && this.MaxX >= o.MaxX && this.MinY <= o.MinY && this.MaxY >= o.MaxY && this.MinZ <= o.MinZ && this.MaxZ >= o.MaxZ;

    public bool Overlaps(Aabb o) =>
        this.MinX <= o.MaxX && this.MaxX >= o.MinX
        && this.MinY <= o.MaxY && this.MaxY >= o.MinY
        && this.MinZ <= o.MaxZ && this.MaxZ >= o.MinZ;
}

// LinkInstanceId is the link instance's session-local ElementId: payload for a Revit call, never identity.
// LinkInstanceUniqueId is its UniqueId, the SubjectRef placement of an element seen through that link (ADR 0035 rule 2).
/// <summary>The address of one element. Enough for the host to select it.</summary>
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
    string? LinkInstanceUniqueId = null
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
    string Representation = "native-mesh",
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
        && (this.Exclusions is null || !this.Exclusions.Any(e => e.DocumentKey == documentKey && e.Placement == placement && e.SubjectUniqueId == row.UniqueId));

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
