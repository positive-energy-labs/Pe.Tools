namespace Pe.Space;

public static class HorizontalSlice {
    private const double Far = 1e6;

    public static Aabb Slab(double z0, double z1, Aabb? xyClip) => xyClip is { } c
        ? new Aabb(c.MinX, c.MinY, Math.Min(z0, z1), c.MaxX, c.MaxY, Math.Max(z0, z1))
        : new Aabb(-Far, -Far, Math.Min(z0, z1), Far, Far, Math.Max(z0, z1));

    public static bool OverlapsXy(Aabb box, Aabb clip) =>
        box.MinX <= clip.MaxX && box.MaxX >= clip.MinX && box.MinY <= clip.MaxY && box.MaxY >= clip.MinY;

    /// <summary>The plan clip rejects whole elements. A surviving piece retains its full XY extent.</summary>
    public static List<double[]>? Pieces<T>(T[] triangles, int start, int end, Aabb bounds, double z0, double z1,
        Aabb? xyClip = null) where T : struct, ITriangle {
        if (z1 < z0) (z0, z1) = (z1, z0);
        if (bounds.MaxZ < z0 || bounds.MinZ > z1 || xyClip is { } clip && !OverlapsXy(bounds, clip)) return null;
        List<double[]>? pieces = null;
        for (var i = start; i < end; i++)
            if (ClipToSlab(triangles[i].AsTriangle(), z0, z1) is { } ring) (pieces ??= []).Add(ring);
        return pieces;
    }

    /// <summary>Clip to the horizontal band and drop Z. Retain vertical walls as projected lines.
    /// Only empty or single-point projections disappear.</summary>
    public static double[]? ClipToSlab(Triangle3 t, double z0, double z1) {
        if (z1 < z0) (z0, z1) = (z1, z0);
        if (Math.Max(t.A.Z, Math.Max(t.B.Z, t.C.Z)) < z0 || Math.Min(t.A.Z, Math.Min(t.B.Z, t.C.Z)) > z1) return null;
        Span<Vec3> buf = stackalloc Vec3[8];
        buf[0] = t.A;
        buf[1] = t.B;
        buf[2] = t.C;
        var n = ClipPlane(buf, 3, z0, true, t.Packed);
        if (n < 3) return null;
        n = ClipPlane(buf, n, z1, false, t.Packed);
        if (n < 3) return null;

        var first = buf[0];
        var hasLength = false;
        for (var i = 1; i < n; i++)
            if (buf[i].X != first.X || buf[i].Y != first.Y) { hasLength = true; break; }
        if (!hasLength) return null;

        // A genuinely vertical face projects to an interval. Independently rounded
        // intersections can give its interior points a nonzero convex hull far from
        // the origin. Represent that interval by its endpoints on the double path.
        // Captured slices retain their original ring order and ordinates.
        if (!t.Packed && (t.B - t.A).Cross(t.C - t.A).Z == 0) {
            var lo = first;
            var hi = first;
            for (var i = 1; i < n; i++) {
                var p = buf[i];
                if (p.X < lo.X || p.X == lo.X && p.Y < lo.Y) lo = p;
                if (p.X > hi.X || p.X == hi.X && p.Y > hi.Y) hi = p;
            }
            for (var i = 0; i < n; i++)
                if ((hi - lo).Cross(buf[i] - lo).Z != 0) return [lo.X, lo.Y, hi.X, hi.Y, lo.X, lo.Y];
        }

        var ring = new double[n * 2];
        for (var i = 0; i < n; i++) {
            ring[i * 2] = buf[i].X;
            ring[(i * 2) + 1] = buf[i].Y;
        }

        return ring;
    }

    /// <summary>Sutherland-Hodgman against one horizontal plane, in place. Returns the new count;
    /// a triangle cut by two planes never exceeds five points, and the buffer holds eight.</summary>
    private static int ClipPlane(Span<Vec3> poly, int count, double z, bool keepAbove, bool packed) {
        if (packed) z = (float)z;
        Span<Vec3> outp = stackalloc Vec3[8];
        var n = 0;
        for (var i = 0; i < count; i++) {
            var cur = poly[i];
            var prev = poly[(i + count - 1) % count];
            var cIn = keepAbove ? cur.Z >= z : cur.Z <= z;
            var pIn = keepAbove ? prev.Z >= z : prev.Z <= z;
            if (cIn) {
                if (!pIn) outp[n++] = Lerp(prev, cur, z, packed);
                outp[n++] = cur;
            } else if (pIn) {
                outp[n++] = Lerp(prev, cur, z, packed);
            }
        }

        for (var i = 0; i < n; i++) poly[i] = outp[i];
        return n;
    }

    private static Vec3 Lerp(Vec3 a, Vec3 b, double z, bool packed) {
        // Main09: changing a captured wall's interpolation grid can turn its projected
        // line into a polygon under translation. Keep the original arithmetic at both cuts.
        if (packed) {
            var fraction = ((float)z - (float)a.Z) / ((float)b.Z - (float)a.Z);
            return new Vec3((float)a.X + ((float)b.X - (float)a.X) * fraction,
                (float)a.Y + ((float)b.Y - (float)a.Y) * fraction, z);
        }
        var t = (z - a.Z) / (b.Z - a.Z);
        return new Vec3(a.X + ((b.X - a.X) * t), a.Y + ((b.Y - a.Y) * t), z);
    }
}
