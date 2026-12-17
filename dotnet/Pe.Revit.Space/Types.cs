namespace Pe.Revit.Space;

public static class HeightRoles {
    public const double BelowLevelFt = VerticalProbe.BelowLevelFt;
    public const double AboveLevelFt = VerticalProbe.AboveLevelFt;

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

    public static bool Floor(HeightRole role, Tri t, IReadOnlyList<double> levelZs) =>
        VerticalProbe.Floor(role, t.AsTriangle(), levelZs);

    public static bool Overhead(HeightRole role) => VerticalProbe.Overhead(role);
}

/// <summary>
///     One triangle in host internal feet. 40 bytes.
///     Capture and scene bytes use floats (about 1.5e-4 ft at 1300 ft from the origin).
///     Queries widen a triangle on demand. That does not restore lost capture precision.
/// </summary>
public struct Tri : ITriangle {
    public Vector3 A, B, C;

    /// <summary>Index into the partition's <see cref="PrimRow" /> array. Nothing else is per triangle.</summary>
    public int Prim;
    public readonly Triangle3 AsTriangle() => Triangle3.FromPacked(this.A, this.B, this.C, this.Prim);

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
internal static class NativeGeometry {
    internal static Vec3 AsVector(this XYZ p) => new(p.X, p.Y, p.Z);
    internal static XYZ AsXyz(this Vec3 p) => new(p.X, p.Y, p.Z);

    internal static bool Within(this Bvh tree, Tri t, double radius) => tree.WithinPackedTriangle(t.A, t.B, t.C, radius);

    internal static XYZ[] Corners(this Aabb box) => SpatialBounds.Corners(box).Select(v => v.AsXyz()).ToArray();

    internal static Aabb? ElementBounds(this Element element, Transform transform) {
        try {
            using var bounds = element.get_BoundingBox(null);
            if (bounds is null) return null;
            using var toHost = transform.Multiply(bounds.Transform);
            var box = Aabb.Empty;
            foreach (var x in new[] { bounds.Min.X, bounds.Max.X })
            foreach (var y in new[] { bounds.Min.Y, bounds.Max.Y })
            foreach (var z in new[] { bounds.Min.Z, bounds.Max.Z }) {
                var point = toHost.OfPoint(new XYZ(x, y, z));
                box = box.Include(new Vector3((float)point.X, (float)point.Y, (float)point.Z));
            }
            return BoxCoverage.IsValid(box) ? box : null;
        } catch { return null; }
    }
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
