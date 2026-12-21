namespace Pe.Space;

internal static class ProposalShapes {
    internal const int RadialSegments = 32;

    private static double Lift(IEnumerable<Vec3[]> facets) =>
        Math.Pow(2, -30) * Math.Max(1, facets.SelectMany(f => f).Max(v => Math.Max(Math.Abs(v.X), Math.Max(Math.Abs(v.Y), Math.Abs(v.Z)))));

    internal static string? Validate(SpaceProposalShape? shape) {
        if (shape is null) return "shape is required.";
        if (string.IsNullOrWhiteSpace(shape.Category)) return "shape.category is required.";
        if ((shape.Run is null) == (shape.Box is null)) return "shape needs exactly one of run or box.";
        if (shape.Run is { } run) {
            if (!TryPoint(run.Start, out var start) || !TryPoint(run.End, out var end))
                return "run.start and run.end must be three finite host-feet coordinates.";
            if (!((end - start).Length > 1e-6)) return "run must have positive length.";
            var p = run.Profile;
            if (p is null) return "run.profile is required.";
            switch (p.Kind) {
                case SpaceProposalProfileKind.Round:
                    if (p.DiameterFt is not { } d || !SpaceReplay.IsPositive(d) || p.WidthFt is not null || p.HeightFt is not null || p.Up is not null)
                        return "round profile takes a positive diameterFt only.";
                    return null;
                case SpaceProposalProfileKind.Rect:
                    if (p.DiameterFt is not null || p.WidthFt is not { } w || p.HeightFt is not { } h
                        || !SpaceReplay.IsPositive(w) || !SpaceReplay.IsPositive(h) || !TryPoint(p.Up, out var up) || !(up.Length > 1e-9))
                        return "rect profile takes positive widthFt and heightFt and a nonzero up direction.";
                    if (Math.Abs(up.Normalized().Dot((end - start).Normalized())) > 1e-6)
                        return "rect profile up must be perpendicular to the run.";
                    return null;
                default:
                    return "run.profile.kind must be round or rect.";
            }
        }
        var box = shape.Box!;
        if (!TryPoint(box.Center, out _) || !TryPoint(box.AxisX, out var ax) || !TryPoint(box.AxisY, out var ay)
            || !TryPoint(box.AxisZ, out var az) || !TryPoint(box.HalfSize, out var half))
            return "box needs center, axisX, axisY, axisZ and halfSize as three finite numbers each.";
        var frame = new Frame3(default, ax, ay, az);
        if (!frame.Orthonormal || !(frame.Determinant > 0)) return "box axes must be orthonormal and right-handed.";
        if (!SpaceReplay.IsPositive(half.X) || !SpaceReplay.IsPositive(half.Y) || !SpaceReplay.IsPositive(half.Z))
            return "box halfSize must be positive on every axis.";
        return null;
    }

    internal static Triangle3[] Tessellate(SpaceProposalShape shape) {
        if (shape.Box is { } box)
            return OrientedBox(Vec3.Of(box.Center), Vec3.Of(box.AxisX), Vec3.Of(box.AxisY), Vec3.Of(box.AxisZ), Vec3.Of(box.HalfSize));
        var run = shape.Run!;
        if (run.Profile.Kind == SpaceProposalProfileKind.Round) return RoundRun(RoundProfile(run));
        var start = Vec3.Of(run.Start);
        var end = Vec3.Of(run.End);
        var along = (end - start).Normalized();
        var width = Vec3.Of(run.Profile.Up!).Cross(along).Normalized();
        var up = along.Cross(width);
        var half = new Vec3((end - start).Length / 2, run.Profile.WidthFt!.Value / 2, run.Profile.HeightFt!.Value / 2);
        return OrientedBox((start + end) * 0.5, along, width, up, half);
    }

    internal readonly record struct Cylinder(Vec3 Start, Vec3 End, double Radius) {
        internal Vec3 Along { get; } = (End - Start).Normalized();
    }

    internal static Cylinder RoundProfile(SpaceProposalRun run) =>
        new(Vec3.Of(run.Start), Vec3.Of(run.End), run.Profile.DiameterFt!.Value / 2);

    internal static Aabb Bounds(IReadOnlyList<Triangle3> triangles) {
        var b = Aabb.Empty;
        foreach (var t in triangles) b = b.Include(t.A).Include(t.B).Include(t.C);
        return b;
    }

    private static Triangle3[] OrientedBox(Vec3 c, Vec3 u, Vec3 v, Vec3 w, Vec3 half) {
        var corner = new Vec3[8];
        for (var i = 0; i < 8; i++)
            corner[i] = c + u * ((i & 1) == 0 ? -half.X : half.X) + v * ((i & 2) == 0 ? -half.Y : half.Y) + w * ((i & 4) == 0 ? -half.Z : half.Z);
        Vec3 P(int sx, int sy, int sz) => corner[(sx > 0 ? 1 : 0) | (sy > 0 ? 2 : 0) | (sz > 0 ? 4 : 0)];
        return Pillowed([
            [P(1, -1, -1), P(1, 1, -1), P(1, 1, 1), P(1, -1, 1)],
            [P(-1, -1, -1), P(-1, -1, 1), P(-1, 1, 1), P(-1, 1, -1)],
            [P(-1, 1, -1), P(-1, 1, 1), P(1, 1, 1), P(1, 1, -1)],
            [P(-1, -1, -1), P(1, -1, -1), P(1, -1, 1), P(-1, -1, 1)],
            [P(-1, -1, 1), P(1, -1, 1), P(1, 1, 1), P(-1, 1, 1)],
            [P(-1, -1, -1), P(-1, 1, -1), P(1, 1, -1), P(1, -1, -1)]
        ]);
    }

    private static Triangle3[] RoundRun(Cylinder cylinder) {
        var (start, end, radius) = cylinder;
        var along = cylinder.Along;
        var seed = Math.Abs(along.X) < 0.9 ? Vec3.UnitX : Vec3.UnitY;
        var x = (seed - along * seed.Dot(along)).Normalized();
        var y = along.Cross(x);
        var drawn = radius / (Math.Cos(Math.PI / RadialSegments) - Math.Pow(2, -24));
        var s = new Vec3[RadialSegments];
        var e = new Vec3[RadialSegments];
        for (var k = 0; k < RadialSegments; k++) {
            var theta = 2 * Math.PI * k / RadialSegments;
            var offset = (x * Math.Cos(theta) + y * Math.Sin(theta)) * drawn;
            s[k] = start + offset;
            e[k] = end + offset;
        }
        var facets = Enumerable.Range(0, RadialSegments)
            .Select(k => new[] { s[k], s[(k + 1) % RadialSegments], e[(k + 1) % RadialSegments], e[k] })
            .Append(Enumerable.Reverse(s).ToArray())
            .Append(e)
            .ToArray();
        return Pillowed(facets);
    }

    private static Triangle3[] Pillowed(IReadOnlyList<Vec3[]> facets) {
        var lift = Lift(facets);
        var tris = new List<Triangle3>(facets.Sum(f => f.Length));
        foreach (var f in facets) {
            var centroid = f.Aggregate(default(Vec3), (sum, v) => sum + v) * (1d / f.Length);
            var normal = default(Vec3);
            for (var i = 0; i < f.Length; i++) normal += (f[i] - centroid).Cross(f[(i + 1) % f.Length] - centroid);
            var apex = centroid + normal.Normalized() * lift;
            for (var i = 0; i < f.Length; i++) tris.Add(new Triangle3(apex, f[i], f[(i + 1) % f.Length]));
        }
        return tris.ToArray();
    }

    private static bool TryPoint(IReadOnlyList<double>? p, out Vec3 v) {
        v = default;
        if (p is not { Count: 3 } || !SpaceReplay.ValidCoord(p[0]) || !SpaceReplay.ValidCoord(p[1]) || !SpaceReplay.ValidCoord(p[2]))
            return false;
        v = Vec3.Of(p);
        return true;
    }
}
