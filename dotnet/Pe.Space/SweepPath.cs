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

internal enum LaunchDecision {
    None,
    NotExempt,
    ExemptSegment0,
    Undecidable
}

internal readonly record struct LaunchEvaluation(LaunchDecision Decision, string? Reason = null);

internal readonly record struct LaunchRow(PrimRow Row, ArraySegment<Triangle3> Faces);

/// <summary>
///     Single geometric owner of the sweep start-cap launch rule (w2-pin-self-blocked / r-host-derive-filter-launders).
///     Attack refused: excluding a pin's subject wholesale lets a caller launder a host <c>full-clear</c> through the
///     subject itself (passing through a pinned beam, starting inside its body and exiting the opposite face, grazing
///     along it, or leaving and re-entering). This rule ignores the host-supplied launch element ONLY on segment 0 when:
///     (1) the launch element has verified closed-solid geometry, (2) <c>p[0]</c> lies on its surface within
///     <see cref="SurfaceToleranceFt" />, (3) segment 0's centerline leaves strictly outward without re-piercing any
///     face past the start point, and (4) the swept profile past the clearance-expanded start-cap depth (and at the
///     end cap) stays completely clear of the launch element. Segments <c>&gt;= 1</c> are never exempt, and missing or
///     non-closed launch geometry yields <see cref="LaunchDecision.Undecidable" /> (honest gap, never <c>full-clear</c>).
/// </summary>
internal static class SweepLaunch {
    /// <summary>Surface contact tolerance (~0.3 mm) absorbing float32 scene-pick quantization while rejecting interior starts.</summary>
    internal const double SurfaceToleranceFt = 1e-3;

    internal static LaunchEvaluation EvaluateStartCapExit(
        Vec3[] points,
        SweepPath sweep,
        IReadOnlyList<LaunchRow> launchRows
    ) {
        if (launchRows.Count == 0)
            return new LaunchEvaluation(LaunchDecision.Undecidable,
                "Launch element has no surface geometry in the observation to decide a start-cap exit.");

        if (points.Length < 2 || sweep.Segments.Count == 0)
            return new LaunchEvaluation(LaunchDecision.NotExempt);

        var p0 = points[0];
        var p1 = points[1];
        var length = (p1 - p0).Length;
        if (length <= 1e-8)
            return new LaunchEvaluation(LaunchDecision.NotExempt);

        // 1. p[0] must lie on the launch element's surface (rejects starting outside or strictly inside the body).
        var minDistP0 = double.MaxValue;
        for (var r = 0; r < launchRows.Count; r++) {
            var faces = launchRows[r].Faces;
            var arr = faces.Array!;
            var end = faces.Offset + faces.Count;
            for (var i = faces.Offset; i < end; i++) {
                var d = Geom.PointTriangle(p0, arr[i]);
                if (d < minDistP0) minDistP0 = d;
            }
        }
        if (minDistP0 > SurfaceToleranceFt)
            return new LaunchEvaluation(LaunchDecision.NotExempt);

        // 2. Centerline must not pierce any launch face past p[0] (rejects opposite-face exits and single-segment re-entry).
        for (var r = 0; r < launchRows.Count; r++) {
            var faces = launchRows[r].Faces;
            var arr = faces.Array!;
            var end = faces.Offset + faces.Count;
            for (var i = faces.Offset; i < end; i++) {
                if (Geom.Pierces(p0, p1, arr[i], out var sNorm, out _) && (sNorm * length) > SurfaceToleranceFt)
                    return new LaunchEvaluation(LaunchDecision.NotExempt);
            }
        }

        // 3. Every launch row must be a verified closed solid and the centerline must be strictly outside immediately past p[0].
        var obb0 = sweep.Segments[0];
        var probe1 = p0 + (obb0.Along * Math.Min(length, 2.0 * SurfaceToleranceFt));
        var probeMid = (p0 + p1) * 0.5;
        for (var r = 0; r < launchRows.Count; r++) {
            var lr = launchRows[r];
            var box = lr.Row.Box;
            var farOutside = new Vec3(box.MaxX + 10.0, box.MaxY + 10.0, box.MaxZ + 10.0);
            if (ClosedSolid.Classify(lr.Faces, farOutside, lr.Row.Kind, coverageComplete: true) != Containment.Outside) {
                return new LaunchEvaluation(LaunchDecision.Undecidable,
                    $"Launch element '{lr.Row.UniqueId}' is not a verified closed solid; start-cap exit cannot be decided.");
            }
            if (ClosedSolid.Classify(lr.Faces, probe1, lr.Row.Kind, coverageComplete: true) != Containment.Outside
                || ClosedSolid.Classify(lr.Faces, probeMid, lr.Row.Kind, coverageComplete: true) != Containment.Outside
                || ClosedSolid.Classify(lr.Faces, p1, lr.Row.Kind, coverageComplete: true) != Containment.Outside) {
                return new LaunchEvaluation(LaunchDecision.NotExempt);
            }
        }

        // 4. Swept profile past the clearance-expanded start-cap depth (or at the end cap) must clear the launch element.
        var clearance = sweep.ClearanceFt;
        var hw = obb0.HalfWidth + clearance;
        var hh = obb0.HalfHeight + clearance;
        var startCapDepth = Math.Sqrt((hw * hw) + (hh * hh)) + SurfaceToleranceFt;
        var postCap = obb0.TrimStart(startCapDepth);
        for (var r = 0; r < launchRows.Count; r++) {
            var faces = launchRows[r].Faces;
            var arr = faces.Array!;
            var end = faces.Offset + faces.Count;
            for (var i = faces.Offset; i < end; i++) {
                if (Geom.BoxTriangle(postCap, arr[i], clearance, out _) < clearance)
                    return new LaunchEvaluation(LaunchDecision.NotExempt);
            }
        }

        return new LaunchEvaluation(LaunchDecision.ExemptSegment0);
    }
}
