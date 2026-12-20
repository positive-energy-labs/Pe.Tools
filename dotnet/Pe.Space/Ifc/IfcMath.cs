using System.Numerics;

namespace Pe.Space.Ifc;

internal readonly record struct Vec2(double X, double Y) {
    public static Vec2 operator -(Vec2 a, Vec2 b) => new(a.X - b.X, a.Y - b.Y);
    internal double Cross(Vec2 b) => this.X * b.Y - this.Y * b.X;
}

/// <summary>Planar polygon triangulation (with holes via sector-aware Earcut) and closed-body classification.</summary>
internal static class IfcMath {
    private sealed class Node(int idx, double x, double y) {
        internal readonly int Idx = idx;
        internal readonly double X = x, Y = y;
        internal Node Prev = null!, Next = null!;
    }

    internal static Vec3 NewellNormal(IReadOnlyList<Vec3> pts) {
        double nx = 0, ny = 0, nz = 0;
        for (var i = 0; i < pts.Count; i++) {
            Vec3 a = pts[i], b = pts[(i + 1) % pts.Count];
            nx += (a.Y - b.Y) * (a.Z + b.Z); ny += (a.Z - b.Z) * (a.X + b.X); nz += (a.X - b.X) * (a.Y + b.Y);
        }
        return new(nx, ny, nz);
    }

    internal static double SignedArea2D(IReadOnlyList<Vec2> loop) {
        double a = 0;
        for (var i = 0; i < loop.Count; i++) { Vec2 p = loop[i], q = loop[(i + 1) % loop.Count]; a += p.X * q.Y - q.X * p.Y; }
        return a * 0.5;
    }

    internal static void EmitTri(List<Triangle3> sink, Vec3 a, Vec3 b, Vec3 c, Frame3 frame, bool flip) {
        if (!frame.IsIdentity) { a = frame.Point(a); b = frame.Point(b); c = frame.Point(c); }
        if (flip) (b, c) = (c, b);
        var cr = (b - a).Cross(c - a);
        if (cr.Dot(cr) > 1e-18) sink.Add(new(a, b, c));
    }

    internal static bool TriangulateFace3D(IReadOnlyList<Vec3> outer, IReadOnlyList<IReadOnlyList<Vec3>>? holes, List<Triangle3> sink, Frame3 frame) {
        var cleaned = CleanLoop3D(outer);
        if (cleaned.Count < 3) return true;
        bool flip = frame.Reflected, hasHoles = holes is { Count: > 0 };
        if (!hasHoles && cleaned.Count == 3) { EmitTri(sink, cleaned[0], cleaned[1], cleaned[2], frame, flip); return true; }
        var normal = NewellNormal(cleaned);
        if (!hasHoles && cleaned.Count == 4 && normal.Dot(normal) > 1e-24) {
            var split13 = false;
            for (var i = 0; i < 4; i++)
                if ((cleaned[i] - cleaned[(i + 3) & 3]).Cross(cleaned[(i + 1) & 3] - cleaned[i]).Dot(normal) < 0) { split13 = (i & 1) == 1; break; }
            if (split13) { EmitTri(sink, cleaned[1], cleaned[2], cleaned[3], frame, flip); EmitTri(sink, cleaned[1], cleaned[3], cleaned[0], frame, flip); }
            else { EmitTri(sink, cleaned[0], cleaned[1], cleaned[2], frame, flip); EmitTri(sink, cleaned[0], cleaned[2], cleaned[3], frame, flip); }
            return true;
        }
        double ax = Math.Abs(normal.X), ay = Math.Abs(normal.Y), az = Math.Abs(normal.Z);
        if (ax + ay + az < 1e-15) return true;
        int drop = az >= ax && az >= ay ? 2 : ax >= ay ? 0 : 1;
        bool inv = drop == 2 ? normal.Z < 0 : drop == 0 ? normal.X < 0 : normal.Y < 0;
        Vec2 Proj(Vec3 p) => drop switch { 0 => inv ? new(p.Z, p.Y) : new(p.Y, p.Z), 1 => inv ? new(p.X, p.Z) : new(p.Z, p.X), _ => inv ? new(p.Y, p.X) : new(p.X, p.Y) };

        var o2 = cleaned.Select(Proj).ToList();
        var outerArea = SignedArea2D(o2);
        if (outerArea < 0) { o2.Reverse(); cleaned.Reverse(); flip = !flip; outerArea = -outerArea; }
        var all3 = new List<Vec3>(cleaned); var all2 = new List<Vec2>(o2);
        var ring = BuildRing(o2, 0, wantCcw: true);
        if (ring is null || ring.Next == ring.Prev) return true;

        var expectedArea = outerArea;
        if (hasHoles) {
            var holeLeftmost = new List<Node>(holes!.Count);
            foreach (var h in holes) {
                var ch = CleanLoop3D(h); if (ch.Count < 3) continue;
                var p2 = ch.Select(Proj).ToList();
                expectedArea -= Math.Abs(SignedArea2D(p2));
                var hBase = all3.Count; all3.AddRange(ch); all2.AddRange(p2);
                if (BuildRing(p2, hBase, wantCcw: false) is { } hRing) holeLeftmost.Add(Leftmost(hRing));
            }
            if (expectedArea <= 0) return false;
            holeLeftmost.Sort((a, b) => a.X != b.X ? a.X.CompareTo(b.X) : a.Y.CompareTo(b.Y));
            foreach (var hole in holeLeftmost) ring = EliminateHole(hole, ring);
        }

        var tris = new List<int>(Math.Max(0, (all3.Count - 2) * 3));
        if (!EarcutLinked(ring, tris, 0)) return false;
        if (hasHoles) {
            double emittedArea = 0;
            for (var i = 0; i + 2 < tris.Count; i += 3) emittedArea += Math.Abs((all2[tris[i + 1]] - all2[tris[i]]).Cross(all2[tris[i + 2]] - all2[tris[i]])) * 0.5;
            if (Math.Abs(emittedArea - expectedArea) > Math.Max(1e-6, 1e-3 * outerArea)) return false;
        }
        for (var i = 0; i + 2 < tris.Count; i += 3) EmitTri(sink, all3[tris[i]], all3[tris[i + 1]], all3[tris[i + 2]], frame, flip);
        return true;
    }

    /// <summary>True when <paramref name="tris" />[<paramref name="start" />..<paramref name="start" />+<paramref name="count" />]
    /// encloses a closed 3D body (<see cref="PrimKind.Solid" />, including T-junctions and flipped-winding shells).</summary>
    internal static bool IsClosedBody(IReadOnlyList<Triangle3> tris, int start, int count) {
        if (count < 4) return false;
        Vec3 origin = tris[start].A, n0 = default;
        bool haveN0 = false, nonCoplanar = false;
        double sx = 0, sy = 0, sz = 0, area2 = 0, vol6 = 0;
        for (var i = 0; i < count; i++) {
            var t = tris[start + i];
            Vec3 a = t.A - origin, b = t.B - origin, c = t.C - origin, cr = (b - a).Cross(c - a);
            var len = cr.Length; sx += cr.X; sy += cr.Y; sz += cr.Z; area2 += len; vol6 += a.Dot(b.Cross(c));
            if (!haveN0 && len > 1e-12) { n0 = cr * (1.0 / len); haveN0 = true; }
            else if (haveN0 && !nonCoplanar && (Math.Abs(a.Dot(n0)) > 1e-5 || Math.Abs(b.Dot(n0)) > 1e-5 || Math.Abs(c.Dot(n0)) > 1e-5)) nonCoplanar = true;
        }
        if (area2 <= 1e-12 || !nonCoplanar) return false;
        if (Math.Sqrt(sx * sx + sy * sy + sz * sz) <= 1e-4 * area2 && Math.Abs(vol6) > 1e-9) return true;
        static Vector3 Norm0(Vector3 v) => new(v.X == 0f ? 0f : v.X, v.Y == 0f ? 0f : v.Y, v.Z == 0f ? 0f : v.Z);
        static (Vector3, Vector3) Undir(Vector3 u, Vector3 v) => u.X < v.X || (u.X == v.X && (u.Y < v.Y || (u.Y == v.Y && u.Z <= v.Z))) ? (u, v) : (v, u);
        var edges = new Dictionary<(Vector3, Vector3), int>(count * 2);
        void Add(Vector3 u, Vector3 v) { var k = Undir(u, v); edges[k] = edges.TryGetValue(k, out var c) ? c + 1 : 1; }
        for (var i = 0; i < count; i++) { var t = tris[start + i]; Vector3 pa = Norm0(Triangle3.Pack(t.A)), pb = Norm0(Triangle3.Pack(t.B)), pc = Norm0(Triangle3.Pack(t.C)); Add(pa, pb); Add(pb, pc); Add(pc, pa); }
        return edges.Values.All(c => c >= 2 && (c & 1) == 0);
    }

    private static Node? BuildRing(List<Vec2> pts, int baseIdx, bool wantCcw) {
        Node? last = null;
        if ((SignedArea2D(pts) > 0) == wantCcw) for (var i = 0; i < pts.Count; i++) last = InsertNode(baseIdx + i, pts[i].X, pts[i].Y, last);
        else for (var i = pts.Count - 1; i >= 0; i--) last = InsertNode(baseIdx + i, pts[i].X, pts[i].Y, last);
        if (last is not null && Eq(last, last.Next)) { RemoveNode(last); last = last.Next; }
        return last;
    }

    private static Node InsertNode(int idx, double x, double y, Node? last) {
        var p = new Node(idx, x, y);
        if (last is null) { p.Prev = p; p.Next = p; }
        else { p.Next = last.Next; p.Prev = last; last.Next.Prev = p; last.Next = p; }
        return p;
    }

    private static void RemoveNode(Node p) { p.Next.Prev = p.Prev; p.Prev.Next = p.Next; }
    private static bool Eq(Node a, Node b) => Math.Abs(a.X - b.X) <= 1e-12 && Math.Abs(a.Y - b.Y) <= 1e-12;
    private static double Area(Node p, Node q, Node r) => (q.X - p.X) * (r.Y - p.Y) - (q.Y - p.Y) * (r.X - p.X);
    private static bool LocallyInside(Node a, Node b) => Area(a.Prev, a, a.Next) > 0 ? Area(a, b, a.Next) <= 0 && Area(a, a.Prev, b) <= 0 : Area(a, b, a.Prev) > 0 || Area(a, a.Next, b) > 0;
    private static bool SectorContainsSector(Node m, Node p) => Area(m.Prev, m, p.Prev) > 0 && Area(p.Next, m, m.Next) > 0;
    private static bool PointInTri(double ax, double ay, double bx, double by, double cx, double cy, double px, double py) =>
        (bx - ax) * (py - ay) - (by - ay) * (px - ax) >= 0 && (cx - bx) * (py - by) - (cy - by) * (px - bx) >= 0 && (ax - cx) * (py - cy) - (ay - cy) * (px - cx) >= 0;

    private static Node Leftmost(Node start) {
        Node p = start, lm = start;
        do { if (p.X < lm.X || (p.X == lm.X && p.Y < lm.Y)) lm = p; p = p.Next; } while (p != start);
        return lm;
    }

    private static Node? FilterPoints(Node? start, Node? end = null) {
        if (start is null) return null;
        end ??= start; var p = start; bool again;
        do {
            again = false;
            if (Eq(p, p.Next) || Math.Abs(Area(p.Prev, p, p.Next)) <= 1e-12) { RemoveNode(p); p = end = p.Prev; if (p == p.Next) break; again = true; }
            else p = p.Next;
        } while (again || p != end);
        return end;
    }

    private static Node EliminateHole(Node hole, Node outerNode) {
        var bridge = FindHoleBridge(hole, outerNode);
        if (bridge is null) return outerNode;
        Node a2 = new(bridge.Idx, bridge.X, bridge.Y), b2 = new(hole.Idx, hole.X, hole.Y), an = bridge.Next, bp = hole.Prev;
        bridge.Next = hole; hole.Prev = bridge; a2.Next = an; an.Prev = a2; b2.Next = a2; a2.Prev = b2; bp.Next = b2; b2.Prev = bp;
        FilterPoints(b2, b2.Next);
        return FilterPoints(bridge, bridge.Next) ?? outerNode;
    }

    private static Node? FindHoleBridge(Node hole, Node outerNode) {
        Node p = outerNode; Node? m = null;
        double hx = hole.X, hy = hole.Y, qx = double.NegativeInfinity;
        do {
            if (hy <= p.Y && hy >= p.Next.Y && p.Next.Y != p.Y) {
                var x = p.X + (hy - p.Y) * (p.Next.X - p.X) / (p.Next.Y - p.Y);
                if (x <= hx && x > qx) { qx = x; m = p.X < p.Next.X ? p : p.Next; if (x == hx) return m; }
            }
            p = p.Next;
        } while (p != outerNode);
        if (m is null) return null;
        Node stop = m; double mx = m.X, my = m.Y, tanMin = double.PositiveInfinity; p = m;
        do {
            if (hx >= p.X && p.X >= mx && hx != p.X && PointInTri(hy < my ? hx : qx, hy, mx, my, hy < my ? qx : hx, hy, p.X, p.Y)) {
                var tan = Math.Abs(hy - p.Y) / (hx - p.X);
                if (LocallyInside(p, hole) && (tan < tanMin || (tan == tanMin && (p.X > m.X || (p.X == m.X && SectorContainsSector(m, p)))))) { m = p; tanMin = tan; }
            }
            p = p.Next;
        } while (p != stop);
        return m;
    }

    private static bool EarcutLinked(Node? ear, List<int> tris, int pass) {
        if (ear is null) return true;
        Node? stop = ear;
        while (ear.Prev != ear.Next) {
            Node prev = ear.Prev, next = ear.Next;
            if (IsEar(ear)) { tris.Add(prev.Idx); tris.Add(ear.Idx); tris.Add(next.Idx); RemoveNode(ear); ear = next.Next; stop = next.Next; continue; }
            ear = next;
            if (ear == stop) return pass == 0 && EarcutLinked(FilterPoints(ear), tris, 1);
        }
        return true;
    }

    private static bool IsEar(Node ear) {
        Node a = ear.Prev, b = ear, c = ear.Next;
        if (Area(a, b, c) <= 0) return false;
        double minX = Math.Min(a.X, Math.Min(b.X, c.X)), minY = Math.Min(a.Y, Math.Min(b.Y, c.Y));
        double maxX = Math.Max(a.X, Math.Max(b.X, c.X)), maxY = Math.Max(a.Y, Math.Max(b.Y, c.Y));
        for (var p = c.Next; p != a; p = p.Next)
            if (p.X >= minX && p.X <= maxX && p.Y >= minY && p.Y <= maxY && !Eq(p, a) && !Eq(p, b) && !Eq(p, c)
                && PointInTri(a.X, a.Y, b.X, b.Y, c.X, c.Y, p.X, p.Y) && Area(p.Prev, p, p.Next) <= 0) return false;
        return true;
    }

    private static List<Vec3> CleanLoop3D(IReadOnlyList<Vec3> loop) {
        var o = new List<Vec3>(loop.Count);
        foreach (var p in loop) if (o.Count == 0 || (p - o[^1]).Dot(p - o[^1]) >= 1e-18) o.Add(p);
        while (o.Count > 1 && (o[0] - o[^1]).Dot(o[0] - o[^1]) < 1e-18) o.RemoveAt(o.Count - 1);
        return o;
    }
}
