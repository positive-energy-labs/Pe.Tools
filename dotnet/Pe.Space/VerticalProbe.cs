using System.Numerics;

namespace Pe.Space;

/// <summary>Vertical ray intersection with primitive index, distance in feet, and hit elevation Z.</summary>
/// <finds>ray hit, ceiling elevation, floor elevation, slab height</finds>
/// <stability>stable</stability>
public readonly record struct RayHit(int Prim, double DistanceFt, double Z);

/// <summary>Casts upward and downward vertical rays to measure headroom, ceiling height, and slab elevation.</summary>
/// <finds>vertical probe, headroom, above ceiling, floor to slab, room heights</finds>
/// <stability>stable</stability>
public static class VerticalProbe {
    private static readonly double FlatCos = Math.Cos(5.0 * Math.PI / 180.0);
    public const double BelowLevelFt = 1.5;
    public const double AboveLevelFt = 0.5;

    /// <summary>Builds the vertical search bounding box extending maxDistanceFt above and below z.</summary>
    /// <finds>probe scope, vertical bounds, headroom search box</finds>
    /// <example>VerticalProbe.ProbeScope(planBox, z: 9.0, maxDistanceFt: 30.0)</example>
    /// <stability>stable</stability>
    public static Aabb ProbeScope(Aabb plan, double z, double maxDistanceFt = 200.0) =>
        new(plan.MinX, plan.MinY, z - maxDistanceFt, plan.MaxX, plan.MaxY, z + maxDistanceFt);

    private static bool Flat(Triangle3 t) {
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

    /// <summary>Casts downward and upward vertical rays from a 3D point to find floor and overhead hits.</summary>
    /// <finds>probe headroom, ceiling height, slab elevation, vertical raycast</finds>
    /// <example>bvh.Probe(pt, 40.0, wants, ProbePurpose.RoomHeights, roleOf, levelZs)</example>
    /// <stability>stable</stability>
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
