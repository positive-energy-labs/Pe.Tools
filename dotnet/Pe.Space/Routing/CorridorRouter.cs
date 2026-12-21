using System.Diagnostics;

namespace Pe.Space.Routing;

public sealed record RouteSource<T>(int Index, SourceKind Kind, Placement Placement, string DocumentKey,
    PrimRow[] Rows, T[] Triangles) where T : struct, ITriangle;

internal readonly record struct TerminalApproach(SubjectExclusion Subject, double[] ConnectorOrigin);

public sealed partial class CorridorRouter {
    private readonly record struct Port(Vec3 Point, Vec3 Direction, double Lead, SubjectExclusion? Connection, int? KeepOut) {
        public Vec3 Exit(double setback) => this.Point + this.Direction * (this.Lead + setback);
        public bool Leaves(Obstacle o) => o.Subject is { } id ? id == this.Connection : o.KeepOut == this.KeepOut && this.KeepOut != null;
    }

    private readonly Port _from, _to;
    private readonly Vec3[] _waypoints;
    private readonly Vec3[]? _edited;
    private readonly Aabb[] _keepOuts;
    private readonly HashSet<SubjectExclusion> _self;
    private readonly (SubjectExclusion Subject, Vec3 Face)? _landing;
    private readonly int _limit;
    private readonly double _width, _height, _clearance, _cell;
    private double Size => Math.Max(this._width, this._height);
    private double Setback => 1.5 * this.Size;
    private double Elbow => 2 * this.Size;
    public Aabb Corridor { get; }

    public CorridorRouter(RouteRequest request) : this(request, null) { }

    internal CorridorRouter(RouteRequest request, IReadOnlyList<SubjectExclusion>? selfMembers,
        TerminalApproach? toTerminal = null) {
        this.Corridor = Box(request.Corridor);
        this._width = request.WidthFt;
        this._height = request.HeightFt;
        this._clearance = request.ClearanceFt;
        this._cell = request.CellFt;
        this._limit = request.MaxOptions;
        if (!Positive(this._width) || !Positive(this._height) || !Positive(this._cell)
            || !Valid(this._clearance) || this._clearance < 0 || this._limit is < 1 or > 5)
            throw new ArgumentException("Provide positive outside dimensions and cell size, nonnegative clearance and 1–5 options.");
        if (request.Waypoints is { Length: > 16 } || request.KeepOuts is { Length: > 512 }
            || request.CheckPolyline is { Length: < 2 or > 256 })
            throw new ArgumentException("Use at most 16 waypoints, 512 keep-outs and 2–256 edited vertices.");
        this._from = Read(request.From);
        this._to = Read(request.To);
        if (this._from.Point == this._to.Point) throw new ArgumentException("Ports must be distinct.");
        this._keepOuts = (request.KeepOuts ?? []).Select(Box).ToArray();
        this._waypoints = (request.Waypoints ?? []).Select(Point).ToArray();
        this._edited = request.CheckPolyline?.Select(Point).ToArray();
        this._self = new(selfMembers ?? []);
        if (toTerminal is { } landing) {
            if (this._self.Contains(landing.Subject))
                throw new ArgumentException("The terminal a route lands on is never one of its own members.");
            var connector = Point(landing.ConnectorOrigin);
            var past = (connector - this._to.Point).Dot(this._to.Direction) > 0;
            this._landing = (landing.Subject, past ? this._to.Point : connector);
        }

        static Port Read(RoutePort port) {
            if (port is null || !Positive(port.LeadFt)) throw new ArgumentException("Each port needs a positive lead.");
            var direction = Point(port.Direction);
            if (Axis(direction) < 0 || direction.Length != 1)
                throw new ArgumentException("Direction must be a signed unit X, Y or Z axis.");
            if (port.Connection != null && port.ConnectionKeepOut != null)
                throw new ArgumentException("A port leaves either a placed subject or a planned keep-out, not both.");
            return new(Point(port.Point), direction, port.LeadFt, port.Connection, port.ConnectionKeepOut);
        }
        static Vec3 Point(double[] p) => p is { Length: 3 } && p.All(Valid) ? Vec3.Of(p)
            : throw new ArgumentException("Expected a finite point in host internal feet.");
        static Aabb Box(double[] p) => p is { Length: 6 } && p.All(Valid) && p[0] < p[3] && p[1] < p[4] && p[2] < p[5]
            ? new(p[0], p[1], p[2], p[3], p[4], p[5])
            : throw new ArgumentException("Bounds need ordered [minX,minY,minZ,maxX,maxY,maxZ] with positive volume.");
        static bool Positive(double x) => Valid(x) && x > 1e-8;
    }

    public static double[] Around(IReadOnlyCollection<double[]> points, double sizeFt, double clearanceFt, double cellFt) {
        var reach = 2 * sizeFt + clearanceFt;
        double xy = 10 + 2 * sizeFt, z = sizeFt + 2 * reach + cellFt;
        return [points.Min(p => p[0]) - xy, points.Min(p => p[1]) - xy, points.Min(p => p[2]) - z,
            points.Max(p => p[0]) + xy, points.Max(p => p[1]) + xy, points.Max(p => p[2]) + z];
    }

    public static (RoutePort From, RoutePort To, double WidthFt, double HeightFt) BodyRun(double[] min, double[] max) {
        var run = max[0] - min[0] >= max[1] - min[1] ? 0 : 1;
        var across = 1 - run;
        double[] centre = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
        double[] a = centre.ToArray(), b = centre.ToArray(), along = new double[3], back = new double[3];
        a[run] = min[run];
        b[run] = max[run];
        along[run] = 1;
        back[run] = -1;
        var lead = (max[run] - min[run]) / 2 * (1 - 1e-9);
        return (new(a, along, lead), new(b, back, lead), max[across] - min[across], max[2] - min[2]);
    }

    private static bool Valid(double x) => Math.Abs(x) <= 1e7;
    private static int Axis(Vec3 d) =>
        d.X != 0 && d.Y == 0 && d.Z == 0 ? 0 : d.Y != 0 && d.X == 0 && d.Z == 0 ? 1 :
        d.Z != 0 && d.X == 0 && d.Y == 0 ? 2 : -1;

    public RouteAnswer Solve<T>(SpatialEvidence evidence, IReadOnlyList<RouteSource<T>> sources,
        Func<IReadOnlyList<SourceObservation>> observeNow, CancellationToken cancellation = default)
        where T : struct, ITriangle {
        var clock = Stopwatch.StartNew();
        var obstacles = this._keepOuts.Select((b, i) => new Obstacle(b, null, i, 0)).ToList();
        var uncertainty = this.ReadObstacles(evidence, sources, obstacles, cancellation);
        var options = new List<RouteOption>();
        var verificationMs = clock.Elapsed.TotalMilliseconds;
        string? refusal = null;
        if (this._edited is { } edit) Inspect(edit);
        else {
            var search = new Search(this, obstacles, cancellation);
            foreach (var candidate in search.Candidates()) {
                Inspect(candidate);
                if (options.Count(o => o.Verdict == RouteVerdict.Clear) >= this._limit) break;
            }
            if (options.Count == 0) refusal = search.Refusal;
        }

        var searchMs = this._edited == null ? clock.Elapsed.TotalMilliseconds - verificationMs : 0;
        var before = clock.Elapsed.TotalMilliseconds;
        cancellation.ThrowIfCancellationRequested();
        var current = observeNow();
        if (current is null || !SourceObservations.SameSources(evidence.Sources, current))
            uncertainty = "Source placement or revision changed during routing. Reacquire the corridor.";
        verificationMs += clock.Elapsed.TotalMilliseconds - before;
        var ordered = options.Select(o => uncertainty != null && (o.Verdict == RouteVerdict.Clear || o.Obstacle != null)
                ? o with { Verdict = RouteVerdict.Unknown, Reason = uncertainty } : o)
            .OrderBy(o => o.Verdict != RouteVerdict.Clear).ThenBy(o => o.Verdict == RouteVerdict.Blocked)
            .ThenBy(o => o.LengthFt).ThenBy(o => o.Polyline.Length).Take(this._limit).ToList();
        var certified = ordered.Where(o => o.Verdict == RouteVerdict.Clear).ToList();
        var advisory = ordered.Where(o => o.Verdict != RouteVerdict.Clear).ToList();
        return new(evidence, certified, advisory, options.Count == 0 ? uncertainty ?? refusal : null,
            0, searchMs, verificationMs, clock.Elapsed.TotalMilliseconds);

        void Inspect(Vec3[] path) {
            cancellation.ThrowIfCancellationRequested();
            var start = clock.Elapsed.TotalMilliseconds;
            var option = this.Verify(path, obstacles);
            verificationMs += clock.Elapsed.TotalMilliseconds - start;
            options.Add(option);
        }
    }
}
