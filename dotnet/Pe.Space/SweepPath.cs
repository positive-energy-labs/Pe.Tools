namespace Pe.Space;

/// <summary>Only a surface strictly inside the search cap yields a witness.</summary>
public readonly record struct SurfaceHit(int Prim, double Gap, Vec3 Point) {
    public string Verdict => this.Gap < 0 ? "HIT" : "NEAR";
}

/// <summary>The unpadded profile determines gap. Acquisition uses one expanded prism per
/// segment so a long turn does not pull in everything inside the path's overall bounds.</summary>
public sealed class SweepPath {
    public IReadOnlyList<Obb> Segments { get; }
    public IReadOnlyList<Vec3[]> Reach { get; }
    public Aabb Scope { get; }
    public double ClearanceFt { get; }

    public SweepPath(IReadOnlyList<Vec3> points, double widthFt, double heightFt, double clearanceFt) {
        this.ClearanceFt = clearanceFt;
        this.Segments = Enumerable.Range(0, Math.Max(0, points.Count - 1))
            .Select(i => Obb.FromSegment(points[i], points[i + 1], widthFt, heightFt)).ToArray();
        this.Reach = this.Segments.Select(box => box.Corners(clearanceFt)).ToArray();
        this.Scope = this.Reach.SelectMany(corners => corners).Aggregate(Aabb.Empty, (box, p) => box.Include(p));
    }

    public SurfaceHit? Nearest<T>(int segment, Bvh<T> tree, Func<int, bool>? wants, out int examined)
        where T : struct, ITriangle {
        var hit = tree.ClosestToBox(this.Segments[segment], this.ClearanceFt, wants, out var gap, out var at, out examined);
        return hit < 0 ? null : new SurfaceHit(tree.Triangle(hit).Prim, gap, at);
    }

    /// <summary>Radial gap for a round proposal at zero clearance. Clip to the flat end caps first:
    /// distance to the uncut triangle would test a capsule and could block beyond either end.</summary>
    internal static double RoundTriangle(ProposalShapes.Cylinder run, Triangle3 triangle, out Vec3 closest) {
        closest = default;
        var along = run.Along;
        Span<Vec3> face = stackalloc Vec3[5] { triangle.A, triangle.B, triangle.C, default, default };
        Span<Vec3> cut = stackalloc Vec3[4];
        var count = Clip(face.Slice(0, 3), cut, run.Start, along);
        if (count < 3) return 0;
        count = Clip(cut.Slice(0, count), face, run.End, along * -1);
        var gap = 0d;
        for (var i = 2; i < count; i++) {
            var part = new Triangle3(face[0], face[i - 1], face[i]);
            var d = Geom.SegmentTriangle(run.Start, run.End, part, out var point) - run.Radius;
            if (d < gap) { gap = d; closest = point; }
        }
        return gap;
    }

    // Clip a convex polygon to the interior side of a cap. Coplanar contact alone is not penetration.
    private static int Clip(ReadOnlySpan<Vec3> polygon, Span<Vec3> output, Vec3 origin, Vec3 inward) {
        var count = 0;
        var previous = polygon[polygon.Length - 1];
        var a = (previous - origin).Dot(inward);
        foreach (var current in polygon) {
            var b = (current - origin).Dot(inward);
            if ((a > 0) != (b > 0))
                output[count++] = previous + (current - previous) * (a / (a - b));
            if (b > 0) output[count++] = current;
            previous = current;
            a = b;
        }
        return count;
    }
}
