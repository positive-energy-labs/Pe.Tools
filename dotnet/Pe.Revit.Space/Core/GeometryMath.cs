namespace Pe.Revit.Space;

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

/// <summary>
///     The swept profile as it really is: an oriented box of the segment's length, the profile's
///     width across and height up. Host feet.
///     <para>
///         The up axis is world z, because a duct runs level; that is the assumption this type
///         carries and it is the one to revisit first for a sloped run. A sloped segment still gets
///         a frame — the up axis becomes the in-plane vector closest to world z — but a profile
///         rolled about its own run is not modelled at all.
///     </para>
/// </summary>
internal readonly struct Obb {
    private Obb(XYZ centre, XYZ along, XYZ across, XYZ up, double hu, double hv, double hw) {
        this.Centre = centre;
        this.Along = along;
        this.Across = across;
        this.Up = up;
        this.HalfLength = hu;
        this.HalfWidth = hv;
        this.HalfHeight = hw;
    }

    public XYZ Centre { get; }
    public XYZ Along { get; }
    public XYZ Across { get; }
    public XYZ Up { get; }
    public double HalfLength { get; }
    public double HalfWidth { get; }
    public double HalfHeight { get; }

    internal BoxFrame ToFrame() => new(
        this.Centre.X, this.Centre.Y, this.Centre.Z,
        this.Along.X, this.Along.Y, this.Along.Z,
        this.Across.X, this.Across.Y, this.Across.Z,
        this.Up.X, this.Up.Y, this.Up.Z,
        this.HalfLength, this.HalfWidth, this.HalfHeight);

    public static Obb FromSegment(XYZ p0, XYZ p1, double widthFt, double heightFt) {
        var d = p1 - p0;
        var len = d.GetLength();
        var along = len > 1e-9 ? d.Normalize() : XYZ.BasisX;
        var across = along.CrossProduct(XYZ.BasisZ);
        // A vertical run has no horizontal perpendicular from z; fall back to a stable one.
        across = across.GetLength() > 1e-9 ? across.Normalize() : XYZ.BasisX.CrossProduct(along).Normalize();
        var up = across.CrossProduct(along).Normalize();
        return new Obb(
            new XYZ((p0.X + p1.X) / 2.0, (p0.Y + p1.Y) / 2.0, (p0.Z + p1.Z) / 2.0),
            along, across, up, len / 2.0, widthFt / 2.0, heightFt / 2.0);
    }

    public XYZ ToWorld(double x, double y, double z) => new(
        this.Centre.X + (x * this.Along.X) + (y * this.Across.X) + (z * this.Up.X),
        this.Centre.Y + (x * this.Along.Y) + (y * this.Across.Y) + (z * this.Up.Y),
        this.Centre.Z + (x * this.Along.Z) + (y * this.Across.Z) + (z * this.Up.Z));

    /// <summary>The eight corners of the box grown by <paramref name="d" /> on each axis: everything within d of it lies inside.</summary>
    public XYZ[] Corners(double d) {
        var box = this;
        return [.. from x in new[] { -1, 1 } from y in new[] { -1, 1 } from z in new[] { -1, 1 }
            select box.ToWorld(x * (box.HalfLength + d), y * (box.HalfWidth + d), z * (box.HalfHeight + d))];
    }

    /// <summary>World-axis bounds of the eight corners. Used only to prune the tree.</summary>
    public Aabb WorldBounds() => this.ToFrame().WorldBounds();
}

/// <summary>
///     Exact segment-to-triangle and box-to-triangle distances, in double, from the float triangle store.
/// </summary>
internal static class Geom {
    internal static double PointTriangle(Vector3 p, Tri t) => PointTriangleCoordinates(p.X, p.Y, p.Z,
        t.A.X, t.A.Y, t.A.Z, t.B.X, t.B.Y, t.B.Z, t.C.X, t.C.Y, t.C.Z, out _);

    public static double SegmentTriangle(XYZ p0, XYZ p1, Tri t, out XYZ closest) {
        double ax = t.A.X, ay = t.A.Y, az = t.A.Z;
        double bx = t.B.X, by = t.B.Y, bz = t.B.Z;
        double cx = t.C.X, cy = t.C.Y, cz = t.C.Z;

        // The pierce case is load-bearing: without it a segment through the middle of a large
        // triangle reports the distance to the nearest edge, which is a false CLEAR.
        if (PiercesCoordinates(p0.X, p0.Y, p0.Z, p1.X, p1.Y, p1.Z, ax, ay, az, bx, by, bz, cx, cy, cz, out _, out var hit)) {
            closest = new XYZ(hit.X, hit.Y, hit.Z);
            return 0.0;
        }

        var d = PointTriangleCoordinates(p0.X, p0.Y, p0.Z, ax, ay, az, bx, by, bz, cx, cy, cz, out var bestPt);
        var d1 = PointTriangleCoordinates(p1.X, p1.Y, p1.Z, ax, ay, az, bx, by, bz, cx, cy, cz, out var c1);
        if (d1 < d) { d = d1; bestPt = c1; }

        Edge(p0.X, p0.Y, p0.Z, p1.X, p1.Y, p1.Z, ax, ay, az, bx, by, bz, ref d, ref bestPt);
        Edge(p0.X, p0.Y, p0.Z, p1.X, p1.Y, p1.Z, bx, by, bz, cx, cy, cz, ref d, ref bestPt);
        Edge(p0.X, p0.Y, p0.Z, p1.X, p1.Y, p1.Z, cx, cy, cz, ax, ay, az, ref d, ref bestPt);
        closest = new XYZ(bestPt.X, bestPt.Y, bestPt.Z);
        return d;
    }

    private static void Edge(
        double p0x, double p0y, double p0z, double p1x, double p1y, double p1z,
        double ux, double uy, double uz, double vx, double vy, double vz,
        ref double best, ref (double X, double Y, double Z) closest
    ) {
        var d = SegmentSegmentCoordinates(p0x, p0y, p0z, p1x, p1y, p1z, ux, uy, uz, vx, vy, vz, out var q);
        if (d >= best) return;
        best = d;
        closest = q;
    }

    /// <summary>Moller-Trumbore against one triangle, restricted to the segment. <paramref name="s" />
    /// is the hit parameter along p0..p1, so a ray reads its distance as s times the segment length.</summary>
    public static bool Pierces(XYZ p0, XYZ p1, Tri t, out double s, out XYZ at) {
        if (!PiercesCoordinates(p0.X, p0.Y, p0.Z, p1.X, p1.Y, p1.Z,
            t.A.X, t.A.Y, t.A.Z, t.B.X, t.B.Y, t.B.Z, t.C.X, t.C.Y, t.C.Z, out s, out var hit)) {
            at = p0;
            return false;
        }
        at = new XYZ(hit.X, hit.Y, hit.Z);
        return true;
    }

    internal static bool Pierces(double p0x, double p0y, double p0z, double p1x, double p1y, double p1z, in Tri t, out double s) =>
        PiercesCoordinates(p0x, p0y, p0z, p1x, p1y, p1z,
            t.A.X, t.A.Y, t.A.Z, t.B.X, t.B.Y, t.B.Z, t.C.X, t.C.Y, t.C.Z, out s, out _);

    private static bool PiercesCoordinates(
        double p0x, double p0y, double p0z,
        double p1x, double p1y, double p1z,
        double ax, double ay, double az,
        double bx, double by, double bz,
        double cx, double cy, double cz,
        out double s,
        out (double X, double Y, double Z) at
    ) {
        at = (p0x, p0y, p0z);
        s = 0.0;
        double dx = p1x - p0x, dy = p1y - p0y, dz = p1z - p0z;
        double e1x = bx - ax, e1y = by - ay, e1z = bz - az;
        double e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
        double hx = (dy * e2z) - (dz * e2y), hy = (dz * e2x) - (dx * e2z), hz = (dx * e2y) - (dy * e2x);
        var det = (e1x * hx) + (e1y * hy) + (e1z * hz);
        if (Math.Abs(det) < 1e-14) return false;
        var inv = 1.0 / det;
        double sx = p0x - ax, sy = p0y - ay, sz = p0z - az;
        var u = inv * ((sx * hx) + (sy * hy) + (sz * hz));
        if (u is < 0.0 or > 1.0) return false;
        double qx = (sy * e1z) - (sz * e1y), qy = (sz * e1x) - (sx * e1z), qz = (sx * e1y) - (sy * e1x);
        var v = inv * ((dx * qx) + (dy * qy) + (dz * qz));
        if (v < 0.0 || u + v > 1.0) return false;
        s = inv * ((e2x * qx) + (e2y * qy) + (e2z * qz));
        if (s is < 0.0 or > 1.0) return false;
        at = (p0x + (s * dx), p0y + (s * dy), p0z + (s * dz));
        return true;
    }

    // Ericson, Real-Time Collision Detection, closest point on a triangle to a point.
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
    public static double BoxTriangle(in Obb box, Tri t, double cap, out XYZ closest) {
        var frame = box.ToFrame();
        var d = BoxTriangle(in frame, in t, cap, out var cp);
        closest = new XYZ(cp.X, cp.Y, cp.Z);
        return d;
    }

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
            // zero — which would read as separated for every triangle lying in a box face's plane.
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
