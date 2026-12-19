using System.Diagnostics;

namespace Pe.Space.Routing;

/// <summary>One placement's unfiltered native rows and contiguous, host-frame triangle runs.
/// The caller owns these immutable inputs for the duration of Solve.</summary>
public sealed record RouteSource<T>(int Index, SourceKind Kind, Placement Placement, string DocumentKey,
    PrimRow[] Rows, T[] Triangles) where T : struct, ITriangle;

/// <summary>In-process only: the body a route lands on at <c>To</c> (a branch's own air terminal) and its actual
/// connector origin. A near-connect leg ends up to a setback short of the connector, so the duct end and the
/// connector face are two planes; only the terminal behind the connector face is exempt.</summary>
internal readonly record struct TerminalApproach(SubjectExclusion Subject, double[] ConnectorOrigin);

/// <summary>One bounded question, in host internal feet. Both search and manual edits terminate
/// in the same continuous check. Results describe only this read, never authority for a write.</summary>
public sealed partial class CorridorRouter {
    private readonly record struct Port(Vec3 Point, Vec3 Direction, double Lead, SubjectExclusion? Connection, int? KeepOut) {
        public Vec3 Exit(double setback) => this.Point + this.Direction * (this.Lead + setback);
        // Contact itself is proven once in Verify; this names which body the first or last run may leave.
        public bool Leaves(Obstacle o) => o.Subject is { } id ? id == this.Connection : o.KeepOut == this.KeepOut && this.KeepOut != null;
    }

    private readonly Port _from, _to;
    private readonly Vec3[] _waypoints;
    private readonly Vec3[]? _edited;
    private readonly Aabb[] _keepOuts;
    private readonly HashSet<SubjectExclusion> _self;
    // The landing terminal and the point on its exempt face plane: the connector face, never past To.
    private readonly (SubjectExclusion Subject, Vec3 Face)? _landing;
    private readonly int _limit;
    private readonly double _width, _height, _clearance, _cell;
    private double Size => Math.Max(this._width, this._height);
    // Reserve a 1.5D centreline radius plus half of the larger outside dimension at every turn.
    private double Setback => 1.5 * this.Size;
    private double Elbow => 2 * this.Size;
    public Aabb Corridor { get; }

    public CorridorRouter(RouteRequest request) : this(request, null) { }

    /// <summary>In-process only (Placement's own Commit): <paramref name="selfMembers" /> are the route's own placed
    /// members (its draft or converted ducts and fittings). They are acquired and verified like every other element,
    /// then left out as obstacles; they never narrow the acquisition. No wire request can carry them, so a caller of
    /// a public route op can never clear a path by naming a real obstacle as self.
    /// <paramref name="toTerminal" /> is the body the route lands on at <c>To</c> and its connector origin. It is
    /// never self: it stays an obstacle for every run and bend, exempt on the confirmed final approach only behind
    /// its connector face (Verify). <c>To</c> stays the live duct end the run is swept to.</summary>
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
            // Placement's live end may sit a hair behind the connector (Clearance.MeetsTerminal's tolerance). Clamp
            // the face to To so the exemption never reaches past the end the run is swept to.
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

    /// <summary>The corridor one placement operation shares, as [minX,minY,minZ,maxX,maxY,maxZ] around every
    /// <paramref name="points" /> for runs up to <paramref name="sizeFt" />. Its height lets a run hop over or under a
    /// body up to twice its size tall at a point's elevation: the hop's plane sits one bend reach (elbow plus clearance)
    /// past the body, snapped out by up to a cell, and its bend box needs one more reach inside the corridor.</summary>
    public static double[] Around(IReadOnlyCollection<double[]> points, double sizeFt, double clearanceFt, double cellFt) {
        var reach = 2 * sizeFt + clearanceFt;
        double xy = 10 + 2 * sizeFt, z = sizeFt + 2 * reach + cellFt;
        return [points.Min(p => p[0]) - xy, points.Min(p => p[1]) - xy, points.Min(p => p[2]) - z,
            points.Max(p => p[0]) + xy, points.Max(p => p[1]) + xy, points.Max(p => p[2]) + z];
    }

    /// <summary>A placed body's real bounds (a converted fitting's, say) as one straight check run: along its longer
    /// plan axis, its other plan extent as the width and its Z extent as the height. Both leads together just fit its
    /// length, so the run is one straight body and <see cref="Envelope" /> of <c>[From.Point, To.Point]</c> reserves
    /// exactly <paramref name="min" />..<paramref name="max" />. Check it with that two-point CheckPolyline.</summary>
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

    /// <summary>Read the source identities again on the same turn, after the last check.
    /// A changed placement, missing observation or changed revision withdraws every CLEAR.</summary>
    public RouteAnswer Solve<T>(SpatialEvidence evidence, IReadOnlyList<RouteSource<T>> sources,
        Func<IReadOnlyList<SourceObservation>> observeNow, CancellationToken cancellation = default)
        where T : struct, ITriangle {
        var clock = Stopwatch.StartNew();
        var obstacles = this._keepOuts.Select((b, i) => new Obstacle(b, null, i, 0)).ToList();
        var uncertainty = this.ReadObstacles(evidence, sources, obstacles, cancellation);
        if (uncertainty is null && !SceneCompleteness.HasCompleteNativeProvenance(evidence))
            uncertainty = "Direct IFC geometry is not native-verified; native Revit check is required before certifying CLEAR.";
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
        // Rank the final verdicts before limiting options so blocked paths cannot displace uncertain detours.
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
