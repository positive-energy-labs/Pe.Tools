namespace Pe.Space;

/// <summary>A bounded envelope option, not a recovered family frame or a minimum-volume theorem.
/// Frames come only from the element's own triangle edges and normals; every vertex sets the extents.
/// Degenerate geometry keeps its mesh. No world-axis fallback.</summary>
public static class TriangleBox {
    private sealed record Frame(Vec3 X, Vec3 Y, Vec3 Z) {
        private bool Parallel(Vec3 a) => Math.Abs(a.Dot(this.X)) > 1 - 1e-8
            || Math.Abs(a.Dot(this.Y)) > 1 - 1e-8 || Math.Abs(a.Dot(this.Z)) > 1 - 1e-8;
        internal bool Same(Frame b) => b.Parallel(this.X) && b.Parallel(this.Y) && b.Parallel(this.Z);
    }

    public static SceneOrientedBox? Fit<T>(IReadOnlyList<T> triangles, Action check) where T : struct, ITriangle {
        if (triangles.Count == 0) return null;
        // At most 72 candidate frames. Large planar faces outrank tiny bevels; all vertices still
        // participate in every fit. This bound is disclosed as an approximation, never exact shape.
        var largest = new List<(Triangle3 Element, double Area)>();
        var smallest = 0;
        for (var i = 0; i < triangles.Count; i++) {
            if ((i & 255) == 0) check();
            var t = triangles[i].AsTriangle();
            var area = (t.B - t.A).Cross(t.C - t.A).Length;
            if (area <= 1e-12 || double.IsNaN(area) || double.IsInfinity(area)) continue;
            if (largest.Count < 24) largest.Add((t, area));
            else if (area > largest[smallest].Area) largest[smallest] = (t, area);
            else continue;
            if (largest.Count == 24)
                for (var j = 0; j < largest.Count; j++) if (largest[j].Area < largest[smallest].Area) smallest = j;
        }
        var frames = new List<Frame>();
        foreach (var item in largest.OrderByDescending(item => item.Area)) {
            var a = item.Element.A; var b = item.Element.B; var c = item.Element.C;
            var z = (b - a).Cross(c - a).Normalized();
            foreach (var edge in new[] { b - a, c - a, c - b }) {
                var x = edge.Normalized(); var y = z.Cross(x).Normalized();
                var frame = new Frame(x, y, x.Cross(y).Normalized());
                if (!frames.Any(prior => prior.Same(frame))) frames.Add(frame);
            }
        }
        var origin = triangles[0].AsTriangle().A;
        var bestVolume = double.PositiveInfinity;
        SceneOrientedBox? best = null;
        foreach (var frame in frames) {
            check();
            var min = new[] { double.PositiveInfinity, double.PositiveInfinity, double.PositiveInfinity };
            var max = new[] { double.NegativeInfinity, double.NegativeInfinity, double.NegativeInfinity };
            var axes = new[] { frame.X, frame.Y, frame.Z };
            for (var i = 0; i < triangles.Count; i++) {
                if ((i & 255) == 0) check();
                var t = triangles[i].AsTriangle();
                Include(t.A); Include(t.B); Include(t.C);
            }
            var half = new[] { (max[0] - min[0]) / 2, (max[1] - min[1]) / 2, (max[2] - min[2]) / 2 };
            var volume = half[0] * half[1] * half[2];
            if (half.Any(h => h <= 1e-8) || volume >= bestVolume || double.IsNaN(volume)) continue;
            bestVolume = volume;
            var center = origin;
            for (var j = 0; j < 3; j++) center += axes[j] * ((min[j] + max[j]) / 2);
            best = new SceneOrientedBox(center.ToArray(), frame.X.ToArray(), frame.Y.ToArray(), frame.Z.ToArray(), half, SceneBoxFrame.Triangles);
            void Include(Vec3 point) {
                var local = point - origin;
                for (var j = 0; j < 3; j++) {
                    var at = local.Dot(axes[j]);
                    min[j] = Math.Min(min[j], at); max[j] = Math.Max(max[j], at);
                }
            }
        }
        return best;
    }
}
