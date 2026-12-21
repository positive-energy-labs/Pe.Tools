using Newtonsoft.Json;
using Pe.Revit.Takeoff;

namespace Pe.Revit.Takeoff.Rhvac;


public sealed record ConventionAssemblies(
    RhvacAssembly Wall,
    RhvacAssembly Roof,
    RhvacAssembly SlabFloor,
    RhvacAssembly FramedFloor
);

public sealed record Conventions(
    double TrueNorthAngleRadians,
    double RoofAreaMultiplier,
    double WallProbeFeet,
    double CoverageCellFeet,
    double UncoveredFractionThreshold,
    List<string> SlabLevels,
    ConventionAssemblies Assemblies
);

public static class RhvacCandidateBuilder
{
    private const double MinWallEdgeFeet = 0.5;
    private const double MaxRasterPitchFeet = 1.0;
    private const double StairEdgeCells = 2.5;


    internal static double? DeriveGridPitch(IEnumerable<List<double[]>> loops)
    {
        var components = new List<double>();
        foreach (var loop in loops)
        {
            for (var i = 0; i < loop.Count; i++)
            {
                var p = loop[i];
                var q = loop[(i + 1) % loop.Count];
                var dx = Math.Abs(q[0] - p[0]);
                var dy = Math.Abs(q[1] - p[1]);
                if (dx > 1e-6)
                    components.Add(dx);
                if (dy > 1e-6)
                    components.Add(dy);
            }
        }

        return components
            .Where(component => component <= MaxRasterPitchFeet)
            .GroupBy(component => Math.Round(component, 6, MidpointRounding.AwayFromZero))
            .Where(group => group.Count() > 1)
            .OrderByDescending(group => group.Count())
            .ThenBy(group => group.Key)
            .Select(group => (double?)group.Key)
            .FirstOrDefault();
    }

    internal static void SimplifyLevelLoops(List<TakeoffRoomShape> rooms)
    {
        var pitch = DeriveGridPitch(rooms.SelectMany(room => room.Holes.Prepend(room.Outer)));
        if (pitch is not <= MaxRasterPitchFeet)
            return;
        foreach (var room in rooms)
        {
            var (outer, holes) = SimplifyShape(room.Outer, room.Holes, pitch.Value);
            room.Outer.Clear();
            room.Outer.AddRange(outer);
            room.Holes.Clear();
            room.Holes.AddRange(holes);
        }
    }

    private static (List<double[]> Outer, List<List<double[]>> Holes) SimplifyShape(
        List<double[]> outer,
        List<List<double[]>> holes,
        double pitch
    )
    {
        static double NetArea(List<double[]> o, List<List<double[]>> hs) =>
            Math.Abs(TakeoffGeometry.SignedArea(o))
            - hs.Sum(hole => Math.Abs(TakeoffGeometry.SignedArea(hole)));

        var rawArea = NetArea(outer, holes);
        var gate = Math.Max(0.5, 0.01 * Math.Abs(rawArea));
        foreach (var tolerance in new[] { pitch, pitch / 2, pitch / 4 })
        {
            var simpleOuter = SimplifyOnce(outer, pitch, tolerance);
            if (simpleOuter.Count < 3)
                continue;
            var simpleHoles = holes
                .Select(hole => SimplifyOnce(hole, pitch, tolerance))
                .Where(hole => hole.Count >= 3)
                .ToList();
            if (Math.Abs(NetArea(simpleOuter, simpleHoles) - rawArea) <= gate)
                return (simpleOuter, simpleHoles);
        }

        var exactOuter = CollapseCollinear(outer);
        var exactHoles = holes.Select(CollapseCollinear).Where(hole => hole.Count >= 3).ToList();
        return exactOuter.Count >= 3 ? (exactOuter, exactHoles) : (outer, holes);
    }

    private static List<double[]> SimplifyOnce(List<double[]> ring, double pitch, double tolerance)
    {
        var stairMax = StairEdgeCells * pitch;
        var mid = new List<double[]>(ring.Count);
        for (var i = 0; i < ring.Count; i++)
        {
            var a = ring[i];
            var b = ring[(i + 1) % ring.Count];
            if (Math.Sqrt(((b[0] - a[0]) * (b[0] - a[0])) + ((b[1] - a[1]) * (b[1] - a[1]))) <= stairMax)
                mid.Add(new[] { (a[0] + b[0]) / 2, (a[1] + b[1]) / 2 });
            else
            {
                mid.Add(a);
                mid.Add(b);
            }
        }

        var pts = CollapseCollinear(mid);
        if (pts.Count < 4)
            return pts;

        var far = 0;
        var farDist = -1.0;
        for (var i = 1; i < pts.Count; i++)
        {
            var d = Math.Sqrt(
                ((pts[i][0] - pts[0][0]) * (pts[i][0] - pts[0][0]))
                + ((pts[i][1] - pts[0][1]) * (pts[i][1] - pts[0][1]))
            );
            if (d > farDist)
            {
                farDist = d;
                far = i;
            }
        }

        var chainA = SimplifyChain(pts.GetRange(0, far + 1), tolerance);
        var chainB = SimplifyChain(pts.GetRange(far, pts.Count - far).Append(pts[0]).ToList(), tolerance);
        var result = chainA.Take(chainA.Count - 1).Concat(chainB.Take(chainB.Count - 1)).ToList();
        return result.Count >= 3 ? result : pts;
    }

    private static List<double[]> CollapseCollinear(List<double[]> ring)
    {
        var deduped = ring
            .Where((p, i) =>
            {
                var prev = ring[(i + ring.Count - 1) % ring.Count];
                return Math.Abs(p[0] - prev[0]) > 1e-9 || Math.Abs(p[1] - prev[1]) > 1e-9;
            })
            .ToList();
        return deduped
            .Where((p, i) =>
            {
                var prev = deduped[(i + deduped.Count - 1) % deduped.Count];
                var next = deduped[(i + 1) % deduped.Count];
                return Deviation(p, prev, next) > 1e-9;
            })
            .ToList();
    }

    private static List<double[]> SimplifyChain(List<double[]> pts, double tolerance)
    {
        var keep = new bool[pts.Count];
        keep[0] = keep[pts.Count - 1] = true;
        var spans = new Stack<(int First, int Last)>();
        spans.Push((0, pts.Count - 1));
        while (spans.Count > 0)
        {
            var (first, last) = spans.Pop();
            var maxDeviation = tolerance;
            var split = -1;
            for (var i = first + 1; i < last; i++)
            {
                var d = Deviation(pts[i], pts[first], pts[last]);
                if (d > maxDeviation)
                {
                    maxDeviation = d;
                    split = i;
                }
            }

            if (split >= 0)
            {
                keep[split] = true;
                spans.Push((first, split));
                spans.Push((split, last));
            }
        }

        return pts.Where((_, i) => keep[i]).ToList();
    }

    private static double Deviation(double[] p, double[] a, double[] b)
    {
        var abx = b[0] - a[0];
        var aby = b[1] - a[1];
        var apx = p[0] - a[0];
        var apy = p[1] - a[1];
        var len = Math.Sqrt((abx * abx) + (aby * aby));
        return len < 1e-9
            ? Math.Sqrt((apx * apx) + (apy * apy))
            : Math.Abs((abx * apy) - (aby * apx)) / len;
    }

    public static Conventions LoadConventions(string path)
    {
        var conventions = JsonConvert.DeserializeObject<Conventions>(File.ReadAllText(path))
            ?? throw new InvalidDataException($"{path}: empty conventions file.");
        if (conventions.WallProbeFeet <= 0 || conventions.CoverageCellFeet <= 0)
            throw new InvalidDataException($"{path}: wallProbeFeet and coverageCellFeet must be positive.");
        if (conventions.UncoveredFractionThreshold is <= 0 or >= 1)
            throw new InvalidDataException($"{path}: uncoveredFractionThreshold must be in (0, 1).");
        if (conventions.RoofAreaMultiplier <= 0)
            throw new InvalidDataException($"{path}: roofAreaMultiplier must be positive.");
        if (conventions.SlabLevels is null)
            throw new InvalidDataException($"{path}: slabLevels is required.");
        if (conventions.Assemblies is not { Wall: not null, Roof: not null, SlabFloor: not null, FramedFloor: not null })
            throw new InvalidDataException($"{path}: assemblies.wall/roof/slabFloor/framedFloor are all required.");
        return conventions;
    }

    public static List<RhvacRoom> Build(IReadOnlyList<LevelTakeoff> levels, Conventions conventions)
    {
        var ordered = levels
            .Select(level => level with {
                Rooms = level.Rooms.Select(room => room with {
                    Outer = room.Outer.ToList(),
                    Holes = room.Holes.ToList(),
                }).ToList(),
            })
            .OrderBy(level => level.Elevation)
            .ToList();
        foreach (var level in ordered)
            SimplifyLevelLoops(level.Rooms);
        var rooms = new List<RhvacRoom>();
        var number = 0;
        for (var levelIndex = 0; levelIndex < ordered.Count; levelIndex++)
        {
            var level = ordered[levelIndex];
            // TODO: 2026-12-21 Account for intermediate landings before using elevation adjacency for split-level coverage.
            var below = levelIndex > 0 ? ordered[levelIndex - 1] : null;
            var above = levelIndex < ordered.Count - 1 ? ordered[levelIndex + 1] : null;
            var isSlab = conventions.SlabLevels.Contains(level.LevelName);

            foreach (var shape in level.Rooms)
            {
                number++;
                var room = new RhvacRoom(number, $"{level.LevelName}:{shape.Id}", shape.RawSqft, shape.MeanCeilingFt);
                var exteriorPerimeter = AddWalls(room, shape, level, conventions);

                if (isSlab)
                {
                    room.Floors.Add(new RhvacFloor(conventions.Assemblies.SlabFloor, shape.RawSqft, exteriorPerimeter));
                }
                else if (below is not null)
                {
                    var uncovered = UncoveredFraction(shape, below, conventions.CoverageCellFeet);
                    if (uncovered > conventions.UncoveredFractionThreshold)
                        room.Floors.Add(new RhvacFloor(
                            conventions.Assemblies.FramedFloor,
                            uncovered * shape.RawSqft,
                            0
                        ));
                }

                var roofFraction = above is null ? 1.0 : UncoveredFraction(shape, above, conventions.CoverageCellFeet);
                if (roofFraction > conventions.UncoveredFractionThreshold)
                    room.Roofs.Add(new RhvacRoof(
                        conventions.Assemblies.Roof,
                        roofFraction * shape.RawSqft,
                        conventions.RoofAreaMultiplier
                    ));

                rooms.Add(room);
            }
        }

        return rooms;
    }

    private static double AddWalls(
        RhvacRoom room,
        TakeoffRoomShape shape,
        LevelTakeoff level,
        Conventions conventions
    )
    {
        var lengthByDirection = new double[8];
        var exteriorPerimeter = 0.0;
        var outer = shape.Outer;
        for (var index = 0; index < outer.Count; index++)
        {
            var p = outer[index];
            var q = outer[(index + 1) % outer.Count];
            var dx = q[0] - p[0];
            var dy = q[1] - p[1];
            var length = Math.Sqrt((dx * dx) + (dy * dy));
            if (length <= MinWallEdgeFeet)
                continue;

            var nx = dy / length;
            var ny = -dx / length;
            var probeX = ((p[0] + q[0]) / 2) + (nx * conventions.WallProbeFeet);
            var probeY = ((p[1] + q[1]) / 2) + (ny * conventions.WallProbeFeet);

            var interior = level.Rooms.Any(other =>
                !ReferenceEquals(other, shape) && Inside(other, probeX, probeY));
            if (interior)
                continue;

            lengthByDirection[Bucket(nx, ny, conventions.TrueNorthAngleRadians)] += length;
            exteriorPerimeter += length;
        }

        for (var direction = 0; direction < 8; direction++)
        {
            if (lengthByDirection[direction] > 0)
                room.Walls.Add(new RhvacWall(
                    conventions.Assemblies.Wall,
                    lengthByDirection[direction],
                    shape.MeanCeilingFt,
                    (RhvacWallDirection)direction
                ));
        }

        return exteriorPerimeter;
    }

    private static double UncoveredFraction(TakeoffRoomShape shape, LevelTakeoff neighbor, double cellFeet)
    {
        var minX = shape.Outer.Min(v => v[0]);
        var maxX = shape.Outer.Max(v => v[0]);
        var minY = shape.Outer.Min(v => v[1]);
        var maxY = shape.Outer.Max(v => v[1]);

        var total = 0;
        var uncovered = 0;
        for (var y = minY + (cellFeet / 2); y < maxY; y += cellFeet)
        {
            for (var x = minX + (cellFeet / 2); x < maxX; x += cellFeet)
            {
                if (!Inside(shape, x, y))
                    continue;
                total++;
                if (!neighbor.Rooms.Any(other => Inside(other, x, y)))
                    uncovered++;
            }
        }

        if (total == 0)
            throw new InvalidDataException(
                $"Room {shape.Id}: no raster cells at {cellFeet} ft — polygon degenerate or cell too coarse."
            );
        return (double)uncovered / total;
    }

    private static int Bucket(double nx, double ny, double trueNorthAngleRadians)
    {
        var azimuthDegrees = ((Math.Atan2(nx, ny) + trueNorthAngleRadians) * 180.0 / Math.PI) % 360.0;
        var bucket = (int)Math.Round(azimuthDegrees / 45.0) % 8;
        return bucket < 0 ? bucket + 8 : bucket;
    }

    private static bool Inside(TakeoffRoomShape shape, double x, double y) =>
        InsideLoop(shape.Outer, x, y) && !shape.Holes.Any(hole => InsideLoop(hole, x, y));

    private static bool InsideLoop(List<double[]> loop, double x, double y)
    {
        var inside = false;
        for (int i = 0, j = loop.Count - 1; i < loop.Count; j = i++)
        {
            var pi = loop[i];
            var pj = loop[j];
            if (pi[1] > y != pj[1] > y
                && x < ((pj[0] - pi[0]) * (y - pi[1]) / (pj[1] - pi[1])) + pi[0])
                inside = !inside;
        }

        return inside;
    }
}
