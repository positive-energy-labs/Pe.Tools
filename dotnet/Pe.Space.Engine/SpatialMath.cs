using System.Numerics;

namespace Pe.Space.Engine;

// The numeric kernels below are the managed portions of Pe.Revit.Space's Core/GeometryMath.cs,
// Core/Bvh.cs and Verbs/MeshContainment.cs. Keep their precision, traversal and tolerances aligned.
internal readonly record struct Tri(Vector3 A, Vector3 B, Vector3 C) {
    internal Aabb Bounds => Aabb.Empty.Include(this.A).Include(this.B).Include(this.C);
}

internal readonly record struct Aabb(double MinX, double MinY, double MinZ, double MaxX, double MaxY, double MaxZ) {
    internal static readonly Aabb Empty = new(double.PositiveInfinity, double.PositiveInfinity, double.PositiveInfinity,
        double.NegativeInfinity, double.NegativeInfinity, double.NegativeInfinity);

    internal bool IsValid => double.IsFinite(this.MinX) && double.IsFinite(this.MaxX) && this.MinX <= this.MaxX
        && double.IsFinite(this.MinY) && double.IsFinite(this.MaxY) && this.MinY <= this.MaxY
        && double.IsFinite(this.MinZ) && double.IsFinite(this.MaxZ) && this.MinZ <= this.MaxZ;

    internal Aabb Include(Vector3 p) => new(
        Math.Min(this.MinX, p.X), Math.Min(this.MinY, p.Y), Math.Min(this.MinZ, p.Z),
        Math.Max(this.MaxX, p.X), Math.Max(this.MaxY, p.Y), Math.Max(this.MaxZ, p.Z));

    internal Aabb Union(Aabb b) => new(
        Math.Min(this.MinX, b.MinX), Math.Min(this.MinY, b.MinY), Math.Min(this.MinZ, b.MinZ),
        Math.Max(this.MaxX, b.MaxX), Math.Max(this.MaxY, b.MaxY), Math.Max(this.MaxZ, b.MaxZ));

    internal Aabb Expand(double d) => new(this.MinX - d, this.MinY - d, this.MinZ - d,
        this.MaxX + d, this.MaxY + d, this.MaxZ + d);

    internal bool Overlaps(Aabb b) => this.MinX <= b.MaxX && this.MaxX >= b.MinX
        && this.MinY <= b.MaxY && this.MaxY >= b.MinY && this.MinZ <= b.MaxZ && this.MaxZ >= b.MinZ;

    internal bool Contains(Aabb b) => this.Contains(b.MinX, b.MinY, b.MinZ) && this.Contains(b.MaxX, b.MaxY, b.MaxZ);

    internal bool Contains(double x, double y, double z) => x >= this.MinX && x <= this.MaxX
        && y >= this.MinY && y <= this.MaxY && z >= this.MinZ && z <= this.MaxZ;
}

internal readonly record struct Point(double X, double Y, double Z) {
    internal double[] ToArray() => [this.X, this.Y, this.Z];
    internal Vector3 ToVertex() => new((float)this.X, (float)this.Y, (float)this.Z);
    internal double Distance(Point p) {
        var (x, y, z) = (this.X - p.X, this.Y - p.Y, this.Z - p.Z);
        return Math.Sqrt(x * x + y * y + z * z);
    }

    internal bool IsIn(Aabb bounds) => bounds.Contains(this.X, this.Y, this.Z);
}

/// <summary>Pure-numeric oriented box frame (host feet, zero Revit native handles).</summary>
internal readonly struct BoxFrame(
    double cx, double cy, double cz,
    double ax, double ay, double az,
    double bx, double by, double bz,
    double ux, double uy, double uz,
    double halfLength, double halfWidth, double halfHeight
) {
    public readonly double Cx = cx, Cy = cy, Cz = cz;
    public readonly double Ax = ax, Ay = ay, Az = az;
    public readonly double Bx = bx, By = by, Bz = bz;
    public readonly double Ux = ux, Uy = uy, Uz = uz;
    public readonly double HalfLength = halfLength, HalfWidth = halfWidth, HalfHeight = halfHeight;

    public static BoxFrame FromSegment(
        double p0x, double p0y, double p0z,
        double p1x, double p1y, double p1z,
        double widthFt, double heightFt
    ) {
        double dx = p1x - p0x, dy = p1y - p0y, dz = p1z - p0z;
        var len = Math.Sqrt((dx * dx) + (dy * dy) + (dz * dz));
        double ax = 1, ay = 0, az = 0;
        if (len > 1e-9) { var inv = 1.0 / len; ax = dx * inv; ay = dy * inv; az = dz * inv; }
        // along x BasisZ = (ay, -ax, 0)
        double bx = ay, by = -ax, bz = 0;
        var blen = Math.Sqrt((bx * bx) + (by * by));
        if (blen > 1e-9) { var inv = 1.0 / blen; bx *= inv; by *= inv; }
        else {
            // BasisX x along = (0, -az, ay)
            bx = 0; by = -az; bz = ay;
            var vlen = Math.Sqrt((by * by) + (bz * bz));
            if (vlen > 1e-9) { var inv = 1.0 / vlen; by *= inv; bz *= inv; }
        }
        // across x along
        double ux = (by * az) - (bz * ay), uy = (bz * ax) - (bx * az), uz = (bx * ay) - (by * ax);
        var ulen = Math.Sqrt((ux * ux) + (uy * uy) + (uz * uz));
        if (ulen > 1e-9) { var inv = 1.0 / ulen; ux *= inv; uy *= inv; uz *= inv; }
        return new BoxFrame(
            (p0x + p1x) * 0.5, (p0y + p1y) * 0.5, (p0z + p1z) * 0.5,
            ax, ay, az, bx, by, bz, ux, uy, uz,
            len * 0.5, widthFt * 0.5, heightFt * 0.5);
    }

    public void ToLocal(Vector3 p, out double x, out double y, out double z) {
        double dx = p.X - this.Cx, dy = p.Y - this.Cy, dz = p.Z - this.Cz;
        x = (dx * this.Ax) + (dy * this.Ay) + (dz * this.Az);
        y = (dx * this.Bx) + (dy * this.By) + (dz * this.Bz);
        z = (dx * this.Ux) + (dy * this.Uy) + (dz * this.Uz);
    }

    public (double X, double Y, double Z) ToWorld(double x, double y, double z) => (
        this.Cx + (x * this.Ax) + (y * this.Bx) + (z * this.Ux),
        this.Cy + (x * this.Ay) + (y * this.By) + (z * this.Uy),
        this.Cz + (x * this.Az) + (y * this.Bz) + (z * this.Uz));

    public Aabb WorldBounds() {
        var ex = (this.HalfLength * Math.Abs(this.Ax)) + (this.HalfWidth * Math.Abs(this.Bx)) + (this.HalfHeight * Math.Abs(this.Ux));
        var ey = (this.HalfLength * Math.Abs(this.Ay)) + (this.HalfWidth * Math.Abs(this.By)) + (this.HalfHeight * Math.Abs(this.Uy));
        var ez = (this.HalfLength * Math.Abs(this.Az)) + (this.HalfWidth * Math.Abs(this.Bz)) + (this.HalfHeight * Math.Abs(this.Uz));
        return new Aabb(this.Cx - ex, this.Cy - ey, this.Cz - ez, this.Cx + ex, this.Cy + ey, this.Cz + ez);
    }
}

internal static class Geom {
    private static double PointTriangleCoordinates(
        double px, double py, double pz,
        double ax, double ay, double az,
        double bx, double by, double bz,
        double cx, double cy, double cz,
        out (double X, double Y, double Z) closest
    ) {
        double abx = bx - ax, aby = by - ay, abz = bz - az;
        double acx = cx - ax, acy = cy - ay, acz = cz - az;
        double apx = px - ax, apy = py - ay, apz = pz - az;
        var d1 = (abx * apx) + (aby * apy) + (abz * apz);
        var d2 = (acx * apx) + (acy * apy) + (acz * apz);
        if (d1 <= 0 && d2 <= 0) return Done(px, py, pz, ax, ay, az, out closest);

        double bpx = px - bx, bpy = py - by, bpz = pz - bz;
        var d3 = (abx * bpx) + (aby * bpy) + (abz * bpz);
        var d4 = (acx * bpx) + (acy * bpy) + (acz * bpz);
        if (d3 >= 0 && d4 <= d3) return Done(px, py, pz, bx, by, bz, out closest);

        var vc = (d1 * d4) - (d3 * d2);
        if (vc <= 0 && d1 >= 0 && d3 <= 0) {
            var w = d1 / (d1 - d3);
            return Done(px, py, pz, ax + (w * abx), ay + (w * aby), az + (w * abz), out closest);
        }

        double cpx = px - cx, cpy = py - cy, cpz = pz - cz;
        var d5 = (abx * cpx) + (aby * cpy) + (abz * cpz);
        var d6 = (acx * cpx) + (acy * cpy) + (acz * cpz);
        if (d6 >= 0 && d5 <= d6) return Done(px, py, pz, cx, cy, cz, out closest);

        var vb = (d5 * d2) - (d1 * d6);
        if (vb <= 0 && d2 >= 0 && d6 <= 0) {
            var w = d2 / (d2 - d6);
            return Done(px, py, pz, ax + (w * acx), ay + (w * acy), az + (w * acz), out closest);
        }

        var va = (d3 * d6) - (d5 * d4);
        if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
            var w = (d4 - d3) / (d4 - d3 + (d5 - d6));
            return Done(px, py, pz, bx + (w * (cx - bx)), by + (w * (cy - by)), bz + (w * (cz - bz)), out closest);
        }

        var denom = 1.0 / (va + vb + vc);
        var s = vb * denom;
        var tt = vc * denom;
        return Done(px, py, pz,
            ax + (abx * s) + (acx * tt), ay + (aby * s) + (acy * tt), az + (abz * s) + (acz * tt),
            out closest);
    }

    private static double Done(double px, double py, double pz, double qx, double qy, double qz, out (double X, double Y, double Z) closest) {
        closest = (qx, qy, qz);
        double dx = px - qx, dy = py - qy, dz = pz - qz;
        return Math.Sqrt((dx * dx) + (dy * dy) + (dz * dz));
    }

    // Ericson, closest points of two segments. Returns the distance and the point on the second.
    private static double SegmentSegmentCoordinates(
        double p1x, double p1y, double p1z, double q1x, double q1y, double q1z,
        double p2x, double p2y, double p2z, double q2x, double q2y, double q2z,
        out (double X, double Y, double Z) onSecond
    ) {
        double dx1 = q1x - p1x, dy1 = q1y - p1y, dz1 = q1z - p1z;
        double dx2 = q2x - p2x, dy2 = q2y - p2y, dz2 = q2z - p2z;
        double rx = p1x - p2x, ry = p1y - p2y, rz = p1z - p2z;
        var a = (dx1 * dx1) + (dy1 * dy1) + (dz1 * dz1);
        var e = (dx2 * dx2) + (dy2 * dy2) + (dz2 * dz2);
        var f = (dx2 * rx) + (dy2 * ry) + (dz2 * rz);
        double s, t;
        if (a <= 1e-18 && e <= 1e-18) { s = 0; t = 0; }
        else if (a <= 1e-18) { s = 0; t = Clamp(f / e); }
        else {
            var c = (dx1 * rx) + (dy1 * ry) + (dz1 * rz);
            if (e <= 1e-18) { t = 0; s = Clamp(-c / a); }
            else {
                var b = (dx1 * dx2) + (dy1 * dy2) + (dz1 * dz2);
                var denom = (a * e) - (b * b);
                s = denom > 1e-18 ? Clamp(((b * f) - (c * e)) / denom) : 0.0;
                t = ((b * s) + f) / e;
                if (t < 0) { t = 0; s = Clamp(-c / a); }
                else if (t > 1) { t = 1; s = Clamp((b - c) / a); }
            }
        }

        var c1x = p1x + (dx1 * s); var c1y = p1y + (dy1 * s); var c1z = p1z + (dz1 * s);
        var c2x = p2x + (dx2 * t); var c2y = p2y + (dy2 * t); var c2z = p2z + (dz2 * t);
        onSecond = (c2x, c2y, c2z);
        double ddx = c1x - c2x, ddy = c1y - c2y, ddz = c1z - c2z;
        return Math.Sqrt((ddx * ddx) + (ddy * ddy) + (ddz * ddz));
    }

    private static double Clamp(double v) => v < 0 ? 0 : v > 1 ? 1 : v;

    /// <summary>
    ///     Signed distance from a triangle to an oriented box, worked in the box's own frame where
    ///     the box is the axis-aligned [-h, h]. Negative means the triangle enters the box; positive
    ///     is the exact distance between two disjoint convex sets. Zero native XYZ allocations.
    /// </summary>
    internal static double BoxTriangle(in BoxFrame box, in Tri t, double cap, out (double X, double Y, double Z) closest) {
        closest = (box.Cx, box.Cy, box.Cz);
        box.ToLocal(t.A, out var ax, out var ay, out var az);
        box.ToLocal(t.B, out var bx, out var by, out var bz);
        box.ToLocal(t.C, out var cx, out var cy, out var cz);
        double hx = box.HalfLength, hy = box.HalfWidth, hz = box.HalfHeight;

        // Both shapes are axis aligned in this frame, so their gap is a free and valid lower bound.
        // Almost every candidate that reaches a leaf dies on this line.
        var gx = Math.Max(0.0, Math.Max(Math.Min(ax, Math.Min(bx, cx)) - hx, -hx - Math.Max(ax, Math.Max(bx, cx))));
        var gy = Math.Max(0.0, Math.Max(Math.Min(ay, Math.Min(by, cy)) - hy, -hy - Math.Max(ay, Math.Max(by, cy))));
        var gz = Math.Max(0.0, Math.Max(Math.Min(az, Math.Min(bz, cz)) - hz, -hz - Math.Max(az, Math.Max(bz, cz))));
        var lower = Math.Sqrt((gx * gx) + (gy * gy) + (gz * gz));
        // A strictly positive bound cannot beat a negative cap, but a zero one can: once any
        // triangle overlaps, cap is negative, and returning early on lower == 0 would let the first
        // overlap found stand as the answer instead of the deepest.
        if (lower > 0.0 && lower >= cap) return lower;

        if (lower <= 0.0) {
            var overlap = SatOverlap(ax, ay, az, bx, by, bz, cx, cy, cz, hx, hy, hz);
            if (overlap > 0.0) {
                var wa = Math.Max(Math.Abs(ax) - hx, Math.Max(Math.Abs(ay) - hy, Math.Abs(az) - hz));
                var wb = Math.Max(Math.Abs(bx) - hx, Math.Max(Math.Abs(by) - hy, Math.Abs(bz) - hz));
                var wc = Math.Max(Math.Abs(cx) - hx, Math.Max(Math.Abs(cy) - hy, Math.Abs(cz) - hz));
                closest = wa <= wb && wa <= wc ? box.ToWorld(ax, ay, az)
                    : wb <= wc ? box.ToWorld(bx, by, bz)
                    : box.ToWorld(cx, cy, cz);
                return -overlap;
            }
        }

        var best = cap;
        double lx = 0, ly = 0, lz = 0;
        var found = false;

        void Take(double d, double x, double y, double z) {
            if (d >= best) return;
            best = d;
            lx = x;
            ly = y;
            lz = z;
            found = true;
        }

        void TakeEdge(
            double q0x, double q0y, double q0z, double q1x, double q1y, double q1z,
            double r0x, double r0y, double r0z, double r1x, double r1y, double r1z
        ) {
            var d = SegmentSegmentCoordinates(q0x, q0y, q0z, q1x, q1y, q1z, r0x, r0y, r0z, r1x, r1y, r1z, out var q);
            Take(d, q.X, q.Y, q.Z);
        }

        // (a) a triangle vertex against a box face.
        Take(PointAabb(ax, ay, az, hx, hy, hz), ax, ay, az);
        Take(PointAabb(bx, by, bz, hx, hy, hz), bx, by, bz);
        Take(PointAabb(cx, cy, cz, hx, hy, hz), cx, cy, cz);

        // (b) each of the eight box corners against the triangle.
        for (var s = 0; s < 8; s++) {
            var px = (s & 1) == 0 ? -hx : hx;
            var py = (s & 2) == 0 ? -hy : hy;
            var pz = (s & 4) == 0 ? -hz : hz;
            var d = PointTriangleCoordinates(px, py, pz, ax, ay, az, bx, by, bz, cx, cy, cz, out var q);
            Take(d, q.X, q.Y, q.Z);
        }

        // (c) each of the twelve box edges against each of the three triangle edges.
        for (var axis = 0; axis < 3; axis++) {
            for (var s = 0; s < 4; s++) {
                var u = (s & 1) == 0 ? -1.0 : 1.0;
                var v = (s & 2) == 0 ? -1.0 : 1.0;
                double e0x, e0y, e0z, e1x, e1y, e1z;
                if (axis == 0) {
                    e0x = -hx; e1x = hx;
                    e0y = e1y = u * hy;
                    e0z = e1z = v * hz;
                } else if (axis == 1) {
                    e0y = -hy; e1y = hy;
                    e0x = e1x = u * hx;
                    e0z = e1z = v * hz;
                } else {
                    e0z = -hz; e1z = hz;
                    e0x = e1x = u * hx;
                    e0y = e1y = v * hy;
                }

                TakeEdge(e0x, e0y, e0z, e1x, e1y, e1z, ax, ay, az, bx, by, bz);
                TakeEdge(e0x, e0y, e0z, e1x, e1y, e1z, bx, by, bz, cx, cy, cz);
                TakeEdge(e0x, e0y, e0z, e1x, e1y, e1z, cx, cy, cz, ax, ay, az);
            }
        }

        if (found) closest = box.ToWorld(lx, ly, lz);
        return best;
    }

    /// <summary>Exact distance from a point to the axis-aligned box [-h, h]. Zero inside.</summary>
    private static double PointAabb(double px, double py, double pz, double hx, double hy, double hz) {
        var dx = Math.Max(Math.Abs(px) - hx, 0.0);
        var dy = Math.Max(Math.Abs(py) - hy, 0.0);
        var dz = Math.Max(Math.Abs(pz) - hz, 0.0);
        return Math.Sqrt((dx * dx) + (dy * dy) + (dz * dz));
    }

    /// <summary>
    ///     Akenine-Moller's triangle against axis-aligned box test over its thirteen axes, keeping
    ///     the smallest overlap instead of discarding it so the sweep has a magnitude to report.
    ///     Returns zero the moment any axis separates the two.
    /// </summary>
    private static double SatOverlap(
        double ax, double ay, double az,
        double bx, double by, double bz,
        double cx, double cy, double cz,
        double hx, double hy, double hz
    ) {
        var best = double.MaxValue;

        bool Axis(double nx, double ny, double nz) {
            var len = Math.Sqrt((nx * nx) + (ny * ny) + (nz * nz));
            if (len < 1e-12) return true; // a degenerate axis separates nothing
            var p0 = (nx * ax) + (ny * ay) + (nz * az);
            var p1 = (nx * bx) + (ny * by) + (nz * bz);
            var p2 = (nx * cx) + (ny * cy) + (nz * cz);
            var r = (hx * Math.Abs(nx)) + (hy * Math.Abs(ny)) + (hz * Math.Abs(nz));
            var lo = Math.Min(p0, Math.Min(p1, p2));
            var hi = Math.Max(p0, Math.Max(p1, p2));
            // Translation depth, not interval intersection length. A triangle is flat, so on an axis
            // it faces edge-on its interval is a single point and an intersection length is always
            // zero â€” which would read as separated for every triangle lying in a box face's plane.
            var overlap = Math.Min(hi + r, r - lo) / len;
            if (overlap <= 0.0) return false;
            if (overlap < best) best = overlap;
            return true;
        }

        double f0x = bx - ax, f0y = by - ay, f0z = bz - az;
        double f1x = cx - bx, f1y = cy - by, f1z = cz - bz;
        double f2x = ax - cx, f2y = ay - cy, f2z = az - cz;

        if (!Axis(1, 0, 0) || !Axis(0, 1, 0) || !Axis(0, 0, 1)) return 0.0;
        if (!Axis((f0y * f1z) - (f0z * f1y), (f0z * f1x) - (f0x * f1z), (f0x * f1y) - (f0y * f1x))) return 0.0;
        if (!Axis(0, -f0z, f0y) || !Axis(0, -f1z, f1y) || !Axis(0, -f2z, f2y)) return 0.0;
        if (!Axis(f0z, 0, -f0x) || !Axis(f1z, 0, -f1x) || !Axis(f2z, 0, -f2x)) return 0.0;
        if (!Axis(-f0y, f0x, 0) || !Axis(-f1y, f1x, 0) || !Axis(-f2y, f2x, 0)) return 0.0;
        return best;
    }
}

/// <summary>
///     Flat binary tree over one partition's triangles. In-place O(N log N) median split on the
///     centroid of the widest axis, up to 8 triangles per leaf, zero per-node heap allocations.
///     Queries: closest triangle to an oriented box, first ray hit, conservative proximity gate,
///     and tree walk. No library.
/// </summary>
internal sealed class Bvh {
    /// <summary>
    ///     32 bytes: six floats of box and two ints. The vertices are already float, so the box
    ///     bounds are exactly representable and the pack loses nothing. <c>Count</c> above zero
    ///     means a leaf of that many entries at <c>Start</c>; otherwise the right child sits at
    ///     <c>-Count</c> and the left child is the next node.
    /// </summary>
    private struct Node {
        public float MinX, MinY, MinZ, MaxX, MaxY, MaxZ;
        public int Start;
        public int Count;
    }

    private const int LeafMax = 8;

    private readonly Tri[] _tris;
    private readonly int[] _order;
    private readonly Node[] _nodes;
    private readonly int _used;

    private Bvh(Tri[] tris, int[] order, Node[] nodes, int used) {
        this._tris = tris;
        this._order = order;
        this._nodes = nodes;
        this._used = used;
    }

    public static Bvh Build(Tri[] tris) {
        var n = tris.Length;
        var order = new int[n];
        for (var i = 0; i < n; i++) order[i] = i;
        if (n == 0) return new Bvh(tris, order, [], 0);

        if (n <= LeafMax) {
            var mn = new Vector3(float.MaxValue);
            var mx = new Vector3(float.MinValue);
            for (var i = 0; i < n; i++) {
                ref readonly var t = ref tris[i];
                mn = Vector3.Min(mn, Vector3.Min(t.A, Vector3.Min(t.B, t.C)));
                mx = Vector3.Max(mx, Vector3.Max(t.A, Vector3.Max(t.B, t.C)));
            }
            return new Bvh(tris, order, [new Node {
                MinX = mn.X, MinY = mn.Y, MinZ = mn.Z,
                MaxX = mx.X, MaxY = mx.Y, MaxZ = mx.Z,
                Start = 0, Count = n,
            }], 1);
        }

        // Split centroid coordinates by axis so QuickSelect runs branch-free with zero per-node allocations.
        var cx = new float[n];
        var cy = new float[n];
        var cz = new float[n];
        const float Inv3 = 1f / 3f;
        for (var i = 0; i < n; i++) {
            ref readonly var t = ref tris[i];
            cx[i] = (t.A.X + t.B.X + t.C.X) * Inv3;
            cy[i] = (t.A.Y + t.B.Y + t.C.Y) * Inv3;
            cz[i] = (t.A.Z + t.B.Z + t.C.Z) * Inv3;
        }

        // A median split only recurses above LeafMax, so every leaf holds at least LeafMax/2
        // triangles: leaves <= n/4 and total nodes <= n/2. Sized exactly, never resized.
        var nodes = new Node[Math.Max(16, (n / 2) + 16)];
        var used = 0;
        Split(tris, cx, cy, cz, order, 0, n, nodes, ref used);
        return new Bvh(tris, order, nodes, used);
    }

    private static int Split(
        Tri[] tris,
        float[] cx,
        float[] cy,
        float[] cz,
        int[] order,
        int start,
        int count,
        Node[] nodes,
        ref int used
    ) {
        var self = used++;
        var end = start + count;

        if (count <= LeafMax) {
            var lmn = new Vector3(float.MaxValue);
            var lmx = new Vector3(float.MinValue);
            for (var i = start; i < end; i++) {
                ref readonly var t = ref tris[order[i]];
                lmn = Vector3.Min(lmn, Vector3.Min(t.A, Vector3.Min(t.B, t.C)));
                lmx = Vector3.Max(lmx, Vector3.Max(t.A, Vector3.Max(t.B, t.C)));
            }
            nodes[self] = new Node {
                MinX = lmn.X, MinY = lmn.Y, MinZ = lmn.Z,
                MaxX = lmx.X, MaxY = lmx.Y, MaxZ = lmx.Z,
                Start = start,
                Count = count,
            };
            return self;
        }

        var mn = new Vector3(float.MaxValue);
        var mx = new Vector3(float.MinValue);
        float cMinX = float.MaxValue, cMinY = float.MaxValue, cMinZ = float.MaxValue;
        float cMaxX = float.MinValue, cMaxY = float.MinValue, cMaxZ = float.MinValue;
        for (var i = start; i < end; i++) {
            var idx = order[i];
            ref readonly var t = ref tris[idx];
            mn = Vector3.Min(mn, Vector3.Min(t.A, Vector3.Min(t.B, t.C)));
            mx = Vector3.Max(mx, Vector3.Max(t.A, Vector3.Max(t.B, t.C)));
            var x = cx[idx]; if (x < cMinX) cMinX = x; if (x > cMaxX) cMaxX = x;
            var y = cy[idx]; if (y < cMinY) cMinY = y; if (y > cMaxY) cMaxY = y;
            var z = cz[idx]; if (z < cMinZ) cMinZ = z; if (z > cMaxZ) cMaxZ = z;
        }

        nodes[self] = new Node {
            MinX = mn.X, MinY = mn.Y, MinZ = mn.Z,
            MaxX = mx.X, MaxY = mx.Y, MaxZ = mx.Z,
            Start = start,
            Count = count,
        };

        // Widest centroid axis, in-place median split. Degenerate spreads fall back to a positional half.
        var dx = cMaxX - cMinX;
        var dy = cMaxY - cMinY;
        var dz = cMaxZ - cMinZ;
        var half = count >> 1;
        var span = dx >= dy && dx >= dz ? dx : dy >= dz ? dy : dz;
        if (span > 0f) {
            var keys = dx >= dy && dx >= dz ? cx : dy >= dz ? cy : cz;
            QuickSelect(keys, order, start, end - 1, start + half);
        }

        _ = Split(tris, cx, cy, cz, order, start, half, nodes, ref used);
        var right = Split(tris, cx, cy, cz, order, start + half, count - half, nodes, ref used);
        // A right child is never the root and never the node after its parent, so -right is always
        // at most -2 and can never be mistaken for a leaf count.
        nodes[self].Count = -right;
        return self;
    }

    // In-place 3-way Dutch National Flag QuickSelect with median-of-three pivot: O(count) expected,
    // O(count) on all-duplicate centroids, zero heap allocations.
    private static void QuickSelect(float[] keys, int[] order, int lo, int hi, int target) {
        while (lo < hi) {
            var mid = lo + ((hi - lo) >> 1);
            var a = keys[order[lo]];
            var b = keys[order[mid]];
            var c = keys[order[hi]];
            var pivot = a < b
                ? (b < c ? b : (a < c ? c : a))
                : (a < c ? a : (b < c ? c : b));

            var lt = lo;
            var i = lo;
            var gt = hi;
            while (i <= gt) {
                var v = keys[order[i]];
                if (v < pivot) {
                    (order[lt], order[i]) = (order[i], order[lt]);
                    lt++;
                    i++;
                } else if (v > pivot) {
                    (order[i], order[gt]) = (order[gt], order[i]);
                    gt--;
                } else {
                    i++;
                }
            }

            if (target < lt) hi = lt - 1;
            else if (target > gt) lo = gt + 1;
            else return;
        }
    }

    /// <summary>Pure-numeric oriented box query with zero native Revit wrapper allocations.</summary>
    internal int ClosestToBox(
        in BoxFrame box,
        double cap,
        out double distance,
        out (double X, double Y, double Z) closest
    ) {
        distance = cap;
        closest = (box.Cx, box.Cy, box.Cz);
        var best = -1;
        if (this._used == 0) return -1;

        var wb = box.WorldBounds();
        // Balanced median splits guarantee depth <= 29 for int-sized counts.
        Span<int> stack = stackalloc int[64];
        var pending = 0;
        stack[pending++] = 0;
        while (pending > 0) {
            var i = stack[--pending];
            ref var node = ref this._nodes[i];
            var grow = Math.Max(distance, 0.0);
            if (node.MaxX < wb.MinX - grow || node.MinX > wb.MaxX + grow
                || node.MaxY < wb.MinY - grow || node.MinY > wb.MaxY + grow
                || node.MaxZ < wb.MinZ - grow || node.MinZ > wb.MaxZ + grow) continue;

            if (node.Count > 0) {
                var end = node.Start + node.Count;
                for (var k = node.Start; k < end; k++) {
                    var ti = this._order[k];
                    ref readonly var t = ref this._tris[ti];
                    var d = Geom.BoxTriangle(in box, in t, distance, out var cp);
                    if (d >= distance) continue;
                    distance = d;
                    closest = cp;
                    best = ti;
                }

                continue;
            }

            stack[pending++] = i + 1;
            stack[pending++] = -node.Count;
        }

        if (best < 0) distance = cap;
        return best;
    }

    /// <summary>Visit every triangle index whose BVH leaf overlaps <paramref name="box" /> (stack-allocated, zero heap).</summary>
    internal void VisitOverlapping(in Aabb box, Action<int> visit) {
        if (this._used == 0) return;
        Span<int> stack = stackalloc int[64];
        var pending = 0;
        stack[pending++] = 0;
        while (pending > 0) {
            var i = stack[--pending];
            ref var node = ref this._nodes[i];
            if (node.MaxX < box.MinX || node.MinX > box.MaxX
                || node.MaxY < box.MinY || node.MinY > box.MaxY
                || node.MaxZ < box.MinZ || node.MinZ > box.MaxZ) continue;
            if (node.Count > 0) {
                var end = node.Start + node.Count;
                for (var k = node.Start; k < end; k++) visit(this._order[k]);
                continue;
            }
            stack[pending++] = i + 1;
            stack[pending++] = -node.Count;
        }
    }

    /// <summary>Visit every triangle index whose BVH leaf overlaps the vertical column (px, py, z &lt;= maxZ).</summary>
    internal void VisitVerticalLine(double px, double py, double maxZ, Action<int> visit) {
        if (this._used == 0) return;
        const double Tol = 1e-6;
        Span<int> stack = stackalloc int[64];
        var pending = 0;
        stack[pending++] = 0;
        while (pending > 0) {
            var i = stack[--pending];
            ref var node = ref this._nodes[i];
            if (node.MaxX < px - Tol || node.MinX > px + Tol
                || node.MaxY < py - Tol || node.MinY > py + Tol
                || node.MinZ > maxZ + Tol) continue;
            if (node.Count > 0) {
                var end = node.Start + node.Count;
                for (var k = node.Start; k < end; k++) visit(this._order[k]);
                continue;
            }
            stack[pending++] = i + 1;
            stack[pending++] = -node.Count;
        }
    }

    internal long ResidentBytes => 128L + this._order.Length * 4L + this._nodes.Length * 32L;
}

internal static class GeometryContainment {
    private const double ManifoldGridScale = 100_000.0; // 1e-5 ft (~0.00012 in); rejects >= 2e-5 ft open seams

    internal enum ContainmentResult {
        Outside,
        Inside,
        Indeterminate,
    }

    private readonly record struct QuantizedVertex(long X, long Y, long Z) : IComparable<QuantizedVertex> {
        public static QuantizedVertex From(Vector3 v) => new(
            (long)Math.Round(v.X * ManifoldGridScale),
            (long)Math.Round(v.Y * ManifoldGridScale),
            (long)Math.Round(v.Z * ManifoldGridScale));

        public int CompareTo(QuantizedVertex other) {
            var c = this.X.CompareTo(other.X);
            if (c != 0) return c;
            c = this.Y.CompareTo(other.Y);
            return c != 0 ? c : this.Z.CompareTo(other.Z);
        }
    }

    private struct EdgeIncidence {
        public int Tri0;
        public sbyte Dir0;
        public int Tri1;
        public sbyte Dir1;
        public int Count;
    }

    private sealed record ManifoldShell(List<Tri> Tris, double SignedVolume, Aabb Box);

    /// <summary>
    ///     Strict oriented 2-manifold topology check: every triangle must be non-degenerate, every undirected
    ///     quantized edge (1e-5 ft grid) must be incident on EXACTLY 2 triangles traversed in opposite half-edge
    ///     directions, and every connected shell must have >= 4 triangles and non-zero signed volume.
    /// </summary>
    internal sealed class Topology {
        private readonly List<ManifoldShell> _shells;

        private Topology(List<ManifoldShell> shells) => this._shells = shells;

        internal static Topology? Build(IReadOnlyList<Tri> tris) =>
            TryDecomposeManifoldShells(tris, out var shells) ? new Topology(shells) : null;

        internal long ResidentBytes => 128L + this._shells.Capacity * 8L
            + this._shells.Sum(shell => 128L + shell.Tris.Capacity * 36L);

        internal ContainmentResult Evaluate(double px, double py, double pz) =>
            EvaluateContainment(px, py, pz, this._shells);
    }

    private static ContainmentResult EvaluateContainment(double px, double py, double pz, List<ManifoldShell> shells) {
        var windings = new double[shells.Count];
        for (var i = 0; i < shells.Count; i++) {
            if (!TryComputeWindingNumber(px, py, pz, shells[i].Tris, out var w))
                return ContainmentResult.Indeterminate;
            if (Math.Abs(w - Math.Round(w)) > 0.05)
                return ContainmentResult.Indeterminate;
            windings[i] = w;
        }

        if (shells.Count == 1) {
            var mag = Math.Abs(windings[0]);
            if (mag > 0.5) return ContainmentResult.Inside;
            return mag <= 0.05 ? ContainmentResult.Outside : ContainmentResult.Indeterminate;
        }

        // Without per-solid identity, a negative-volume shell in a multi-shell element is ambiguous
        // between an interior void cavity and an inverted overlapping solid. Never allow a negative-volume
        // shell enclosing p to cancel a positive shell into a false CLEAR (B010).
        var totalWinding = 0.0;
        for (var i = 0; i < shells.Count; i++) {
            var w = windings[i];
            if (shells[i].SignedVolume < 0.0) {
                if (Math.Abs(w) > 0.5) return ContainmentResult.Indeterminate;
                continue;
            }
            if (w < -0.05) return ContainmentResult.Indeterminate;
            totalWinding += w;
        }

        if (totalWinding > 0.5) return ContainmentResult.Inside;
        return Math.Abs(totalWinding) <= 0.05 ? ContainmentResult.Outside : ContainmentResult.Indeterminate;
    }

    private static bool TryDecomposeManifoldShells(IReadOnlyList<Tri> tris, out List<ManifoldShell> shells) {
        shells = [];
        if (tris.Count < 4) return false;

        var edges = new Dictionary<(QuantizedVertex, QuantizedVertex), EdgeIncidence>(Math.Min(tris.Count, 4096) * 2);
        for (var i = 0; i < tris.Count; i++) {
            var t = tris[i];
            double e1x = t.B.X - t.A.X, e1y = t.B.Y - t.A.Y, e1z = t.B.Z - t.A.Z;
            double e2x = t.C.X - t.A.X, e2y = t.C.Y - t.A.Y, e2z = t.C.Z - t.A.Z;
            double nx = (e1y * e2z) - (e1z * e2y);
            double ny = (e1z * e2x) - (e1x * e2z);
            double nz = (e1x * e2y) - (e1y * e2x);
            var crossLenSq = (nx * nx) + (ny * ny) + (nz * nz);
            if (double.IsNaN(crossLenSq) || double.IsInfinity(crossLenSq) || crossLenSq <= 1e-24)
                return false;

            var v0 = QuantizedVertex.From(t.A);
            var v1 = QuantizedVertex.From(t.B);
            var v2 = QuantizedVertex.From(t.C);
            if (v0 == v1 || v1 == v2 || v2 == v0) return false;

            if (!AddDirectedEdge(edges, v0, v1, i)
                || !AddDirectedEdge(edges, v1, v2, i)
                || !AddDirectedEdge(edges, v2, v0, i))
                return false;
        }

        if (edges.Count == 0) return false;

        var parent = new int[tris.Count];
        for (var i = 0; i < parent.Length; i++) parent[i] = i;

        int Find(int x) {
            while (parent[x] != x) {
                parent[x] = parent[parent[x]];
                x = parent[x];
            }
            return x;
        }

        foreach (var inc in edges.Values) {
            if (inc.Count != 2) return false;
            var ra = Find(inc.Tri0);
            var rb = Find(inc.Tri1);
            if (ra != rb) parent[rb] = ra;
        }

        var groups = new Dictionary<int, List<Tri>>();
        for (var i = 0; i < tris.Count; i++) {
            var root = Find(i);
            if (!groups.TryGetValue(root, out var list)) {
                list = [];
                groups[root] = list;
            }
            list.Add(tris[i]);
        }

        shells = new List<ManifoldShell>(groups.Count);
        foreach (var list in groups.Values) {
            if (list.Count < 4) return false;
            double ox = list[0].A.X, oy = list[0].A.Y, oz = list[0].A.Z;
            double vol6 = 0.0;
            double minX = double.PositiveInfinity, minY = double.PositiveInfinity, minZ = double.PositiveInfinity;
            double maxX = double.NegativeInfinity, maxY = double.NegativeInfinity, maxZ = double.NegativeInfinity;
            for (var i = 0; i < list.Count; i++) {
                var t = list[i];
                double ax = t.A.X - ox, ay = t.A.Y - oy, az = t.A.Z - oz;
                double bx = t.B.X - ox, by = t.B.Y - oy, bz = t.B.Z - oz;
                double cx = t.C.X - ox, cy = t.C.Y - oy, cz = t.C.Z - oz;
                vol6 += (ax * ((by * cz) - (bz * cy)))
                      + (ay * ((bz * cx) - (bx * cz)))
                      + (az * ((bx * cy) - (by * cx)));

                IncludeVertex(t.A, ref minX, ref minY, ref minZ, ref maxX, ref maxY, ref maxZ);
                IncludeVertex(t.B, ref minX, ref minY, ref minZ, ref maxX, ref maxY, ref maxZ);
                IncludeVertex(t.C, ref minX, ref minY, ref minZ, ref maxX, ref maxY, ref maxZ);
            }

            var signedVolume = vol6 / 6.0;
            if (double.IsNaN(signedVolume) || double.IsInfinity(signedVolume) || Math.Abs(signedVolume) <= 1e-12)
                return false;

            shells.Add(new ManifoldShell(list, signedVolume, new Aabb(minX, minY, minZ, maxX, maxY, maxZ)));
        }

        return shells.Count > 0;

        static bool AddDirectedEdge(
            Dictionary<(QuantizedVertex, QuantizedVertex), EdgeIncidence> map,
            QuantizedVertex from,
            QuantizedVertex to,
            int triIdx
        ) {
            var forward = from.CompareTo(to) < 0;
            var key = forward ? (from, to) : (to, from);
            sbyte dir = forward ? (sbyte)1 : (sbyte)-1;
            if (!map.TryGetValue(key, out var inc)) {
                map[key] = new EdgeIncidence { Tri0 = triIdx, Dir0 = dir, Tri1 = -1, Dir1 = 0, Count = 1 };
                return true;
            }
            if (inc.Count >= 2) return false;
            if (inc.Dir0 + dir != 0) return false;
            inc.Tri1 = triIdx;
            inc.Dir1 = dir;
            inc.Count = 2;
            map[key] = inc;
            return true;
        }

        static void IncludeVertex(
            Vector3 v,
            ref double minX, ref double minY, ref double minZ,
            ref double maxX, ref double maxY, ref double maxZ
        ) {
            if (v.X < minX) minX = v.X; if (v.X > maxX) maxX = v.X;
            if (v.Y < minY) minY = v.Y; if (v.Y > maxY) maxY = v.Y;
            if (v.Z < minZ) minZ = v.Z; if (v.Z > maxZ) maxZ = v.Z;
        }
    }

    /// <summary>
    ///     Van Oosterom-Strackee solid-angle generalized winding number in double precision.
    ///     Returns false if the query point lies on a vertex, edge, or triangle interior.
    /// </summary>
    private static bool TryComputeWindingNumber(double px, double py, double pz, IReadOnlyList<Tri> tris, out double winding) {
        var omega = 0.0;
        for (var i = 0; i < tris.Count; i++) {
            var t = tris[i];
            double ax = t.A.X - px, ay = t.A.Y - py, az = t.A.Z - pz;
            double bx = t.B.X - px, by = t.B.Y - py, bz = t.B.Z - pz;
            double cx = t.C.X - px, cy = t.C.Y - py, cz = t.C.Z - pz;

            var la = Math.Sqrt((ax * ax) + (ay * ay) + (az * az));
            var lb = Math.Sqrt((bx * bx) + (by * by) + (bz * bz));
            var lc = Math.Sqrt((cx * cx) + (cy * cy) + (cz * cz));
            if (la <= 1e-12 || lb <= 1e-12 || lc <= 1e-12) {
                winding = double.NaN;
                return false;
            }

            // Normalize to unit rays for scale-invariant solid-angle evaluation without overflow/underflow.
            double uax = ax / la, uay = ay / la, uaz = az / la;
            double ubx = bx / lb, uby = by / lb, ubz = bz / lb;
            double ucx = cx / lc, ucy = cy / lc, ucz = cz / lc;

            var det = (uax * ((uby * ucz) - (ubz * ucy)))
                    + (uay * ((ubz * ucx) - (ubx * ucz)))
                    + (uaz * ((ubx * ucy) - (uby * ucx)));
            var ab = (uax * ubx) + (uay * uby) + (uaz * ubz);
            var bc = (ubx * ucx) + (uby * ucy) + (ubz * ucz);
            var ca = (ucx * uax) + (ucy * uay) + (ucz * uaz);
            var den = 1.0 + ab + bc + ca;

            if (Math.Abs(det) <= 1e-12 && den <= 1e-12) {
                winding = double.NaN;
                return false;
            }

            omega += 2.0 * Math.Atan2(det, den);
        }

        winding = omega / (4.0 * Math.PI);
        return !double.IsNaN(winding) && !double.IsInfinity(winding);
    }

}
