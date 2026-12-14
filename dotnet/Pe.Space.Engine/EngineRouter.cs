using System.Diagnostics;

namespace Pe.Space.Engine;

internal readonly record struct Profile(double WidthFt, double HeightFt, double ClearanceFt) {
    internal double Reach => Math.Sqrt(this.WidthFt * this.WidthFt + this.HeightFt * this.HeightFt) * 0.5 + this.ClearanceFt;
    internal BoxFrame Frame(Point from, Point to) => BoxFrame.FromSegment(from.X, from.Y, from.Z, to.X, to.Y, to.Z,
        this.WidthFt, this.HeightFt);
}

internal sealed record SweepWitness(object ElementId, string ElementKey, string? UniqueId, string? DocumentKey,
    string? LinkInstanceUniqueId, string Category, string Relation, double DistanceFt, double[] ClosestPoint, double[] ZRange);
internal sealed record SweepLeg(int Index, string Status, string Reason, bool ExactVerified, bool CoverageComplete,
    SweepWitness[] Witnesses, int TotalWitnesses);
internal sealed record RouteOption(double[][] Polyline, double LengthFt, bool ExactVerified, bool Certified, SweepLeg[] Segments);

internal static class EngineRouter {
    private const double ContactTol = 1e-9;
    private const double ColumnTol = 1e-6;
    private static readonly HashSet<string> Structure = new(StringComparer.OrdinalIgnoreCase) {
        "Structural Framing", "Structural Columns", "Structural Trusses", "Structural Foundations",
        "Structural Connections", "Structural Stiffeners", "Floors", "Roofs", "Columns"
    };
    private static readonly HashSet<string> Mep = new(StringComparer.OrdinalIgnoreCase) {
        "Ducts", "Duct Fittings", "Duct Accessories", "Flex Ducts", "Duct Insulations", "Duct Linings", "Air Terminals",
        "Pipes", "Pipe Fittings", "Pipe Accessories", "Flex Pipes", "Pipe Insulations",
        "Mechanical Equipment", "Conduits", "Conduit Fittings", "Cable Trays", "Cable Tray Fittings",
        "Electrical Equipment", "Electrical Fixtures", "Lighting Fixtures", "Lighting Devices",
        "Plumbing Fixtures", "Plumbing Equipment", "Sprinklers", "Fire Alarm Devices"
    };

    internal static object Sweep(ResidentWorld world, Point[] polyline, Profile profile, int maxWitnesses) {
        var watch = Stopwatch.StartNew();
        var legs = Verify(world, polyline, profile, maxWitnesses);
        var status = legs.Any(l => l.Status == "HIT") ? "HIT" : legs.Any(l => l.Status == "NEAR") ? "NEAR"
            : legs.Any(l => l.Status == "UNKNOWN") ? "UNKNOWN" : "CLEAR";
        return new {
            world.Revision, status, segments = legs, witnesses = legs.SelectMany(l => l.Witnesses).ToArray(),
            coverageComplete = legs.All(l => l.CoverageComplete), elapsedMs = watch.Elapsed.TotalMilliseconds, revitCalls = 0
        };
    }

    internal static object Probe(ResidentWorld world, Point[] points, double maxDistanceFt) {
        var watch = Stopwatch.StartNew();
        var samples = points.Select(p => ProbeColumn(world, p, maxDistanceFt)).ToArray();
        return new {
            world.Revision, points = samples, maxDistanceFt,
            elapsedMs = watch.Elapsed.TotalMilliseconds, revitCalls = 0
        };
    }

    internal static object Solve(WorldStore store, ResidentWorld world, Aabb corridor, Point from, Point to, Profile profile, int maxOptions) {
        var watch = Stopwatch.StartNew();
        if (!from.IsIn(corridor) || !to.IsIn(corridor)) throw new ArgumentException("Route endpoints must be inside corridor.");
        var fields = world.Fields;
        var field = fields.Find(f => f.Revision == world.Revision && f.Corridor == corridor && f.To == to && f.Profile == profile);
        var cached = field is not null;
        field ??= new CostToGoalField(world.Revision, corridor, to, profile);
        // A field with nowhere to reside cannot provide the promised steer token.
        if (!cached && world.GeometryBytes + field.ReservedBytes > store.MaxBytes)
            throw new EngineException(413, "route-exceeds-budget");

        var primary = field.RouteFrom(world, from);
        if (primary is null)
            return new { world.Revision, status = "NO_ROUTE", steerToken = (string?)null, options = Array.Empty<RouteOption>(),
                elapsedMs = watch.Elapsed.TotalMilliseconds, revitCalls = 0 };
        var paths = new List<Point[]> { primary };
        if (maxOptions > 1) {
            foreach (var via in field.AlternativeWaypoints(from)) {
                if (via == from || via == to || !IsFree(world, from, via, profile)) continue;
                if (field.RouteFrom(world, via) is not { } tail) continue;
                Point[] candidate = [from, .. tail];
                if (paths.Any(p => p.SequenceEqual(candidate))) continue;
                paths.Add(candidate);
                if (paths.Count == maxOptions) break;
            }
        }
        var options = paths.Select(path => Option(world, path, profile)).Where(option => option.ExactVerified)
            .OrderByDescending(option => option.Certified).ThenBy(option => option.LengthFt).ToArray();
        if (options.Length == 0)
            return new { world.Revision, status = "NO_ROUTE", steerToken = (string?)null, options,
                elapsedMs = watch.Elapsed.TotalMilliseconds, revitCalls = 0 };

        if (!cached && !store.RetainField(world, field)) throw new EngineException(413, "route-exceeds-budget");
        if (cached) {
            fields.Remove(field);
            fields.Add(field);
        }
        var token = field.Token(from);
        return new {
            world.Revision, status = options[0].Certified ? "CLEAR" : "UNKNOWN", steerToken = token, options,
            elapsedMs = watch.Elapsed.TotalMilliseconds, revitCalls = 0
        };
    }

    internal static object Steer(WorldStore store, ResidentWorld world, string token, Point waypoint) {
        var watch = Stopwatch.StartNew();
        var fields = world.Fields;
        var field = fields.Find(f => f.TryStart(token, out _));
        if (field is null || field.Revision != world.Revision || !field.TryStart(token, out var from))
            throw new EngineException(409, "stale");
        if (!waypoint.IsIn(field.Corridor)) throw new ArgumentException("Waypoint must be inside corridor.");
        fields.Remove(field);
        fields.Add(field);
        var profile = field.Profile;
        var tail = field.RouteFrom(world, waypoint);
        Point[]? head = null;
        if (tail is not null) {
            if (IsFree(world, from, waypoint, profile)) head = [from, waypoint];
            else {
                var firstLeg = new CostToGoalField(world.Revision, field.Corridor, waypoint, profile);
                if (world.ResidentBytes + firstLeg.ReservedBytes > store.MaxBytes)
                    throw new EngineException(413, "route-exceeds-budget");
                head = firstLeg.RouteFrom(world, from);
            }
        }
        var option = head is null || tail is null ? null : Option(world, [.. head, .. tail.Skip(1)], profile);
        if (option is { ExactVerified: false }) option = null;
        return new {
            world.Revision, steerToken = token, status = option is null ? "NO_ROUTE" : option.Certified ? "CLEAR" : "UNKNOWN",
            option, elapsedMs = watch.Elapsed.TotalMilliseconds, revitCalls = 0
        };
    }

    internal static bool IsFree(ResidentWorld world, Point from, Point to, Profile profile) =>
        !FindObstructions(world, profile.Frame(from, to), profile, null);

    private static RouteOption Option(ResidentWorld world, Point[] path, Profile profile) {
        var legs = Verify(world, path, profile, 8);
        double length = 0;
        for (var i = 1; i < path.Length; i++) length += path[i - 1].Distance(path[i]);
        return new RouteOption(path.Select(p => p.ToArray()).ToArray(), length,
            legs.All(l => l.ExactVerified), legs.All(l => l.Status == "CLEAR"), legs);
    }

    private static SweepLeg[] Verify(ResidentWorld world, Point[] path, Profile profile, int maxWitnesses) {
        var legs = new SweepLeg[path.Length - 1];
        for (var i = 0; i < legs.Length; i++) {
            var frame = profile.Frame(path[i], path[i + 1]);
            var coverage = world.Covers(frame.WorldBounds().Expand(profile.ClearanceFt));
            var witnesses = new List<SweepWitness>();
            var blocked = FindObstructions(world, frame, profile, witnesses);
            var ranked = witnesses.OrderBy(w => w.DistanceFt)
                .ThenBy(w => w.ElementId is long id ? id : long.MaxValue)
                .ThenBy(w => w.ElementKey, StringComparer.Ordinal).ToArray();
            var reason = ranked.FirstOrDefault()?.Relation switch {
                "HIT" => "surface-hit",
                "INSIDE" => "inside-solid",
                "NEAR" => "within-clearance",
                _ when blocked => "non-manifold-enclosure",
                _ when !coverage => "incomplete-coverage",
                _ => "certified-clear"
            };
            var status = ranked.FirstOrDefault()?.Relation switch {
                "HIT" or "INSIDE" => "HIT",
                "NEAR" => "NEAR",
                _ => blocked || !coverage ? "UNKNOWN" : "CLEAR"
            };
            legs[i] = new SweepLeg(i, status, reason, !blocked, coverage,
                ranked.Take(maxWitnesses).Select(w => w with { DistanceFt = Math.Round(w.DistanceFt, 6) }).ToArray(), ranked.Length);
        }
        return legs;
    }

    private static bool FindObstructions(ResidentWorld world, BoxFrame frame, Profile profile, List<SweepWitness>? witnesses) {
        var cap = Math.Max(profile.ClearanceFt, 1e-6);
        var reach = frame.WorldBounds().Expand(cap);
        var obstructed = false;
        return world.Tree.Any(reach, element => {
            var distance = cap;
            (double X, double Y, double Z) closest = default;
            var hit = false;
            element.Bvh.VisitOverlapping(reach, i => {
                if (hit && distance <= ContactTol) return;
                ref readonly var triangle = ref element.Geometry.Triangles[i];
                var gap = Geom.BoxTriangle(in frame, in triangle, distance, out var point);
                if (gap >= distance || gap > ContactTol && gap >= profile.ClearanceFt) return;
                hit = true;
                distance = gap;
                closest = point;
            });

            var relation = distance <= ContactTol ? "HIT" : "NEAR";
            if (distance > ContactTol && element.Bounds.Contains(frame.Cx, frame.Cy, frame.Cz)) {
                var containment = element.Topology?.Evaluate(frame.Cx, frame.Cy, frame.Cz)
                    ?? GeometryContainment.ContainmentResult.Indeterminate;
                if (containment == GeometryContainment.ContainmentResult.Indeterminate) obstructed = true;
                if (containment == GeometryContainment.ContainmentResult.Inside) {
                    element.Bvh.ClosestToBox(in frame, double.PositiveInfinity, out var wall, out closest);
                    hit = true;
                    distance = -Math.Max(wall, 1e-6);
                    relation = "INSIDE";
                }
            }
            if (hit) {
                obstructed = true;
                if (witnesses is not null) {
                    var g = element.Geometry;
                    witnesses.Add(new SweepWitness(g.ElementId, g.Key, g.UniqueId, g.DocumentKey, g.LinkInstanceUniqueId,
                        g.Category, relation, distance,
                        [Math.Round(closest.X, 6), Math.Round(closest.Y, 6), Math.Round(closest.Z, 6)],
                        [Math.Round(element.Bounds.MinZ, 3), Math.Round(element.Bounds.MaxZ, 3)]));
                }
            }
            return witnesses is null && obstructed;
        }) || obstructed;
    }

    private static object ProbeColumn(ResidentWorld world, Point point, double maxDistance) {
        var (px, py, pz) = point;
        var (minZ, maxZ) = (pz - maxDistance, pz + maxDistance);
        var reach = new Aabb(px - ColumnTol, py - ColumnTol, double.NegativeInfinity, px + ColumnTol, py + ColumnTol, maxZ);
        double? floor = null, overhead = null, ceiling = null, structure = null, mep = null;
        var overheadIsServiceOrStructure = false;
        var intervals = new List<(bool Structural, List<double> Z)>();
        world.Tree.Any(reach, element => {
            var category = element.Geometry.Category;
            var isCeiling = category.Equals("Ceilings", StringComparison.OrdinalIgnoreCase);
            var isStructure = Structure.Contains(category);
            var isMep = Mep.Contains(category);
            var hits = new List<double>();
            element.Bvh.VisitVerticalLine(px, py, double.PositiveInfinity, i => {
                if (!VerticalLineHitsTriZ(px, py, in element.Geometry.Triangles[i], out var z)) return;
                if (isStructure || isMep) hits.Add(z);
                if (z >= minZ && z <= pz && (floor is null || z > floor)) floor = z;
                if (z < pz || z > maxZ) return;
                if (overhead is null || z < overhead) {
                    overhead = z;
                    overheadIsServiceOrStructure = isStructure || isMep;
                }
                if (isCeiling) ceiling = Min(ceiling, z);
                if (isStructure) structure = Min(structure, z);
                if (isMep) mep = Min(mep, z);
            });
            if (hits.Count > 0) intervals.Add((isStructure, hits));
            return false;
        });
        var soffit = ceiling ?? (overheadIsServiceOrStructure ? null : overhead);
        double? headroom = null;
        if (soffit is { } z0) {
            structure = null;
            mep = null;
            foreach (var (isStructure, hits) in intervals) {
                hits.Sort();
                var unique = 0;
                for (var i = 0; i < hits.Count; i++) {
                    var z = hits[i];
                    if (unique == 0 || z - hits[unique - 1] > 1e-5) hits[unique++] = z;
                }
                var origin = z0 + 1e-4;
                for (var i = 0; i < unique; i += 2) {
                    var lo = hits[i];
                    var hi = i + 1 < unique ? hits[i + 1] : lo;
                    if (hi <= origin || lo > maxZ) continue;
                    var obstruction = lo <= origin ? z0 : lo;
                    if (isStructure) structure = Min(structure, obstruction);
                    else mep = Min(mep, obstruction);
                    break;
                }
            }
            var top = structure is { } s ? Min(mep, s) : mep;
            if (top is { } z1) headroom = Math.Round(Math.Max(0, z1 - z0), 4);
        }
        return new {
            at = point.ToArray(), floorZ = Round(floor), ceilingSoffitZ = Round(soffit),
            lowestStructureAboveCeilingZ = Round(structure), lowestMepAboveCeilingZ = Round(mep),
            plenumHeadroomFt = headroom, coverageComplete = world.Covers(new Aabb(px, py, minZ, px, py, maxZ))
        };

        static double? Round(double? z) => z.HasValue ? Math.Round(z.Value, 6) : null;
        static double Min(double? z, double candidate) => z.HasValue ? Math.Min(z.Value, candidate) : candidate;
    }

    private static bool VerticalLineHitsTriZ(double px, double py, in Tri t, out double hitZ) {
        hitZ = 0;
        double e1x = t.B.X - t.A.X, e1y = t.B.Y - t.A.Y, e1z = t.B.Z - t.A.Z;
        double e2x = t.C.X - t.A.X, e2y = t.C.Y - t.A.Y, e2z = t.C.Z - t.A.Z;
        var det = (e1x * e2y) - (e1y * e2x);
        if (Math.Abs(det) < 1e-12) return false;
        var inv = 1.0 / det;
        double dx = px - t.A.X, dy = py - t.A.Y;
        var u = ((dx * e2y) - (dy * e2x)) * inv;
        if (u < -1e-7 || u > 1.0 + 1e-7) return false;
        var v = ((e1x * dy) - (e1y * dx)) * inv;
        if (v < -1e-7 || u + v > 1.0 + 1e-7) return false;
        hitZ = t.A.Z + (u * e1z) + (v * e2z);
        return true;
    }
}

/// <summary>Lazy reverse shortest-path search over exact-tested 3D grid edges.</summary>
internal sealed class CostToGoalField {
    private const int MaxCells = 48_000;
    private const int MaxTokens = 64;
    private readonly int _nx, _ny, _nz;
    private readonly double _dx, _dy, _dz;
    private readonly Dictionary<string, Point> _starts = new(StringComparer.Ordinal);
    private readonly Queue<string> _tokenOrder = new();
    private readonly PriorityQueue<int, double> _frontier = new();
    private double[]? _cost;
    private int[]? _next;
    private bool[]? _settled;

    internal CostToGoalField(long revision, Aabb corridor, Point to, Profile profile) {
        this.Revision = revision;
        this.Corridor = corridor;
        this.To = to;
        this.Profile = profile;
        this.DependencyBounds = corridor.Expand(profile.Reach + 1e-6);
        var (x, y, z) = (corridor.MaxX - corridor.MinX, corridor.MaxY - corridor.MinY, corridor.MaxZ - corridor.MinZ);
        var step = Math.Max(0.25, Math.Min(1, Math.Min(profile.WidthFt, profile.HeightFt) * 0.5));
        while ((Math.Ceiling(x / step) + 1) * (Math.Ceiling(y / step) + 1) * (Math.Ceiling(z / step) + 1) > MaxCells)
            step *= 1.25;
        this._nx = (int)Math.Ceiling(x / step) + 1;
        this._ny = (int)Math.Ceiling(y / step) + 1;
        this._nz = (int)Math.Ceiling(z / step) + 1;
        this._dx = this._nx == 1 ? 0 : x / (this._nx - 1);
        this._dy = this._ny == 1 ? 0 : y / (this._ny - 1);
        this._dz = this._nz == 1 ? 0 : z / (this._nz - 1);
    }

    internal long Revision { get; set; }
    internal Aabb Corridor { get; }
    internal Aabb DependencyBounds { get; }
    internal Point To { get; }
    internal Profile Profile { get; }
    internal int TokenCount => this._starts.Count;
    // Reserve the grid, token dictionary and the queue's geometric growth up front. Each settled
    // node can relax at most three edges on average; every undirected edge relaxes at most once.
    internal long ReservedBytes => 24_576L + this._nx * this._ny * this._nz * 128L;

    internal string Token(Point from) {
        if (this._starts.Count >= MaxTokens) this._starts.Remove(this._tokenOrder.Dequeue());
        var token = Guid.NewGuid().ToString("N");
        this._starts.Add(token, from);
        this._tokenOrder.Enqueue(token);
        return token;
    }

    internal bool TryStart(string token, out Point from) => this._starts.TryGetValue(token, out from);

    internal Point[]? RouteFrom(ResidentWorld world, Point from) {
        if (EngineRouter.IsFree(world, from, this.To, this.Profile)) return [from, this.To];
        if (this._cost is null) this.Seed(world);
        var connections = this.Nearby(from).Where(i => EngineRouter.IsFree(world, from, this.At(i), this.Profile))
            .ToDictionary(i => i, i => from.Distance(this.At(i)));
        if (connections.Count == 0) return null;

        var entry = -1;
        var best = double.PositiveInfinity;
        foreach (var (cell, connector) in connections) {
            if (this._settled![cell]) Consider(cell, connector);
        }
        while (this._frontier.TryPeek(out _, out var pending) && pending <= best
            && this._frontier.TryDequeue(out var cell, out var cost)) {
            if (this._settled![cell]) continue;
            this._settled[cell] = true;
            var at = this.At(cell);
            foreach (var neighbor in this.Neighbors(cell)) {
                if (this._settled[neighbor]) continue;
                var next = this.At(neighbor);
                var through = cost + at.Distance(next);
                if (through >= this._cost![neighbor] || !EngineRouter.IsFree(world, at, next, this.Profile)) continue;
                this._cost[neighbor] = through;
                this._next![neighbor] = cell;
                this._frontier.Enqueue(neighbor, through);
            }
            if (connections.TryGetValue(cell, out var connector)) Consider(cell, connector);
        }
        if (entry < 0) return null;

        var path = new List<Point> { from };
        for (var cell = entry; cell >= 0; cell = this._next![cell]) {
            var at = this.At(cell);
            if (path[^1] != at) path.Add(at);
        }
        if (path[^1] != this.To) path.Add(this.To);
        var simplified = new List<Point> { from };
        for (var i = 0; i < path.Count - 1;) {
            var end = path.Count - 1;
            if (!EngineRouter.IsFree(world, path[i], path[end], this.Profile)) {
                end = Math.Min(end, i + 8);
                while (end > i + 1 && !EngineRouter.IsFree(world, path[i], path[end], this.Profile)) end--;
            }
            simplified.Add(path[end]);
            i = end;
        }
        return simplified.ToArray();

        void Consider(int cell, double connector) {
            var cost = this._cost![cell] + connector;
            if (cost > best || cost == best && cell >= entry) return;
            entry = cell;
            best = cost;
        }
    }

    internal IEnumerable<Point> AlternativeWaypoints(Point from) {
        if (from == this.To) yield break;
        var frame = this.Profile.Frame(from, this.To);
        var center = new Point((from.X + this.To.X) * 0.5, (from.Y + this.To.Y) * 0.5, (from.Z + this.To.Z) * 0.5);
        var step = Math.Max(0.5, this.Profile.Reach);
        for (var n = 1; n <= 4; n++) {
            foreach (var sign in new[] { -1, 1 }) {
                var d = n * sign * step;
                var lateral = new Point(center.X + frame.Bx * d, center.Y + frame.By * d, center.Z + frame.Bz * d);
                var vertical = new Point(center.X + frame.Ux * d, center.Y + frame.Uy * d, center.Z + frame.Uz * d);
                if (lateral.IsIn(this.Corridor)) yield return lateral;
                if (vertical.IsIn(this.Corridor)) yield return vertical;
            }
        }
    }

    private void Seed(ResidentWorld world) {
        var count = this._nx * this._ny * this._nz;
        this._cost = new double[count];
        Array.Fill(this._cost, double.PositiveInfinity);
        this._next = new int[count];
        this._settled = new bool[count];
        foreach (var cell in this.Nearby(this.To)) {
            var point = this.At(cell);
            if (!EngineRouter.IsFree(world, point, this.To, this.Profile)) continue;
            var cost = point.Distance(this.To);
            this._cost[cell] = cost;
            this._next[cell] = -1;
            this._frontier.Enqueue(cell, cost);
        }
    }

    private int Index(int x, int y, int z) => x + this._nx * (y + this._ny * z);
    private (int X, int Y, int Z) Indices(int i) => (i % this._nx, i / this._nx % this._ny, i / this._nx / this._ny);

    private Point At(int cell) {
        var (x, y, z) = this.Indices(cell);
        return new Point(x == this._nx - 1 ? this.Corridor.MaxX : this.Corridor.MinX + x * this._dx,
            y == this._ny - 1 ? this.Corridor.MaxY : this.Corridor.MinY + y * this._dy,
            z == this._nz - 1 ? this.Corridor.MaxZ : this.Corridor.MinZ + z * this._dz);
    }

    private IEnumerable<int> Nearby(Point point) {
        var x = this._nx == 1 ? 0 : (int)Math.Round((point.X - this.Corridor.MinX) / this._dx);
        var y = this._ny == 1 ? 0 : (int)Math.Round((point.Y - this.Corridor.MinY) / this._dy);
        var z = this._nz == 1 ? 0 : (int)Math.Round((point.Z - this.Corridor.MinZ) / this._dz);
        for (var i = Math.Max(0, x - 1); i <= Math.Min(this._nx - 1, x + 1); i++)
            for (var j = Math.Max(0, y - 1); j <= Math.Min(this._ny - 1, y + 1); j++)
                for (var k = Math.Max(0, z - 1); k <= Math.Min(this._nz - 1, z + 1); k++)
                    yield return this.Index(i, j, k);
    }

    private IEnumerable<int> Neighbors(int cell) {
        var (x, y, z) = this.Indices(cell);
        if (x > 0) yield return this.Index(x - 1, y, z);
        if (x + 1 < this._nx) yield return this.Index(x + 1, y, z);
        if (y > 0) yield return this.Index(x, y - 1, z);
        if (y + 1 < this._ny) yield return this.Index(x, y + 1, z);
        if (z > 0) yield return this.Index(x, y, z - 1);
        if (z + 1 < this._nz) yield return this.Index(x, y, z + 1);
    }
}
