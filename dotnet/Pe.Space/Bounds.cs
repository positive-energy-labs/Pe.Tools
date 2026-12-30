namespace Pe.Space;

public static class SpatialBounds {
    /// <summary>Tests whether a 3D point lies inside or on the boundary of an axis-aligned bounding box.</summary>
    /// <finds>aabb contains, point in box, bounding box test</finds>
    /// <example>box.Contains(new Vec3(10, 20, 9))</example>
    /// <stability>stable</stability>
    public static bool Contains(this Aabb box, Vec3 p) =>
        p.X >= box.MinX && p.X <= box.MaxX && p.Y >= box.MinY && p.Y <= box.MaxY && p.Z >= box.MinZ && p.Z <= box.MaxZ;

    public static Aabb Include(this Aabb box, Vec3 p) => new(
        Math.Min(box.MinX, p.X), Math.Min(box.MinY, p.Y), Math.Min(box.MinZ, p.Z),
        Math.Max(box.MaxX, p.X), Math.Max(box.MaxY, p.Y), Math.Max(box.MaxZ, p.Z));

    public static double CoverageBy(this Aabb box, Aabb drawn) {
        var spans = new[] { box.MaxX - box.MinX, box.MaxY - box.MinY, box.MaxZ - box.MinZ };
        var axis = Array.IndexOf(spans, spans.Max());
        var extent = axis == 0 ? drawn.MaxX - drawn.MinX : axis == 1 ? drawn.MaxY - drawn.MinY : drawn.MaxZ - drawn.MinZ;
        return spans[axis] > 0 ? extent / spans[axis] : 1;
    }

    public static double DistanceSquared(this Aabb box, Aabb b) {
        static double Gap(double minA, double maxA, double minB, double maxB) => Math.Max(0, Math.Max(minA - maxB, minB - maxA));
        var x = Gap(box.MinX, box.MaxX, b.MinX, b.MaxX);
        var y = Gap(box.MinY, box.MaxY, b.MinY, b.MaxY);
        var z = Gap(box.MinZ, box.MaxZ, b.MinZ, b.MaxZ);
        return x * x + y * y + z * z;
    }

    /// <summary>Tests whether an axis-aligned bounding box fully encloses another bounding box.</summary>
    /// <finds>aabb contains box, box inside box, encloses bounds</finds>
    /// <example>outer.Contains(inner)</example>
    /// <stability>stable</stability>
    public static bool Contains(this Aabb box, Aabb o) =>
        box.MinX <= o.MinX && box.MaxX >= o.MaxX && box.MinY <= o.MinY && box.MaxY >= o.MaxY && box.MinZ <= o.MinZ && box.MaxZ >= o.MaxZ;

    /// <summary>Returns the smallest axis-aligned bounding box enclosing both inputs.</summary>
    /// <finds>aabb union, combine bounds, merge bounding box</finds>
    /// <example>boxA.Union(boxB)</example>
    /// <stability>stable</stability>
    public static Aabb Union(this Aabb a, Aabb b) =>
        a == Aabb.Empty ? b
        : b == Aabb.Empty ? a
        : new Aabb(
            Math.Min(a.MinX, b.MinX), Math.Min(a.MinY, b.MinY), Math.Min(a.MinZ, b.MinZ),
            Math.Max(a.MaxX, b.MaxX), Math.Max(a.MaxY, b.MaxY), Math.Max(a.MaxZ, b.MaxZ));

    public static Vec3[] Corners(this Aabb box) => [
        new(box.MinX, box.MinY, box.MinZ), new(box.MinX, box.MinY, box.MaxZ),
        new(box.MinX, box.MaxY, box.MinZ), new(box.MinX, box.MaxY, box.MaxZ),
        new(box.MaxX, box.MinY, box.MinZ), new(box.MaxX, box.MinY, box.MaxZ),
        new(box.MaxX, box.MaxY, box.MinZ), new(box.MaxX, box.MaxY, box.MaxZ)
    ];

    public static Aabb Bounds(this SceneOrientedBox box) {
        var c = box.Center; var h = box.HalfSize;
        double E(int i) => Math.Abs(box.AxisX[i]) * h[0] + Math.Abs(box.AxisY[i]) * h[1] + Math.Abs(box.AxisZ[i]) * h[2];
        return new Aabb(c[0] - E(0), c[1] - E(1), c[2] - E(2), c[0] + E(0), c[1] + E(1), c[2] + E(2));
    }

    public static Aabb Bounds(this SceneRun run) {
        var a = Vec3.Of(run.Start); var b = Vec3.Of(run.End); var x = Vec3.Of(run.CrossSectionXAxis);
        var z = (b - a).Normalized(); var y = z.Cross(x).Normalized();
        var halfX = (run.DiameterFt ?? run.WidthFt)!.Value / 2;
        var halfY = (run.DiameterFt ?? run.HeightFt)!.Value / 2;
        var overdraw = Math.Min(halfX, halfY) * run.RadialOverdrawFraction;
        return Bounds(new SceneOrientedBox(((a + b) * 0.5).ToArray(), x.ToArray(), y.ToArray(), z.ToArray(),
            [halfX + overdraw, halfY + overdraw, (b - a).Length / 2]));
    }
}
