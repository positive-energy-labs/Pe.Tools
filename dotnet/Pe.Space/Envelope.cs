using Pe.Shared.RevitData.Takeoffs;

namespace Pe.Space;

public sealed record FaceRun(double[] A, double[] B, double NormalX, double NormalY, Beyond Beyond, int? Region, IReadOnlyDictionary<int, double> OwnerFt) {
    public double LengthFt => Math.Sqrt(((this.B[0] - this.A[0]) * (this.B[0] - this.A[0])) + ((this.B[1] - this.A[1]) * (this.B[1] - this.A[1])));
}

public sealed record CoverLayer(double FromZ, double ToZ, IReadOnlyList<int> Owners);

public sealed record FlatShape(double U0, double U1, double Z0, double Z1, double N, double DepthFt, double AreaSqft) {
    public double WidthFt => this.U1 - this.U0;
    public double HeightFt => this.Z1 - this.Z0;
}

public sealed record Claim(bool HasGlass, double AreaSqft, IReadOnlyCollection<int> DoorsCutOut);

public static class Envelope {
    private const double SampleFt = 0.5;
    private const double ReachFt = 5;
    private const double RegionBehindEnclosedFt = 1.5;
    private const double SameAssemblyFt = 1.5;

    public static double Azimuth(double x, double y, double planUpAzimuth) =>
        ((Math.Atan2(x, y) * 180 / Math.PI) + planUpAzimuth + 720) % 360;

    public static IReadOnlyList<FaceRun> Faces(IReadOnlyList<double[]> loop, Func<double, double, bool> inside,
        Func<double, double, int?> otherRegion, OutdoorPlan plan) {
        var runs = new List<FaceRun>();
        for (var i = 0; i < loop.Count; i++) {
            var (a, b) = (loop[i], loop[(i + 1) % loop.Count]);
            var length = Math.Sqrt(((b[0] - a[0]) * (b[0] - a[0])) + ((b[1] - a[1]) * (b[1] - a[1])));
            if (length < 1e-6) continue;
            var (nx, ny) = ((b[1] - a[1]) / length, (a[0] - b[0]) / length);
            if (inside(((a[0] + b[0]) / 2) + (nx * 0.05), ((a[1] + b[1]) / 2) + (ny * 0.05))) (nx, ny) = (-nx, -ny);
            var count = Math.Max(1, (int)Math.Round(length / SampleFt));
            double[] At(double t) => [a[0] + ((b[0] - a[0]) * t), a[1] + ((b[1] - a[1]) * t)];
            var seen = Enumerable.Range(0, count).Select(k => At((k + 0.5) / count))
                .Select(p => LookOut(p[0], p[1], nx, ny, otherRegion, plan)).ToList();
            var samples = seen.ToList();
            foreach (var k in Enumerable.Range(0, count).Where(k => samples[k].Beyond == Beyond.Unresolved).ToList())
                if (new[] { k - 1, k + 1, k - 2, k + 2 }.Where(j => j >= 0 && j < count && seen[j].Beyond != Beyond.Unresolved).DefaultIfEmpty(-1).First() is var near and >= 0)
                    samples[k] = seen[near];
            for (var from = 0; from < count;) {
                var to = from + 1;
                while (to < count && samples[to].Beyond == samples[from].Beyond && samples[to].Region == samples[from].Region) to++;
                var owners = samples.Skip(from).Take(to - from).Where(s => s.Owner is not null).GroupBy(s => s.Owner!.Value)
                    .ToDictionary(g => g.Key, g => g.Count() * length / count);
                runs.Add(new FaceRun(At((double)from / count), At((double)to / count), nx, ny, samples[from].Beyond, samples[from].Region, owners));
                from = to;
            }
        }
        return runs;
    }

    private static (Beyond Beyond, int? Region, int? Owner) LookOut(double x, double y, double nx, double ny,
        Func<double, double, int?> otherRegion, OutdoorPlan plan) {
        var crossed = new List<int>();
        double? spaceAt = null;
        var proven = false;
        int? Wall() => crossed.Count == 0 ? null : crossed.GroupBy(o => o).OrderByDescending(g => g.Count()).First().Key;
        for (var r = 0.0; r <= ReachFt && (spaceAt is null || r <= spaceAt + RegionBehindEnclosedFt); r += OutdoorPlan.CellFt) {
            var (px, py) = (x + (nx * r), y + (ny * r));
            if (r > 0 && otherRegion(px, py) is { } region) return (Beyond.Region, region, Wall());
            var side = plan.At(px, py);
            if (side == PlanSide.Outdoors && r > 0) return (Beyond.Outdoors, null, Wall());
            if (side == PlanSide.Solid && spaceAt is null && plan.OwnerAt(px, py) is { } owner) crossed.Add(owner);
            if (side is PlanSide.Enclosed or PlanSide.Unproven && crossed.Count > 0 && spaceAt is null) (spaceAt, proven) = (r, side == PlanSide.Enclosed);
        }
        return (proven ? Beyond.Enclosed : spaceAt is not null && plan.ReachesSky(x, y, nx, ny, 0.5) ? Beyond.Outdoors : Beyond.Unresolved, null, Wall());
    }

    public static IReadOnlyList<(double Z, int Prim)> Column<T>(this Bvh<T> tree, double x, double y, double z, int sign, double reachFt,
        Func<int, bool> wants) where T : struct, ITriangle {
        var hits = new List<(double, int)>();
        for (var at = z; Math.Abs(at - z) < reachFt;) {
            if (!tree.FirstHitAlongRay(new Vec3(x, y, at), Vec3.UnitZ * sign, reachFt - Math.Abs(at - z), t => wants(t.Prim), out var d, out var index)) break;
            at += sign * d;
            hits.Add((at, tree.Triangle(index).Prim));
            at += sign * 0.005;
        }
        return hits;
    }

    public static IReadOnlyList<CoverLayer> Layers(IEnumerable<(double Z, int Prim)> column) {
        var layers = new List<CoverLayer>();
        foreach (var (z, prim) in column) {
            if (layers.Count > 0 && Math.Abs(z - layers[^1].ToZ) <= SameAssemblyFt)
                layers[^1] = layers[^1] with { ToZ = z, Owners = layers[^1].Owners.Contains(prim) ? layers[^1].Owners : [.. layers[^1].Owners, prim] };
            else layers.Add(new(z, z, [prim]));
        }
        return layers;
    }

    public static bool StandsOver(IReadOnlyList<CoverLayer> down, double lowerFloorZ, double storeyFt) {
        for (var i = 1; i < down.Count; i++)
            if (down[i - 1].ToZ - down[i].FromZ >= storeyFt) return Math.Abs(down[i].FromZ - lowerFloorZ) < 4;
        return true;
    }

    public static (double DepthFt, double AboveFt)? Overhang(Func<double, double?> coverAbove, double faceFt) {
        const double limit = 30, step = 0.25;
        double? above = null;
        var depth = 0.0;
        for (var r = step; r <= limit; r += step) {
            if (coverAbove(faceFt + r) is not { } height) break;
            above ??= height;
            depth = r;
        }
        return above is { } value ? (depth, value) : null;
    }

    public static double[] ThinDirection(IReadOnlyList<double[]> points) =>
        Enumerable.Range(0, 180).Select(degrees => degrees * Math.PI / 180).Select(a => new[] { Math.Cos(a), Math.Sin(a) })
            .OrderBy(n => Math.Round(Spread(points, n), 2)).First();

    private static double Spread(IReadOnlyList<double[]> points, double[] n) {
        double min = double.MaxValue, max = double.MinValue;
        foreach (var p in points) { var d = (p[0] * n[0]) + (p[1] * n[1]); min = Math.Min(min, d); max = Math.Max(max, d); }
        return max - min;
    }

    public static double[]? WallDirection(IEnumerable<double[]> rings, double x, double y, double reachFt) {
        var lengths = new double[180];
        foreach (var ring in rings)
            for (var i = 0; i < ring.Length; i += 2) {
                double ax = ring[i], ay = ring[i + 1], bx = ring[(i + 2) % ring.Length], by = ring[(i + 3) % ring.Length];
                var length = Math.Sqrt(((bx - ax) * (bx - ax)) + ((by - ay) * (by - ay)));
                if (length < 0.05) continue;
                var t = Math.Max(0, Math.Min(1, (((x - ax) * (bx - ax)) + ((y - ay) * (by - ay))) / (length * length)));
                var (dx, dy) = (ax + ((bx - ax) * t) - x, ay + ((by - ay) * t) - y);
                if ((dx * dx) + (dy * dy) > reachFt * reachFt) continue;
                lengths[(int)Math.Round((Math.Atan2(by - ay, bx - ax) * 180 / Math.PI) + 360) % 180] += Math.Min(length, 2 * reachFt);
            }
        double Near(int degrees) => Enumerable.Range(degrees - 3, 7).Sum(d => lengths[(d + 180) % 180]);
        var best = Enumerable.Range(0, 180).OrderByDescending(Near).ThenByDescending(d => lengths[d]).First();
        if (Near(best) < 0.6 * lengths.Sum() || Near(best) == 0) return null;
        var along = best * Math.PI / 180;
        return [-Math.Sin(along), Math.Cos(along)];
    }

    public static FlatShape Flatten(IReadOnlyList<double[]> points, double[] normal) {
        var flat = points.Select(p => (U: (p[1] * normal[0]) - (p[0] * normal[1]), Z: p[2])).Distinct().OrderBy(p => p.U).ThenBy(p => p.Z).ToList();
        var offsets = points.Select(p => (p[0] * normal[0]) + (p[1] * normal[1])).ToList();
        var hull = Half(flat).Concat(Half(Enumerable.Reverse(flat))).ToList();
        var area = Math.Abs(Enumerable.Range(0, hull.Count).Sum(i => (hull[i].U * hull[(i + 1) % hull.Count].Z) - (hull[(i + 1) % hull.Count].U * hull[i].Z))) / 2;
        return new(flat[0].U, flat[^1].U, flat.Min(p => p.Z), flat.Max(p => p.Z), (offsets.Min() + offsets.Max()) / 2, offsets.Max() - offsets.Min(), area);

        static IEnumerable<(double U, double Z)> Half(IEnumerable<(double U, double Z)> ordered) {
            var chain = new List<(double U, double Z)>();
            foreach (var p in ordered) {
                while (chain.Count > 1 && Turn(chain[^2], chain[^1], p) <= 0) chain.RemoveAt(chain.Count - 1);
                chain.Add(p);
            }
            return chain.Take(chain.Count - 1);
        }
        static double Turn((double U, double Z) o, (double U, double Z) a, (double U, double Z) b) =>
            ((a.U - o.U) * (b.Z - o.Z)) - ((a.Z - o.Z) * (b.U - o.U));
    }

    public static (double[] Normal, double AreaSqft) FacingUp(IEnumerable<Triangle3> triangles) {
        var sums = new Dictionary<(int, int, int), Vec3>();
        foreach (var t in triangles) {
            var n = (t.B - t.A).Cross(t.C - t.A);
            if (n.Length < 1e-9) continue;
            if (n.Z < 0) n *= -1;
            var key = ((int)Math.Round(n.X / n.Length * 10), (int)Math.Round(n.Y / n.Length * 10), (int)Math.Round(n.Z / n.Length * 10));
            sums[key] = sums.TryGetValue(key, out var sum) ? sum + n : n;
        }
        if (sums.Count == 0) return ([0, 0, 1], 0);
        var best = sums.Values.OrderByDescending(v => v.Length).First();
        return ([best.X / best.Length, best.Y / best.Length, best.Z / best.Length], best.Length / 4);
    }

    public static IReadOnlyDictionary<int, int> Repeats(IReadOnlyList<Claim> claims, Func<int, int, bool> samePlace) {
        bool Surrounds(int unit, int door) => claims[unit].AreaSqft > 0 && claims[unit].DoorsCutOut.Contains(door);
        var kept = new List<int>();
        var repeats = new Dictionary<int, int>();
        foreach (var i in Enumerable.Range(0, claims.Count).OrderBy(i => claims[i].AreaSqft == 0).ThenBy(i => !claims[i].HasGlass).ThenBy(i => claims[i].AreaSqft))
            if (kept.FindIndex(k => samePlace(k, i) && !Surrounds(k, i) && !Surrounds(i, k)) is var at and >= 0) repeats[i] = kept[at];
            else kept.Add(i);
        return repeats;
    }

    public static int EachInOnePlace(IReadOnlyCollection<string> collected, IReadOnlyList<(string Place, IEnumerable<string> Elements)> places) {
        var found = places.SelectMany(p => p.Elements.Select(element => (Element: element, p.Place))).ToLookup(e => e.Element, e => e.Place);
        var expected = new HashSet<string>(collected);
        var wrong = expected.Where(e => found[e].Count() != 1).Select(e => $"{e} is in {(found[e].Any() ? string.Join(" and ", found[e]) : "no list")}")
            .Concat(found.Where(e => !expected.Contains(e.Key)).Select(e => $"{e.Key} is in {string.Join(" and ", e)} but was never collected")).ToList();
        return wrong.Count == 0 ? expected.Count : throw new InvalidOperationException(
            $"The openings do not add up: {wrong.Count} of {expected.Count} elements are misplaced. {string.Join("; ", wrong.Take(5))}.");
    }

    public static IReadOnlyList<IReadOnlyList<int>> Units(IReadOnlyList<(string Key, double[] Normal, FlatShape Shape)> panels) =>
        Touching(panels, Enumerable.Range(0, panels.Count).ToList(), i => panels[i].Key).SelectMany(unit => {
            var shapes = unit.Select(i => panels[i].Shape).ToList();
            var box = (shapes.Max(s => s.U1) - shapes.Min(s => s.U0)) * (shapes.Max(s => s.Z1) - shapes.Min(s => s.Z0));
            return shapes.Sum(s => s.WidthFt * s.HeightFt) >= 0.8 * box ? [unit]
                : Touching(panels, unit, i => (Math.Round(panels[i].Shape.Z0 * 2), Math.Round(panels[i].Shape.Z1 * 2)));
        }).ToList();

    private static List<List<int>> Touching<T>(IReadOnlyList<(string Key, double[] Normal, FlatShape Shape)> panels, List<int> among, Func<int, T> key) {
        const double touchFt = 0.6;
        var group = Enumerable.Range(0, panels.Count).ToArray();
        int Root(int i) => group[i] == i ? i : group[i] = Root(group[i]);
        foreach (var i in among)
            foreach (var j in among.TakeWhile(j => j != i)) {
                var (a, b) = (panels[i], panels[j]);
                if (!Equals(key(i), key(j)) || Math.Abs((a.Normal[0] * b.Normal[0]) + (a.Normal[1] * b.Normal[1])) < 0.998) continue;
                var sameWay = (a.Normal[0] * b.Normal[0]) + (a.Normal[1] * b.Normal[1]) > 0;
                var (n, u0, u1) = sameWay ? (b.Shape.N, b.Shape.U0, b.Shape.U1) : (-b.Shape.N, -b.Shape.U1, -b.Shape.U0);
                if (Math.Abs(a.Shape.N - n) > touchFt || a.Shape.U0 > u1 + touchFt || u0 > a.Shape.U1 + touchFt
                    || a.Shape.Z0 > b.Shape.Z1 + touchFt || b.Shape.Z0 > a.Shape.Z1 + touchFt) continue;
                group[Root(i)] = Root(j);
            }
        return among.GroupBy(Root).Select(g => g.ToList()).ToList();
    }
}
