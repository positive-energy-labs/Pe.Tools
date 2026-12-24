namespace Pe.Space.Routing;

public sealed partial class CorridorRouter {
    private sealed class Search(CorridorRouter route, List<Obstacle> obstacles, CancellationToken cancellation) {
        private readonly SceneFocusIndex _index = new(obstacles.Select(o => o.Box.Expand(o.Error)).ToArray());
        private readonly double _gap = route._clearance + 1e-7;
        private int _remaining = 100_000;
        private bool _blind;
        public string Refusal { get; private set; } = "No path found with the requested leads, turn room and clearance.";

        public IEnumerable<Vec3[]> Candidates() {
            var a = route._from;
            var b = route._to;
            var seen = new List<Vec3[]>();
            if (Axis(b.Point - a.Point) >= 0 && route._waypoints.Length == 0) {
                Vec3[] straight = [a.Point, b.Point];
                seen.Add(straight);
                yield return straight;
            }

            var exits = new[] { a.Exit(route.Setback), b.Exit(route.Setback) };
            var stops = new[] { exits[0] }.Concat(route._waypoints).Append(exits[1]).ToArray();
            if (stops.Any(point => !route.Corridor.Contains(point))) {
                this.Refusal = "A lead exit or steering point is outside the corridor.";
                yield break;
            }

            var d = exits[1] - exits[0];
            var span = Math.Abs(d.X) >= Math.Max(Math.Abs(d.Y), Math.Abs(d.Z)) ? 0 : Math.Abs(d.Y) >= Math.Abs(d.Z) ? 1 : 2;
            var mid = (exits[0] + exits[1]) * 0.5;
            var offset = Math.Ceiling(Math.Max(2 * route.Setback, route._cell) / route._cell) * route._cell;
            if (!Valid(offset)) yield break;
            var axes = Enumerable.Range(0, 3).Select(axis => Planes(axis)).ToArray();
            if (axes.Any(axis => axis.Length > 4096)) {
                this.Refusal = "Too many obstacle planes. Narrow the corridor or increase the cell size.";
                yield break;
            }

            for (var variant = 0; variant < 5 && this._remaining > 0; variant++)
                if (Trace(variant) is { } path) yield return path;
            if (seen.Count == 0 && this._remaining > 0) {
                this._blind = true;
                if (Trace(0) is { } path) yield return path;
            }

            Vec3[]? Trace(int variant) {
                var across = (span + 1 + (variant - 1) / 2) % 3;
                var sign = variant % 2 == 1 ? 1 : -1;
                var line = new List<Vec3> { a.Point, exits[0] };
                var heading = (Axis: Axis(a.Direction), Width: WidthAxis(Axis(a.Direction)));
                for (var i = 1; i < stops.Length; i++) {
                    if (stops[i] == stops[i - 1]) continue;
                    var landing = i == stops.Length - 1 ? Axis(b.Direction) : -1;
                    if (!this.Connect(axes, stops[i - 1], stops[i], landing, ref heading, Blocked, line)) return null;
                }
                line.Add(b.Point);
                var path = Simplify(line).ToArray();
                if (seen.Any(previous => previous.SequenceEqual(path))) return null;
                seen.Add(path);
                return path;

                bool Blocked(Vec3 p, Vec3 q, int width) {
                    var cut = Coord(mid, span);
                    if (variant != 0 && (Coord(p, span) - cut) * (Coord(q, span) - cut) <= 0
                        && Math.Min(sign * (Coord(p, across) - Coord(mid, across)),
                            sign * (Coord(q, across) - Coord(mid, across))) < offset) return true;
                    var run = Axis(q - p);
                    var side = route.Reserve(run, run, width)
                        + new Vec3(run == 0 ? 0 : this._gap, run == 1 ? 0 : this._gap, run == 2 ? 0 : this._gap);
                    return !this.Clear(Aabb.Empty.Include(p - side).Include(p + side).Include(q - side).Include(q + side));
                }
            }

            double[] Planes(int axis) {
                var (lo, hi) = Range(route.Corridor, axis);
                var pads = new[] { route.Elbow, route._width / 2, route._height / 2 }.Distinct().Select(p => p + this._gap).ToArray();
                var least = pads.Min();
                var cuts = new SortedSet<double>(stops.Select(p => Coord(p, axis)));
                Add(Coord(mid, axis) + offset);
                Add(Coord(mid, axis) - offset);
                foreach (var obstacle in obstacles)
                foreach (var pad in pads) {
                    var (min, max) = Range(obstacle.Box.Expand(pad + obstacle.Error), axis);
                    Add(lo + Math.Floor((min - lo) / route._cell) * route._cell);
                    Add(lo + Math.Ceiling((max - lo) / route._cell) * route._cell);
                }
                return cuts.ToArray();

                void Add(double value) {
                    if (value >= lo + least && value <= hi - least) cuts.Add(value);
                }
            }
        }

        private bool Clear(Aabb reach) => route.Corridor.Contains(reach) && (this._blind || !this._index.Overlaps(reach, 0));
        private bool Bend(Vec3 p, int from, int to, int width) {
            var turn = route.Reserve(from, to, width);
            return this.Clear(Aabb.Empty.Include(p - turn).Include(p + turn).Expand(this._gap));
        }

        private static double Coord(Vec3 p, int i) => i == 0 ? p.X : i == 1 ? p.Y : p.Z;
        private static (double Min, double Max) Range(Aabb b, int i) => i == 0 ? (b.MinX, b.MaxX)
            : i == 1 ? (b.MinY, b.MaxY) : (b.MinZ, b.MaxZ);

        private readonly record struct Node(int X, int Y, int Z, int Axis, int Width);
        private readonly record struct Visit(double Score, int Serial, Node Node, double Cost) : IComparable<Visit> {
            public int CompareTo(Visit other) => (this.Score, this.Serial).CompareTo((other.Score, other.Serial));
        }

        private bool Connect(double[][] axes, Vec3 start, Vec3 end, int landing, ref (int Axis, int Width) heading,
            Func<Vec3, Vec3, int, bool> blocked, List<Vec3> line) {
            Vec3 At(Node n) => new(axes[0][n.X], axes[1][n.Y], axes[2][n.Z]);
            double Remaining(Vec3 p) => Math.Abs(end.X - p.X) + Math.Abs(end.Y - p.Y) + Math.Abs(end.Z - p.Z);
            var first = new Node(Array.BinarySearch(axes[0], start.X), Array.BinarySearch(axes[1], start.Y),
                Array.BinarySearch(axes[2], start.Z), heading.Axis, heading.Width);
            var cost = new Dictionary<Node, double> { [first] = 0 };
            var parent = new Dictionary<Node, Node>();
            var bend = new Dictionary<Node, Vec3?> { [first] = null };
            bool Spaced(Vec3? from, Vec3 at) => from is not { } b || (at - b).Length >= 2 * route.Setback;
            var queue = new SortedSet<Visit> { new(0, 0, first, 0) };
            var serial = 0;
            while (queue.Count > 0) {
                var entry = queue.Min;
                queue.Remove(entry);
                if (--this._remaining < 0) {
                    this.Refusal = "Search budget exhausted. Narrow the corridor or increase the cell size.";
                    return false;
                }
                if ((this._remaining & 255) == 0) cancellation.ThrowIfCancellationRequested();
                var n = entry.Node;
                if (cost[n] < entry.Cost) continue;
                var p = At(n);
                if (p == end) {
                    heading = (n.Axis, n.Width);
                    var begin = line.Count;
                    for (; n != first; n = parent[n]) line.Add(At(n));
                    line.Reverse(begin, line.Count - begin);
                    return true;
                }
                for (var axis = 0; axis < 3; axis++)
                for (var step = -1; step <= 1; step += 2) {
                    var width = n.Width == axis ? n.Axis : n.Width;
                    var next = axis switch {
                        0 => new Node(n.X + step, n.Y, n.Z, axis, width),
                        1 => new Node(n.X, n.Y + step, n.Z, axis, width),
                        _ => new Node(n.X, n.Y, n.Z + step, axis, width)
                    };
                    if ((uint)next.X >= axes[0].Length || (uint)next.Y >= axes[1].Length || (uint)next.Z >= axes[2].Length) continue;
                    var q = At(next);
                    var turn = n.Axis >= 0 && n.Axis != axis;
                    var candidate = entry.Cost + (p - q).Length + (turn ? route.Size : 0);
                    var run = turn ? p : bend[n];
                    if (cost.TryGetValue(next, out var best) && best <= candidate || blocked(p, q, width)
                        || turn && (!Spaced(bend[n], p) || !this.Bend(p, n.Axis, axis, width))
                        || q == end && landing >= 0 && axis != landing && (!Spaced(run, q) || !this.Bend(q, axis, landing, width))) continue;
                    cost[next] = candidate;
                    parent[next] = n;
                    bend[next] = run;
                    queue.Add(new(candidate + Remaining(q), ++serial, next, candidate));
                }
            }
            return false;
        }
    }
}
