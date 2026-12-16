using System.Numerics;

namespace Pe.Space;

public readonly record struct RayHit(int Prim, double DistanceFt, double Z);

public static class VerticalProbe {
    // FOOTGUN: a floor is a triangle within 5 degrees of flat from 1.5 ft below a level plane (Knobs.FloorTolFt; Project A
    // has sunken proxy slabs at -0.45 to -1.19) to 0.5 ft above it (the island closet's Return Air duct top is at 0.25,
    // and MEP is excluded anyway). Project A Main Level's IFC slab top reads z -0.0 at level 0.
    private static readonly double FlatCos = Math.Cos(5.0 * Math.PI / 180.0);
    public const double BelowLevelFt = 1.5;
    public const double AboveLevelFt = 0.5;

    /// <summary>The scope of a probe from height z anywhere over this plan box: its xy, maxDistanceFt down and up.</summary>
    public static Aabb ProbeScope(Aabb plan, double z, double maxDistanceFt = 200.0) =>
        new(plan.MinX, plan.MinY, z - maxDistanceFt, plan.MaxX, plan.MaxY, z + maxDistanceFt);

    // Winding is not trusted, so facing is not read: a ray down meets a slab's top first, a ray up its underside.
    // Overhead reads no slope at all: Project A's vaulted IFC roof undersides slope 9.5 to 33.7 degrees and are the
    // ceiling, whose height at a point is where the ray meets it.
    private static bool Flat(Triangle3 t) {
        // Keep captured faces on the same side of the five-degree role threshold.
        if (t.Packed) {
            var a = Triangle3.Pack(t.A);
            var normal = Vector3.Cross(Triangle3.Pack(t.B) - a, Triangle3.Pack(t.C) - a);
            return Math.Abs(normal.Z) >= (float)FlatCos * normal.Length();
        }
        var n = (t.B - t.A).Cross(t.C - t.A);
        return Math.Abs(n.Z) >= FlatCos * n.Length;
    }

    public static bool Floor(HeightRole role, Triangle3 t, IReadOnlyList<double> levelZs) {
        if ((role & HeightRole.Floor) != 0) return true;
        if ((role & HeightRole.ByGeometry) == 0 || !Flat(t)) return false;
        var z = t.Packed ? ((float)t.A.Z + (float)t.B.Z + (float)t.C.Z) / 3.0 : (t.A.Z + t.B.Z + t.C.Z) / 3.0;
        return levelZs.Any(l => z >= l - BelowLevelFt && z <= l + AboveLevelFt);
    }

    public static bool Overhead(HeightRole role) => (role & (HeightRole.Overhead | HeightRole.ByGeometry)) != 0;

    public static (RayHit? Down, RayHit? Up) Probe<T>(this Bvh<T> tree, Vec3 at, double maxDistanceFt,
        Func<int, bool> wants, ProbePurpose purpose, Func<int, HeightRole> role, IReadOnlyList<double> levelZs)
        where T : struct, ITriangle {
        RayHit? Cast(int sign) {
            bool Accept(Triangle3 t) => wants(t.Prim) && (purpose == ProbePurpose.Obstructions
                || (sign < 0 ? Floor(role(t.Prim), t, levelZs) : Overhead(role(t.Prim))));
            return tree.FirstHitAlongRay(at, Vec3.UnitZ * sign, maxDistanceFt, Accept, out var d, out var index)
                ? new RayHit(tree.Triangle(index).Prim, d, at.Z + sign * d) : null;
        }
        return (Cast(-1), Cast(1));
    }
}
