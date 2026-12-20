namespace Pe.Space.Ifc;

internal readonly record struct Vec2(double X, double Y) {
    public static Vec2 operator +(Vec2 a, Vec2 b) => new(a.X + b.X, a.Y + b.Y);
    public static Vec2 operator -(Vec2 a, Vec2 b) => new(a.X - b.X, a.Y - b.Y);
    public static Vec2 operator *(Vec2 a, double s) => new(a.X * s, a.Y * s);
    internal double Cross(Vec2 b) => this.X * b.Y - this.Y * b.X;
    internal double Dot(Vec2 b) => this.X * b.X + this.Y * b.Y;
    internal double LengthSq => this.X * this.X + this.Y * this.Y;
}

/// <summary>Planar polygon triangulation (with holes) and half-space solid clipping.</summary>
internal static class IfcMath {
    private const double Eps = 1e-9;

    internal static Frame3 RigidInverse(Frame3 f) => new(
        new(-f.X.Dot(f.Origin), -f.Y.Dot(f.Origin), -f.Z.Dot(f.Origin)),
        new(f.X.X, f.Y.X, f.Z.X), new(f.X.Y, f.Y.Y, f.Z.Y), new(f.X.Z, f.Y.Z, f.Z.Z));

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

    internal static bool IsConvex2D(IReadOnlyList<Vec2> poly) {
        int n = poly.Count, sign = 0;
        if (n < 3) return false;
        for (var i = 0; i < n; i++) {
            var cr = (poly[(i + 1) % n] - poly[i]).Cross(poly[(i + 2) % n] - poly[(i + 1) % n]);
            if (Math.Abs(cr) <= 1e-12) continue;
            var s = cr > 0 ? 1 : -1;
            if (sign == 0) sign = s; else if (sign != s) return false;
        }
        return sign != 0;
    }

    internal static void EmitTri(List<Triangle3> sink, Vec3 a, Vec3 b, Vec3 c, Frame3 frame, bool flip) {
        if (!frame.IsIdentity) { a = frame.Point(a); b = frame.Point(b); c = frame.Point(c); }
        if (flip) (b, c) = (c, b);
        var cr = (b - a).Cross(c - a);
        if (cr.Dot(cr) > 1e-18) sink.Add(new(a, b, c));
    }

    internal static void TriangulateFace3D(IReadOnlyList<Vec3> outer, IReadOnlyList<IReadOnlyList<Vec3>>? holes, List<Triangle3> sink, Frame3 frame) {
        var cleaned = CleanLoop3D(outer);
        if (cleaned.Count < 3) return;
        bool flip = frame.Reflected, hasHoles = holes is { Count: > 0 };
        if (!hasHoles && cleaned.Count == 3) { EmitTri(sink, cleaned[0], cleaned[1], cleaned[2], frame, flip); return; }
        var normal = NewellNormal(cleaned);
        if (!hasHoles && cleaned.Count == 4 && normal.Dot(normal) > 1e-24) {
            var split13 = false;
            for (var i = 0; i < 4; i++)
                if ((cleaned[i] - cleaned[(i + 3) & 3]).Cross(cleaned[(i + 1) & 3] - cleaned[i]).Dot(normal) < 0) { split13 = (i & 1) == 1; break; }
            if (split13) { EmitTri(sink, cleaned[1], cleaned[2], cleaned[3], frame, flip); EmitTri(sink, cleaned[1], cleaned[3], cleaned[0], frame, flip); }
            else { EmitTri(sink, cleaned[0], cleaned[1], cleaned[2], frame, flip); EmitTri(sink, cleaned[0], cleaned[2], cleaned[3], frame, flip); }
            return;
        }
        double ax = Math.Abs(normal.X), ay = Math.Abs(normal.Y), az = Math.Abs(normal.Z);
        if (ax + ay + az < 1e-15) return;
        int drop = az >= ax && az >= ay ? 2 : ax >= ay ? 0 : 1;
        bool inv = drop == 2 ? normal.Z < 0 : drop == 0 ? normal.X < 0 : normal.Y < 0;
        Vec2 Proj(Vec3 p) => drop switch { 0 => inv ? new(p.Z, p.Y) : new(p.Y, p.Z), 1 => inv ? new(p.X, p.Z) : new(p.Z, p.X), _ => inv ? new(p.Y, p.X) : new(p.X, p.Y) };
        var o2 = cleaned.Select(Proj).ToList();
        var all3 = new List<Vec3>(cleaned);
        List<int> map; List<Vec2> poly;
        if (hasHoles) {
            var h2s = new List<(List<Vec2>, List<Vec3>)>(holes!.Count);
            foreach (var h in holes) {
                var ch = CleanLoop3D(h); if (ch.Count < 3) continue;
                var p2 = ch.Select(Proj).ToList(); if (SignedArea2D(p2) > 0) { p2.Reverse(); ch.Reverse(); }
                h2s.Add((p2, ch));
            }
            poly = BridgeHoles(o2, h2s, all3, out map);
        } else { poly = o2; map = Enumerable.Range(0, cleaned.Count).ToList(); }
        var tris = EarClip2D(poly);
        for (var i = 0; i + 2 < tris.Count; i += 3) EmitTri(sink, all3[map[tris[i]]], all3[map[tris[i + 1]]], all3[map[tris[i + 2]]], frame, flip);
    }

    internal static List<int> Triangulate2DWithHoles(IReadOnlyList<Vec2> outer, IReadOnlyList<IReadOnlyList<Vec2>>? holes, out List<Vec2> merged) {
        var o = CleanLoop2D(outer);
        if (o.Count < 3) { merged = []; return []; }
        if (SignedArea2D(o) < 0) o.Reverse();
        if (holes is not { Count: > 0 }) { merged = o; return EarClip2D(o); }
        var hList = new List<(List<Vec2>, List<Vec3>)>(holes.Count);
        foreach (var h in holes) { var ch = CleanLoop2D(h); if (ch.Count >= 3) { if (SignedArea2D(ch) > 0) ch.Reverse(); hList.Add((ch, [])); } }
        merged = BridgeHoles(o, hList, null, out _);
        return EarClip2D(merged);
    }

    private static List<Vec2> BridgeHoles(List<Vec2> outer2, List<(List<Vec2> P2, List<Vec3> P3)> holes, List<Vec3>? all3, out List<int> map) {
        var poly = new List<Vec2>(outer2);
        map = Enumerable.Range(0, outer2.Count).ToList();
        var ordered = holes.Select(h => {
            var maxI = 0; for (var i = 1; i < h.P2.Count; i++) if (h.P2[i].X > h.P2[maxI].X) maxI = i;
            return (h.P2, h.P3, MaxI: maxI, MaxX: h.P2[maxI].X);
        }).OrderByDescending(h => h.MaxX);
        foreach (var (h2, h3, maxI, _) in ordered) {
            var hBase = all3?.Count ?? 0; all3?.AddRange(h3);
            var bridge = FindBridgeVertex(poly, h2[maxI]);
            List<Vec2> np = new(poly.Count + h2.Count + 2); List<int> nm = new(map.Count + h2.Count + 2);
            for (var i = 0; i <= bridge; i++) { np.Add(poly[i]); nm.Add(map[i]); }
            for (var i = 0; i <= h2.Count; i++) { var hi = (maxI + i) % h2.Count; np.Add(h2[hi]); nm.Add(hBase + hi); }
            for (var i = bridge; i < poly.Count; i++) { np.Add(poly[i]); nm.Add(map[i]); }
            poly = np; map = nm;
        }
        return poly;
    }

    private static int FindBridgeVertex(List<Vec2> poly, Vec2 m) {
        int n = poly.Count, bestEdge = -1; double bestX = double.MaxValue; var hit = m;
        for (var i = 0; i < n; i++) {
            Vec2 a = poly[i], b = poly[(i + 1) % n];
            if ((a.Y > m.Y) == (b.Y > m.Y)) continue;
            var x = a.X + (m.Y - a.Y) / (b.Y - a.Y) * (b.X - a.X);
            if (x >= m.X - Eps && x < bestX) { bestX = x; bestEdge = i; hit = new(x, m.Y); }
        }
        if (bestEdge < 0) return Enumerable.Range(0, n).OrderBy(i => (poly[i] - m).LengthSq).First();
        var cand = poly[bestEdge].X >= poly[(bestEdge + 1) % n].X ? bestEdge : (bestEdge + 1) % n;
        var p = poly[cand];
        if ((p - hit).LengthSq <= 1e-18) return cand;
        int best = cand; double bestCos = double.MinValue, bestDist = (p - m).LengthSq;
        for (var i = 0; i < n; i++) {
            if (i == cand || poly[i].X < m.X - Eps || !PointInTri2D(poly[i], m, hit, p)) continue;
            var dv = poly[i] - m; var d2 = dv.LengthSq; if (d2 < 1e-24) continue;
            var cosA = dv.X / Math.Sqrt(d2);
            if (cosA > bestCos + 1e-12 || (Math.Abs(cosA - bestCos) <= 1e-12 && d2 < bestDist)) { bestCos = cosA; bestDist = d2; best = i; }
        }
        return best;
    }

    internal static List<int> EarClip2D(IReadOnlyList<Vec2> pts) {
        var n = pts.Count;
        var tris = new List<int>(Math.Max(0, (n - 2) * 3));
        if (n < 3) return tris;
        if (n == 3) { tris.Add(0); tris.Add(1); tris.Add(2); return tris; }
        var idx = Enumerable.Range(0, n).ToList();
        var ccw = SignedArea2D(pts) >= 0;
        int guard = n * n + 16, cur = 0;
        void AddT(int a, int b, int c) { tris.Add(a); tris.Add(ccw ? b : c); tris.Add(ccw ? c : b); }

        while (idx.Count > 3 && guard-- > 0) {
            int m = idx.Count; var clipped = false;
            for (var step = 0; step < m; step++) {
                int pos = (cur + step) % m, i0 = idx[(pos + m - 1) % m], i1 = idx[pos], i2 = idx[(pos + 1) % m];
                Vec2 a = pts[i0], b = pts[i1], c = pts[i2];
                var cross = (b - a).Cross(c - a);
                if (ccw ? cross <= 1e-12 : cross >= -1e-12) continue;
                var empty = true;
                for (var k = 0; k < m; k++) {
                    var ik = idx[k];
                    if (ik == i0 || ik == i1 || ik == i2) continue;
                    var p = pts[ik];
                    if ((p - a).LengthSq >= 1e-20 && (p - b).LengthSq >= 1e-20 && (p - c).LengthSq >= 1e-20 && PointInTri2D(p, a, b, c)) { empty = false; break; }
                }
                if (!empty) continue;
                AddT(i0, i1, i2); idx.RemoveAt(pos); cur = pos % idx.Count; clipped = true; break;
            }
            if (!clipped) {
                int bp = 0; double ba = double.MaxValue;
                for (var pos = 0; pos < m; pos++) {
                    var cr = Math.Abs((pts[idx[pos]] - pts[idx[(pos + m - 1) % m]]).Cross(pts[idx[(pos + 1) % m]] - pts[idx[(pos + m - 1) % m]]));
                    if (cr < ba) { ba = cr; bp = pos; }
                }
                int j0 = idx[(bp + m - 1) % m], j1 = idx[bp], j2 = idx[(bp + 1) % m];
                if (Math.Abs((pts[j1] - pts[j0]).Cross(pts[j2] - pts[j0])) > 1e-15) AddT(j0, j1, j2);
                idx.RemoveAt(bp); cur = bp % idx.Count;
            }
        }
        if (idx.Count == 3) AddT(idx[0], idx[1], idx[2]);
        return tris;
    }

    internal static bool PointInTri2D(Vec2 p, Vec2 a, Vec2 b, Vec2 c) {
        double d1 = (b - a).Cross(p - a), d2 = (c - b).Cross(p - b), d3 = (a - c).Cross(p - c);
        return !((d1 < -1e-12 || d2 < -1e-12 || d3 < -1e-12) && (d1 > 1e-12 || d2 > 1e-12 || d3 > 1e-12));
    }

    internal static bool PointInPoly2D(Vec2 p, IReadOnlyList<Vec2> poly) {
        var inside = false;
        for (int i = 0, j = poly.Count - 1; i < poly.Count; j = i++) {
            Vec2 a = poly[i], b = poly[j];
            if ((a.Y > p.Y) != (b.Y > p.Y) && p.X < (b.X - a.X) * (p.Y - a.Y) / (b.Y - a.Y) + a.X) inside = !inside;
        }
        return inside;
    }

    internal static List<Vec3> CleanLoop3D(IReadOnlyList<Vec3> loop) {
        var o = new List<Vec3>(loop.Count);
        foreach (var p in loop) if (o.Count == 0 || (p - o[^1]).Dot(p - o[^1]) >= 1e-18) o.Add(p);
        while (o.Count > 1 && (o[0] - o[^1]).Dot(o[0] - o[^1]) < 1e-18) o.RemoveAt(o.Count - 1);
        return o;
    }

    internal static List<Vec2> CleanLoop2D(IReadOnlyList<Vec2> loop) {
        var o = new List<Vec2>(loop.Count);
        foreach (var p in loop) if (o.Count == 0 || (p - o[^1]).LengthSq >= 1e-18) o.Add(p);
        while (o.Count > 1 && (o[0] - o[^1]).LengthSq < 1e-18) o.RemoveAt(o.Count - 1);
        return o;
    }

    /// <summary>Splits triangles by plane <c>dot(P - origin, normal) >= 0</c>, collecting optional negative side and cut edges.</summary>
    internal static void SplitByPlane(List<Triangle3> input, Vec3 origin, Vec3 n, List<Triangle3> pos, List<Triangle3>? neg, List<(Vec3 A, Vec3 B)>? cuts) {
        static Vec3 Cut(Vec3 a, double da, Vec3 b, double db) => a + (b - a) * (da / (da - db));
        foreach (var tri in input) {
            double da = (tri.A - origin).Dot(n), db = (tri.B - origin).Dot(n), dc = (tri.C - origin).Dot(n);
            bool pa = da >= -Eps, pb = db >= -Eps, pc = dc >= -Eps;
            var k = (pa ? 1 : 0) + (pb ? 1 : 0) + (pc ? 1 : 0);
            if (k == 3) { pos.Add(tri); continue; }
            if (k == 0) { neg?.Add(tri); continue; }
            var rot = k == 1 ? (pa ? 0 : pb ? 1 : 2) : (!pc ? 0 : !pa ? 1 : 2);
            (Vec3 v0, Vec3 v1, Vec3 v2, double d0, double d1, double d2) = rot switch {
                0 => (tri.A, tri.B, tri.C, da, db, dc), 1 => (tri.B, tri.C, tri.A, db, dc, da), _ => (tri.C, tri.A, tri.B, dc, da, db)
            };
            if (k == 1) {
                Vec3 q1 = Cut(v0, d0, v1, d1), q2 = Cut(v0, d0, v2, d2);
                pos.Add(new(v0, q1, q2));
                if (neg is not null) { neg.Add(new(q1, v1, v2)); neg.Add(new(q1, v2, q2)); }
                if (cuts is not null && (q1 - q2).Dot(q1 - q2) > 1e-16) cuts.Add((q1, q2));
            } else {
                Vec3 q1 = Cut(v1, d1, v2, d2), q0 = Cut(v0, d0, v2, d2);
                pos.Add(new(v0, v1, q1)); pos.Add(new(v0, q1, q0)); neg?.Add(new(q1, v2, q0));
                if (cuts is not null && (q1 - q0).Dot(q1 - q0) > 1e-16) cuts.Add((q1, q0));
            }
        }
    }

    internal static List<Triangle3> ClipMeshByHalfSpace(List<Triangle3> input, Vec3 planeOrigin, Vec3 keepNormal) {
        var nLen = keepNormal.Length;
        if (nLen < 1e-12 || input.Count == 0) return input;
        var n = keepNormal * (1.0 / nLen);
        List<Triangle3> output = new(input.Count); List<(Vec3 A, Vec3 B)> cuts = [];
        SplitByPlane(input, planeOrigin, n, output, null, cuts);
        if (cuts.Count >= 3) CapCutPlane(cuts, planeOrigin, n, output);
        return output;
    }

    private static void CapCutPlane(List<(Vec3 A, Vec3 B)> edges, Vec3 origin, Vec3 keepNormal, List<Triangle3> output) {
        var capNormal = keepNormal * -1.0;
        var u = (Math.Abs(capNormal.X) < 0.9 ? Vec3.UnitX : Vec3.UnitY).Cross(capNormal).Normalized();
        var v = capNormal.Cross(u);
        Vec2 To2(Vec3 p) { var d = p - origin; return new(d.Dot(u), d.Dot(v)); }
        Vec3 To3(Vec2 p) => origin + u * p.X + v * p.Y;

        var used = new bool[edges.Count];
        var loops = new List<List<Vec2>>();
        for (var s = 0; s < edges.Count; s++) {
            if (used[s]) continue;
            used[s] = true;
            var loop = new List<Vec2> { To2(edges[s].A) };
            Vec3 cur = edges[s].B, first = edges[s].A;
            for (var it = 0; it < edges.Count && (cur - first).Dot(cur - first) > 1e-10; it++) {
                int best = -1; double bestD = 1e-6;
                for (var j = 0; j < edges.Count; j++) { if (!used[j]) { var d = (edges[j].A - cur).Dot(edges[j].A - cur); if (d < bestD) { bestD = d; best = j; } } }
                if (best < 0) { loop.Add(To2(cur)); break; }
                used[best] = true; loop.Add(To2(edges[best].A)); cur = edges[best].B;
            }
            var clean = CleanLoop2D(loop); if (clean.Count >= 3) loops.Add(clean);
        }
        var areas = loops.Select(SignedArea2D).ToArray();
        List<(List<Vec2> Loop, List<IReadOnlyList<Vec2>> Holes)> outers = []; List<List<Vec2>> holeLoops = [];
        for (var i = 0; i < loops.Count; i++) {
            var depth = 0;
            for (var j = 0; j < loops.Count; j++) if (i != j && Math.Abs(areas[j]) > Math.Abs(areas[i]) && PointInPoly2D(loops[i][0], loops[j])) depth++;
            if ((depth & 1) == 0) outers.Add((loops[i], [])); else holeLoops.Add(loops[i]);
        }
        foreach (var h in holeLoops) foreach (var o in outers) if (PointInPoly2D(h[0], o.Loop)) { o.Holes.Add(h); break; }
        foreach (var (outer, holes) in outers) {
            var idx = Triangulate2DWithHoles(outer, holes.Count > 0 ? holes : null, out var pts);
            for (var i = 0; i + 2 < idx.Count; i += 3) {
                Vec3 a = To3(pts[idx[i]]), b = To3(pts[idx[i + 1]]), c = To3(pts[idx[i + 2]]);
                if ((b - a).Cross(c - a).Dot(capNormal) < 0) (b, c) = (c, b);
                output.Add(new(a, b, c));
            }
        }
    }
}