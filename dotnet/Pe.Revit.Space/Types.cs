namespace Pe.Revit.Space;

public static class HeightRoles {
    public const double BelowLevelFt = VerticalProbe.BelowLevelFt;
    public const double AboveLevelFt = VerticalProbe.AboveLevelFt;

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

public struct Tri : ITriangle {
    public Vector3 A, B, C;

    public int Prim;
    public readonly Triangle3 AsTriangle() => Triangle3.FromPacked(this.A, this.B, this.C, this.Prim);

    public bool IsDegenerate => Vector3.Cross(this.B - this.A, this.C - this.A).LengthSquared() < 1e-12f;
}

// FOOTGUN: Returning XYZ on the shared bounds type makes offline schema generation load RevitAPI and fail with FileNotFoundException.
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

public sealed record OriginalCurve(
    Handle Handle,
    IReadOnlyList<int> TraversalPath,
    string Layer,
    string Kind,
    IReadOnlyList<double[]> Points,
    OriginalArc? Arc = null
);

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

public sealed record CurveCaptureFailure(
    IReadOnlyList<int> TraversalPath,
    string Stage,
    string Detail,
    Handle? Handle = null
);
