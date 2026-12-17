namespace Pe.Space.Routing;

public sealed partial class CorridorRouter {
    private RouteOption Verify(Vec3[] input, List<Obstacle> obstacles) {
        var path = Simplify(input);
        var length = 0d;
        for (var i = 1; i < path.Count; i++) length += (path[i] - path[i - 1]).Length;
        RouteOption Answer(string? reason, int? index = null, Obstacle? obstacle = null,
            RouteVerdict verdict = RouteVerdict.Unknown) =>
            new(path.Select(p => p.ToArray()).ToArray(), length, verdict, reason, index, obstacle?.Subject, obstacle?.KeepOut, obstacle?.Proposal);

        if (path.Count < 2 || path.Count > 256 || path[0] != this._from.Point || path[^1] != this._to.Point)
            return Answer("Path must connect both exact ports in at most 256 vertices.");
        var stop = 0;
        for (var i = 1; i < path.Count; i++) {
            var d = path[i] - path[i - 1];
            // A hand-dragged diagonal is a real draft, but no envelope here describes it.
            if (Axis(d) < 0 && d.Length > 1e-8)
                return Answer("Non-orthogonal run: only axis-aligned runs can be verified. Drag it square or re-solve.", i - 1);
            if (d.Length <= 1e-8 || (i > 1 && d.Dot(path[i - 1] - path[i - 2]) != 0))
                return Answer("Expected nonzero orthogonal runs without reversal.", i - 1);
            var first = i == 1;
            var last = i == path.Count - 1;
            if ((first && d.Dot(this._from.Direction) <= 0) || (last && d.Dot(this._to.Direction) >= 0)
                || d.Length < (first ? this._from.Lead : this.Setback) + (last ? this._to.Lead : this.Setback))
                return Answer("Insufficient straight lead, wrong port direction or overlapping bend setbacks.", i - 1);

            var span = Aabb.Empty.Include(path[i - 1]).Include(path[i]);
            var previous = 0d;
            while (stop < this._waypoints.Length && span.Contains(this._waypoints[stop])) {
                var along = (this._waypoints[stop] - path[i - 1]).Dot(d);
                if (along < previous) break;
                previous = along;
                stop++;
            }
        }
        if (stop != this._waypoints.Length) return Answer($"Missed ordered waypoint {stop}.");

        foreach (var port in new[] { this._from, this._to }) {
            if (port.Connection is { } subject && !obstacles.Any(o => o.Subject == subject && Contact(port, o.Box)))
                return Answer("Connection must name the exact placed subject at its outward face.");
            if (port.KeepOut is { } k && !obstacles.Any(o => o.KeepOut == k && Contact(port, o.Box)))
                return Answer("Connection must name the exact planned keep-out at its outward face.");
        }

        var bodies = this.Bodies(path, Axis(this._from.Direction));

        // These are continuous world-axis prisms, not samples. Reserve the full bend box,
        // including the outer quadrant missed by two straight sweeps meeting at the vertex.
        for (var i = 0; i < bodies.Count; i++) {
            var (body, start, end) = bodies[i];
            var bend = start == end;
            var part = bend ? "Bend" : "Segment";
            var reach = body.Expand(this._clearance + 1e-8);
            if (!this.Corridor.Contains(reach)) return Answer($"{part} clearance leaves the corridor.", start);
            for (var j = 0; j < i; j++) {
                var other = bodies[j];
                // Consecutive fittings share a straight run, adjacent runs share a fitting.
                if (other.End >= start || (bend && other.Start == other.End && other.End == start - 1)) continue;
                if (other.Box.Overlaps(reach))
                    return Answer($"{part} conflicts with the route itself.", start, verdict: RouteVerdict.Blocked);
            }
            foreach (var obstacle in obstacles) {
                if (!reach.Overlaps(obstacle.Box.Expand(obstacle.Error))) continue;
                // Contact is only at the named flush end plane. The direction test above
                // proves this entire straight run moves away from that plane. Even the same
                // subject is checked again on every bend and all other runs.
                if (!bend && ((start == 0 && this._from.Leaves(obstacle)) || (end == path.Count - 1 && this._to.Leaves(obstacle))))
                    continue;
                // The confirmed final approach onto the route's own terminal: the last straight run, which the port
                // test above proves runs against To's outward axis and ends exactly at To. Only the terminal behind
                // its connector face is exempt, even when To stops short of that face (near-connect). Any of it in
                // front of the face, every bend and every earlier run still block.
                if (!bend && end == path.Count - 1 && this._landing is { } landing && obstacle.Subject == landing.Subject) {
                    // Within coordinate precision of the connector face is flush: the connection itself.
                    if (this.Beyond(obstacle.Box, landing.Face + this._to.Direction * obstacle.Error) is null) continue;
                    // A real protrusion is judged like any body, but only its part in front of the face.
                    if (this.Beyond(obstacle.Box.Expand(obstacle.Error), landing.Face) is not { } possible
                        || !reach.Overlaps(possible)) continue;
                    if (this.Beyond(obstacle.Box.Expand(-obstacle.Error), landing.Face) is not { } sure
                        || !body.Expand(this._clearance).Overlaps(sure))
                        return Answer($"{part} separation from its terminal in front of the connector face is within coordinate precision.",
                            start, obstacle);
                    return Answer($"{part} or its clearance meets its terminal in front of the connector face.", start,
                        obstacle, RouteVerdict.Blocked);
                }
                var reason = obstacle.KeepOut is null ? "model envelope" : "keep-out";
                if (!body.Expand(this._clearance).Overlaps(obstacle.Box.Expand(-obstacle.Error)))
                    return Answer($"{part} separation from a {reason} is within coordinate precision.", start, obstacle);
                return Answer($"{part} or its clearance intersects a {reason}.", start, obstacle, RouteVerdict.Blocked);
            }
        }
        return Answer(null, verdict: RouteVerdict.Clear);
    }

    // The part of box b on the outward side (To's direction) of the plane through face, or null when it lies wholly
    // behind that plane.
    private Aabb? Beyond(Aabb b, Vec3 face) {
        var d = this._to.Direction;
        var front = d.X > 0 ? b with { MinX = Math.Max(b.MinX, face.X) } : d.X < 0 ? b with { MaxX = Math.Min(b.MaxX, face.X) }
            : d.Y > 0 ? b with { MinY = Math.Max(b.MinY, face.Y) } : d.Y < 0 ? b with { MaxY = Math.Min(b.MaxY, face.Y) }
            : d.Z > 0 ? b with { MinZ = Math.Max(b.MinZ, face.Z) } : b with { MaxZ = Math.Min(b.MaxZ, face.Z) };
        return front.MinX < front.MaxX && front.MinY < front.MaxY && front.MinZ < front.MaxZ ? front : null;
    }

    /// <summary>The reserved bodies <see cref="Solve" /> verifies for this polyline: straight runs, then a bend
    /// box at every vertex reserving the full elbow. A placed fitting outside them was never checked.</summary>
    public IReadOnlyList<(double[] Box, bool Bend)> Envelope(double[][] polyline) {
        var path = Simplify(polyline.Select(Vec3.Of));
        if (path.Count < 2 || Enumerable.Range(1, path.Count - 1).Any(i => Axis(path[i] - path[i - 1]) < 0))
            throw new ArgumentException("An envelope needs nonzero orthogonal runs.");
        return this.Bodies(path, Axis(path[1] - path[0]))
            .Select(b => (new[] { b.Box.MinX, b.Box.MinY, b.Box.MinZ, b.Box.MaxX, b.Box.MaxY, b.Box.MaxZ }, b.Start == b.End))
            .ToArray();
    }

    private List<(Aabb Box, int Start, int End)> Bodies(List<Vec3> path, int runAxis) {
        var bodies = new List<(Aabb Box, int Start, int End)>();
        var widthAxis = runAxis == 2 ? -1 : 1 - runAxis;
        for (var i = 0; i + 1 < path.Count; i++) {
            // A quarter turn exchanges the two axes in its plane. The normal stays fixed.
            // A vertical start has no known roll, so carry a square through every turn.
            var next = Axis(path[i + 1] - path[i]);
            if (widthAxis == next) widthAxis = runAxis;
            runAxis = next;
            double Half(int axis) => axis == runAxis ? 0 :
                (widthAxis < 0 ? this.Size : axis == widthAxis ? this._width : this._height) / 2;
            var half = new Vec3(Half(0), Half(1), Half(2));
            var a = path[i];
            var b = path[i + 1];
            var box = Aabb.Empty.Include(a - half).Include(a + half).Include(b - half).Include(b + half);
            bodies.Add((box, i, i + 1));
            if (i > 0) bodies.Add((Aabb.Empty.Include(path[i]).Expand(this.Elbow), i, i));
        }
        return bodies;
    }

    private static bool Contact(Port port, Aabb b) {
        var p = port.Point;
        var n = port.Direction;
        if (!b.Contains(p)) return false;
        return n.X != 0 ? p.X == (n.X > 0 ? b.MaxX : b.MinX)
            : n.Y != 0 ? p.Y == (n.Y > 0 ? b.MaxY : b.MinY)
            : p.Z == (n.Z > 0 ? b.MaxZ : b.MinZ);
    }

    private static List<Vec3> Simplify(IEnumerable<Vec3> points) {
        var result = new List<Vec3>();
        foreach (var p in points) {
            if (result.Count >= 2) {
                var before = result[^1] - result[^2];
                var after = p - result[^1];
                if (Axis(before) >= 0 && Axis(before) == Axis(after) && before.Dot(after) > 0)
                    result.RemoveAt(result.Count - 1);
            }
            result.Add(p);
        }
        return result;
    }
}
