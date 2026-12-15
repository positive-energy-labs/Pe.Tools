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
}
