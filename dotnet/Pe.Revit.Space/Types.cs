namespace Pe.Revit.Space;

public static class HeightRoles {
    // FOOTGUN: a floor is a triangle within 5 degrees of flat from 1.5 ft below a level plane (Knobs.FloorTolFt; Project A
    // has sunken proxy slabs at -0.45 to -1.19) to 0.5 ft above it (the island closet's Return Air duct top is at 0.25,
    // and MEP is excluded anyway). Project A Main Level's IFC slab top reads z -0.0 at level 0.
    private static readonly float FlatCos = (float)Math.Cos(5.0 * Math.PI / 180.0);
    public const double BelowLevelFt = 1.5;
    public const double AboveLevelFt = 0.5;

    // MEP runs and devices sit on and under slabs; their flat faces are never the room's floor or ceiling.
    // Ids, not the enum: this class stays pure so it runs without RevitAPI loaded.
    private static readonly HashSet<long> Mep = [
        (long)BuiltInCategory.OST_DuctCurves, (long)BuiltInCategory.OST_FlexDuctCurves, (long)BuiltInCategory.OST_DuctFitting,
        (long)BuiltInCategory.OST_DuctAccessory, (long)BuiltInCategory.OST_DuctTerminal, (long)BuiltInCategory.OST_DuctInsulations,
        (long)BuiltInCategory.OST_DuctLinings, (long)BuiltInCategory.OST_PipeCurves, (long)BuiltInCategory.OST_FlexPipeCurves,
        (long)BuiltInCategory.OST_PipeFitting, (long)BuiltInCategory.OST_PipeAccessory, (long)BuiltInCategory.OST_PipeInsulations,
        (long)BuiltInCategory.OST_Conduit, (long)BuiltInCategory.OST_ConduitFitting, (long)BuiltInCategory.OST_CableTray,
        (long)BuiltInCategory.OST_CableTrayFitting, (long)BuiltInCategory.OST_MechanicalEquipment,
        (long)BuiltInCategory.OST_ElectricalEquipment, (long)BuiltInCategory.OST_ElectricalFixtures,
        (long)BuiltInCategory.OST_LightingFixtures, (long)BuiltInCategory.OST_LightingDevices,
        (long)BuiltInCategory.OST_PlumbingFixtures, (long)BuiltInCategory.OST_PlumbingEquipment, (long)BuiltInCategory.OST_Sprinklers,
    ];

    /// <summary>Native Floors, Ceilings and Roofs by category; a DWG import and MEP never; anything else by geometry.</summary>
    public static HeightRole Of(long? categoryId, bool import) => categoryId switch {
        (long)BuiltInCategory.OST_Floors => HeightRole.Floor | HeightRole.Overhead,
        (long)BuiltInCategory.OST_Ceilings or (long)BuiltInCategory.OST_Roofs => HeightRole.Overhead,
        _ when import || categoryId is not { } c || Mep.Contains(c) => HeightRole.None,
        _ => HeightRole.ByGeometry
    };

    // Winding is not trusted, so facing is not read: a ray down meets a slab's top first, a ray up its underside.
    // Overhead reads no slope at all: Project A's vaulted IFC roof undersides slope 9.5 to 33.7 degrees and are the
    // ceiling, whose height at a point is where the ray meets it.
    private static bool Flat(Tri t) {
        var n = Vector3.Cross(t.B - t.A, t.C - t.A);
        return Math.Abs(n.Z) >= FlatCos * n.Length();
    }

    public static bool Floor(HeightRole role, Tri t, IReadOnlyList<double> levelZs) {
        if ((role & HeightRole.Floor) != 0) return true;
        if ((role & HeightRole.ByGeometry) == 0 || !Flat(t)) return false;
        var z = (t.A.Z + t.B.Z + t.C.Z) / 3.0;
        return levelZs.Any(l => z >= l - BelowLevelFt && z <= l + AboveLevelFt);
    }

    public static bool Overhead(HeightRole role) => (role & (HeightRole.Overhead | HeightRole.ByGeometry)) != 0;
}

/// <summary>
///     One triangle in host internal feet. 40 bytes.
///     ponytail: float vertices, so a stored coordinate quantizes to about 1.5e-4 ft at 1300 ft from
///     the origin. Widen to double only when a claim needs finer than 0.001 ft; that triples memory.
/// </summary>
public struct Tri {
    public Vector3 A, B, C;

    /// <summary>Index into the partition's <see cref="PrimRow" /> array. Nothing else is per triangle.</summary>
    public int Prim;

    /// <summary>
    ///     Zero area after float quantization. Ericson's closest-point routine divides by the
    ///     barycentric sum, which is exactly zero here, so a degenerate triangle in the soup is a
    ///     NaN waiting for the first sweep that touches it (palette, 2026-09-06). Dropped at ingest.
    /// </summary>
    public bool IsDegenerate => Vector3.Cross(this.B - this.A, this.C - this.A).LengthSquared() < 1e-12f;
}

/// <summary>
///     Revit-typed view of an <see cref="Aabb" />. A method on Aabb itself returning XYZ made host-contracts codegen throw
///     FileNotFoundException for RevitAPI: Newtonsoft resolves every method signature of a response type, and the offline
///     catalog process cannot load RevitAPI. Aabb is a response type, so it keeps Revit types out of its own members.
/// </summary>
internal static class AabbRevit {
    internal static double CoverageBy(this Aabb box, Aabb drawn) {
        var spans = new[] { box.MaxX - box.MinX, box.MaxY - box.MinY, box.MaxZ - box.MinZ };
        var axis = Array.IndexOf(spans, spans.Max());
        var extent = axis == 0 ? drawn.MaxX - drawn.MinX : axis == 1 ? drawn.MaxY - drawn.MinY : drawn.MaxZ - drawn.MinZ;
        return spans[axis] > 0 ? extent / spans[axis] : 1;
    }

    internal static double DistanceSquared(this Aabb box, Aabb b) {
        static double Gap(double minA, double maxA, double minB, double maxB) => Math.Max(0, Math.Max(minA - maxB, minB - maxA));
        var x = Gap(box.MinX, box.MaxX, b.MinX, b.MaxX);
        var y = Gap(box.MinY, box.MaxY, b.MinY, b.MaxY);
        var z = Gap(box.MinZ, box.MaxZ, b.MinZ, b.MaxZ);
        return x * x + y * y + z * z;
    }

    internal static bool Contains(this Aabb box, Aabb o) =>
        box.MinX <= o.MinX && box.MaxX >= o.MaxX && box.MinY <= o.MinY && box.MaxY >= o.MaxY && box.MinZ <= o.MinZ && box.MaxZ >= o.MaxZ;

    internal static XYZ[] Corners(this Aabb box) =>
        [.. from x in new[] { box.MinX, box.MaxX } from y in new[] { box.MinY, box.MaxY } from z in new[] { box.MinZ, box.MaxZ }
            select new XYZ(x, y, z)];
}

/// <summary>One original CAD curve in host internal feet, before ribbon extrusion.</summary>
public sealed record OriginalCurve(
    Handle Handle,
    IReadOnlyList<int> TraversalPath,
    string Layer,
    string Kind,
    IReadOnlyList<double[]> Points,
    OriginalArc? Arc = null
);

/// <summary>Native arc pose required to reconstruct the captured curve.</summary>
public sealed record OriginalArc(
    double[] Center,
    double Radius,
    bool IsBound,
    double[]? Start,
    double[]? End,
    double[] BasisX,
    double[] BasisY,
    double[] Normal,
    double? StartParameter,
    double? EndParameter
);

/// <summary>A geometry-read failure. Path is the ordinal path reached before the failure.</summary>
public sealed record CurveCaptureFailure(
    IReadOnlyList<int> TraversalPath,
    string Stage,
    string Detail,
    Handle? Handle = null
);
