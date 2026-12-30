using System.Numerics;

namespace Pe.Space;

/// <summary>Bounding volume hierarchy over triangles supporting closest-box and raycast spatial queries.</summary>
/// <finds>bvh, spatial index, triangle tree, raycast tree</finds>
/// <example>Bvh&lt;Triangle3&gt;.Build(triangles)</example>
/// <stability>stable</stability>
public sealed class Bvh<T> where T : struct, ITriangle {
    private struct Node {
        public double MinX, MinY, MinZ, MaxX, MaxY, MaxZ;
        public int Start;
        public int Count;
    }

    private const int LeafMax = 8;
    private const int Bins = 16;
    private const int SahDepth = 32;
    private const int StackSlots = 64;
    private const int ParallelMin = 16_384;

    private readonly T[] _tris;
    private readonly T[] _leafTris;
    private readonly int[] _leafIds;
    private readonly Node[] _nodes;
    private readonly int _used;
    private readonly int _depth;

    private Bvh(T[] tris, T[] leafTris, int[] leafIds, Node[] nodes, int used, int depth) {
        this._tris = tris;
        this._leafTris = leafTris;
        this._leafIds = leafIds;
        this._nodes = nodes;
        this._used = used;
        this._depth = depth;
    }

    /// <summary>Builds a bounding volume hierarchy over the given triangle array.</summary>
    /// <finds>build bvh, index triangles, spatial tree</finds>
    /// <example>Bvh&lt;Triangle3&gt;.Build(triangles)</example>
    /// <stability>stable</stability>
    public static Bvh<T> Build(T[] tris) {
        var n = tris.Length;
        if (n == 0) return new Bvh<T>(tris, [], [], [], 0, 0);

        var b = new double[n * 6];
        var c = new double[n * 3];
        var ids = new int[n];
        for (var i = 0; i < n; i++) {
            var t = tris[i].AsTriangle();
            var o = i * 6;
            b[o] = Math.Min(t.A.X, Math.Min(t.B.X, t.C.X));
            b[o + 1] = Math.Min(t.A.Y, Math.Min(t.B.Y, t.C.Y));
            b[o + 2] = Math.Min(t.A.Z, Math.Min(t.B.Z, t.C.Z));
            b[o + 3] = Math.Max(t.A.X, Math.Max(t.B.X, t.C.X));
            b[o + 4] = Math.Max(t.A.Y, Math.Max(t.B.Y, t.C.Y));
            b[o + 5] = Math.Max(t.A.Z, Math.Max(t.B.Z, t.C.Z));
            var m = t.Centroid;
            c[i * 3] = m.X;
            c[(i * 3) + 1] = m.Y;
            c[(i * 3) + 2] = m.Z;
            ids[i] = i;
        }

        var builder = new Builder(b, c, ids);
        var root = new NodeList(Math.Max(16, n / 2));
        var depth = builder.Split(root, 0, n, 0);

        var leafTris = new T[n];
        for (var k = 0; k < n; k++) leafTris[k] = tris[ids[k]];
        return new Bvh<T>(tris, leafTris, ids, root.Items, root.Count, depth);
    }

    private sealed class NodeList(int capacity) {
        public Node[] Items = new Node[capacity];
        public int Count;

        public int Add() {
            if (this.Count == this.Items.Length) Array.Resize(ref this.Items, this.Items.Length * 2);
            return this.Count++;
        }

        public void Splice(NodeList sub) {
            var offset = this.Count;
            if (offset + sub.Count > this.Items.Length)
                Array.Resize(ref this.Items, Math.Max(this.Items.Length * 2, offset + sub.Count));
            Array.Copy(sub.Items, 0, this.Items, offset, sub.Count);
            for (var i = offset; i < offset + sub.Count; i++)
                if (this.Items[i].Count <= 0) this.Items[i].Count -= offset;
            this.Count += sub.Count;
        }
    }

    private sealed class Builder(double[] bounds, double[] centroids, int[] ids) {
        private readonly int[] _binCount = new int[Bins];
        private readonly double[] _binBox = new double[Bins * 6];
        private readonly double[] _rightArea = new double[Bins];

        private Builder Fork() => new(bounds, centroids, ids);

        public int Split(NodeList list, int start, int count, int depth) {
            var self = list.Add();
            double mnx = double.MaxValue, mny = double.MaxValue, mnz = double.MaxValue;
            double mxx = double.MinValue, mxy = double.MinValue, mxz = double.MinValue;
            double cnx = double.MaxValue, cny = double.MaxValue, cnz = double.MaxValue;
            double cxx = double.MinValue, cxy = double.MinValue, cxz = double.MinValue;
            for (var k = start; k < start + count; k++) {
                var i = ids[k];
                var o = i * 6;
                mnx = Math.Min(mnx, bounds[o]); mny = Math.Min(mny, bounds[o + 1]); mnz = Math.Min(mnz, bounds[o + 2]);
                mxx = Math.Max(mxx, bounds[o + 3]); mxy = Math.Max(mxy, bounds[o + 4]); mxz = Math.Max(mxz, bounds[o + 5]);
                var p = i * 3;
                cnx = Math.Min(cnx, centroids[p]); cny = Math.Min(cny, centroids[p + 1]); cnz = Math.Min(cnz, centroids[p + 2]);
                cxx = Math.Max(cxx, centroids[p]); cxy = Math.Max(cxy, centroids[p + 1]); cxz = Math.Max(cxz, centroids[p + 2]);
            }

            list.Items[self] = new Node {
                MinX = mnx, MinY = mny, MinZ = mnz,
                MaxX = mxx, MaxY = mxy, MaxZ = mxz,
                Start = start,
                Count = count,
            };
            if (count <= LeafMax) return depth;

            double dx = cxx - cnx, dy = cxy - cny, dz = cxz - cnz;
            var half = depth < SahDepth ? this.SahPartition(start, count, cnx, cny, cnz, dx, dy, dz) : -1;
            if (half <= 0 || half >= count) {
                var axis = dx >= dy && dx >= dz ? 0 : dy >= dz ? 1 : 2;
                half = count / 2;
                this.Select(start, start + count - 1, start + half, axis);
            }

            int leftDepth, rightDepth, right;
            if (count >= ParallelMin) {
                var l = new NodeList(Math.Max(16, half / 2));
                var r = new NodeList(Math.Max(16, (count - half) / 2));
                var other = this.Fork();
                leftDepth = rightDepth = 0;
                Parallel.Invoke(
                    () => leftDepth = this.Split(l, start, half, depth + 1),
                    () => rightDepth = other.Split(r, start + half, count - half, depth + 1));
                list.Splice(l);
                right = list.Count;
                list.Splice(r);
            } else {
                leftDepth = this.Split(list, start, half, depth + 1);
                right = list.Count;
                rightDepth = this.Split(list, start + half, count - half, depth + 1);
            }

            list.Items[self].Count = -right;
            return Math.Max(leftDepth, rightDepth);
        }

        private static int Bin(double value, double min, double scale) {
            var bin = (int)((value - min) * scale);
            return bin < 0 ? 0 : bin >= Bins ? Bins - 1 : bin;
        }

        private int SahPartition(int start, int count, double cnx, double cny, double cnz, double dx, double dy, double dz) {
            var axis = dx >= dy && dx >= dz ? 0 : dy >= dz ? 1 : 2;
            var extent = axis == 0 ? dx : axis == 1 ? dy : dz;
            if (!(extent > 0)) return -1;
            var min = axis == 0 ? cnx : axis == 1 ? cny : cnz;
            var scale = Bins / extent;

            Array.Clear(this._binCount, 0, Bins);
            for (var o = 0; o < Bins * 6; o += 6) {
                this._binBox[o] = this._binBox[o + 1] = this._binBox[o + 2] = double.MaxValue;
                this._binBox[o + 3] = this._binBox[o + 4] = this._binBox[o + 5] = double.MinValue;
            }

            for (var k = start; k < start + count; k++) {
                var i = ids[k];
                var bo = i * 6;
                var bin = Bin(centroids[(i * 3) + axis], min, scale);
                this._binCount[bin]++;
                var o = bin * 6;
                if (bounds[bo] < this._binBox[o]) this._binBox[o] = bounds[bo];
                if (bounds[bo + 1] < this._binBox[o + 1]) this._binBox[o + 1] = bounds[bo + 1];
                if (bounds[bo + 2] < this._binBox[o + 2]) this._binBox[o + 2] = bounds[bo + 2];
                if (bounds[bo + 3] > this._binBox[o + 3]) this._binBox[o + 3] = bounds[bo + 3];
                if (bounds[bo + 4] > this._binBox[o + 4]) this._binBox[o + 4] = bounds[bo + 4];
                if (bounds[bo + 5] > this._binBox[o + 5]) this._binBox[o + 5] = bounds[bo + 5];
            }

            double rx0 = double.MaxValue, ry0 = double.MaxValue, rz0 = double.MaxValue;
            double rx1 = double.MinValue, ry1 = double.MinValue, rz1 = double.MinValue;
            for (var s = Bins - 1; s > 0; s--) {
                var o = s * 6;
                if (this._binCount[s] > 0) {
                    rx0 = Math.Min(rx0, this._binBox[o]); ry0 = Math.Min(ry0, this._binBox[o + 1]); rz0 = Math.Min(rz0, this._binBox[o + 2]);
                    rx1 = Math.Max(rx1, this._binBox[o + 3]); ry1 = Math.Max(ry1, this._binBox[o + 4]); rz1 = Math.Max(rz1, this._binBox[o + 5]);
                }
                this._rightArea[s] = HalfArea(rx0, ry0, rz0, rx1, ry1, rz1);
            }

            double lx0 = double.MaxValue, ly0 = double.MaxValue, lz0 = double.MaxValue;
            double lx1 = double.MinValue, ly1 = double.MinValue, lz1 = double.MinValue;
            var bestCost = double.MaxValue;
            var bestSplit = -1;
            var leftCount = 0;
            for (var s = 1; s < Bins; s++) {
                var o = (s - 1) * 6;
                if (this._binCount[s - 1] > 0) {
                    leftCount += this._binCount[s - 1];
                    lx0 = Math.Min(lx0, this._binBox[o]); ly0 = Math.Min(ly0, this._binBox[o + 1]); lz0 = Math.Min(lz0, this._binBox[o + 2]);
                    lx1 = Math.Max(lx1, this._binBox[o + 3]); ly1 = Math.Max(ly1, this._binBox[o + 4]); lz1 = Math.Max(lz1, this._binBox[o + 5]);
                }
                var rightCount = count - leftCount;
                if (leftCount == 0 || rightCount == 0) continue;
                var cost = (leftCount * HalfArea(lx0, ly0, lz0, lx1, ly1, lz1)) + (rightCount * this._rightArea[s]);
                if (cost < bestCost) {
                    bestCost = cost;
                    bestSplit = s;
                }
            }

            if (bestSplit < 0) return -1;

            int lo = start, hi = start + count - 1;
            while (lo <= hi) {
                if (Bin(centroids[(ids[lo] * 3) + axis], min, scale) < bestSplit) { lo++; continue; }
                (ids[lo], ids[hi]) = (ids[hi], ids[lo]);
                hi--;
            }

            return lo - start;
        }

        private static double HalfArea(double x0, double y0, double z0, double x1, double y1, double z1) {
            if (x1 < x0) return 0;
            double ex = x1 - x0, ey = y1 - y0, ez = z1 - z0;
            return (ex * ey) + (ey * ez) + (ez * ex);
        }

        private void Select(int lo, int hi, int nth, int axis) {
            while (hi > lo) {
                var mid = lo + ((hi - lo) / 2);
                double a = this.Key(lo, axis), b = this.Key(mid, axis), c = this.Key(hi, axis);
                var pivot = a < b ? (b < c ? b : a < c ? c : a) : (a < c ? a : b < c ? c : b);
                int i = lo, j = hi;
                while (i <= j) {
                    while (this.Key(i, axis) < pivot) i++;
                    while (this.Key(j, axis) > pivot) j--;
                    if (i > j) break;
                    (ids[i], ids[j]) = (ids[j], ids[i]);
                    i++;
                    j--;
                }
                if (nth <= j) hi = j;
                else if (nth >= i) lo = i;
                else return;
            }
        }

        private double Key(int k, int axis) => centroids[(ids[k] * 3) + axis];
    }

    public int ClosestToSegment(
        Vec3 p0,
        Vec3 p1,
        double radius,
        Func<int, bool>? acceptPrim,
        out double distance,
        out Vec3 closest,
        out int examined
    ) {
        distance = radius;
        closest = p0;
        examined = 0;
        var best = -1;
        if (this._used == 0) return -1;

        double sx0 = Math.Min(p0.X, p1.X), sy0 = Math.Min(p0.Y, p1.Y), sz0 = Math.Min(p0.Z, p1.Z);
        double sx1 = Math.Max(p0.X, p1.X), sy1 = Math.Max(p0.Y, p1.Y), sz1 = Math.Max(p0.Z, p1.Z);

        Span<int> stack = this._depth < StackSlots - 1 ? stackalloc int[StackSlots] : new int[this._depth + 2];
        var pending = 0;
        stack[pending++] = 0;
        while (pending > 0) {
            var i = stack[--pending];
            ref var node = ref this._nodes[i];
            var r = distance;
            if (node.MaxX < sx0 - r || node.MinX > sx1 + r
                || node.MaxY < sy0 - r || node.MinY > sy1 + r
                || node.MaxZ < sz0 - r || node.MinZ > sz1 + r) continue;

            if (node.Count > 0) {
                for (var k = node.Start; k < node.Start + node.Count; k++) {
                    var t = this._leafTris[k].AsTriangle();
                    if (acceptPrim is not null && !acceptPrim(t.Prim)) continue;
                    examined++;
                    var dist = Geom.SegmentTriangle(p0, p1, t, out var cp);
                    if (dist >= distance) continue;
                    distance = dist;
                    closest = cp;
                    best = this._leafIds[k];
                }

                continue;
            }

            this.PushNearFirst(stack, ref pending, i, sx0, sy0, sz0, sx1, sy1, sz1);
        }

        if (best < 0) distance = radius;
        return best;
    }

    public int ClosestToBox(
        in Obb box,
        double cap,
        Func<int, bool>? acceptPrim,
        out double distance,
        out Vec3 closest,
        out int examined
    ) {
        distance = cap;
        closest = box.Centre;
        examined = 0;
        var best = -1;
        if (this._used == 0) return -1;

        var wb = box.WorldBounds();
        Span<int> stack = this._depth < StackSlots - 1 ? stackalloc int[StackSlots] : new int[this._depth + 2];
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
                for (var k = node.Start; k < node.Start + node.Count; k++) {
                    var t = this._leafTris[k].AsTriangle();
                    if (acceptPrim is not null && !acceptPrim(t.Prim)) continue;
                    examined++;
                    var d = Geom.BoxTriangle(box, t, distance, out var cp);
                    if (d >= distance) continue;
                    distance = d;
                    closest = cp;
                    best = this._leafIds[k];
                }

                continue;
            }

            this.PushNearFirst(stack, ref pending, i, wb.MinX, wb.MinY, wb.MinZ, wb.MaxX, wb.MaxY, wb.MaxZ);
        }

        if (best < 0) distance = cap;
        return best;
    }

    private void PushNearFirst(Span<int> stack, ref int pending, int i,
        double qx0, double qy0, double qz0, double qx1, double qy1, double qz1) {
        var left = i + 1;
        var right = -this._nodes[i].Count;
        if (this.Gap2(left, qx0, qy0, qz0, qx1, qy1, qz1) <= this.Gap2(right, qx0, qy0, qz0, qx1, qy1, qz1)) {
            stack[pending++] = right;
            stack[pending++] = left;
        } else {
            stack[pending++] = left;
            stack[pending++] = right;
        }
    }

    private double Gap2(int i, double qx0, double qy0, double qz0, double qx1, double qy1, double qz1) {
        ref var n = ref this._nodes[i];
        var gx = Math.Max(0, Math.Max(n.MinX - qx1, qx0 - n.MaxX));
        var gy = Math.Max(0, Math.Max(n.MinY - qy1, qy0 - n.MaxY));
        var gz = Math.Max(0, Math.Max(n.MinZ - qz1, qz0 - n.MaxZ));
        return (gx * gx) + (gy * gy) + (gz * gz);
    }

    public bool FirstHitAlongRay(
        Vec3 origin,
        Vec3 direction,
        double maxDistance,
        Func<Triangle3, bool>? wants,
        out double distance,
        out int triangle
    ) {
        distance = double.PositiveInfinity;
        triangle = -1;
        if (this._used == 0) return false;

        var len = direction.Length;
        if (len < 1e-12 || maxDistance <= 0) return false;
        var unit = direction.Normalized();
        var end = new Vec3(
            origin.X + (unit.X * maxDistance),
            origin.Y + (unit.Y * maxDistance),
            origin.Z + (unit.Z * maxDistance));

        double sx0 = Math.Min(origin.X, end.X), sy0 = Math.Min(origin.Y, end.Y), sz0 = Math.Min(origin.Z, end.Z);
        double sx1 = Math.Max(origin.X, end.X), sy1 = Math.Max(origin.Y, end.Y), sz1 = Math.Max(origin.Z, end.Z);
        double ix = unit.X != 0 ? 1 / unit.X : double.PositiveInfinity;
        double iy = unit.Y != 0 ? 1 / unit.Y : double.PositiveInfinity;
        double iz = unit.Z != 0 ? 1 / unit.Z : double.PositiveInfinity;

        var best = double.PositiveInfinity;
        Span<int> stack = this._depth < StackSlots - 1 ? stackalloc int[StackSlots] : new int[this._depth + 2];
        var pending = 0;
        stack[pending++] = 0;
        while (pending > 0) {
            var i = stack[--pending];
            ref var node = ref this._nodes[i];
            if (node.MaxX < sx0 || node.MinX > sx1
                || node.MaxY < sy0 || node.MinY > sy1
                || node.MaxZ < sz0 || node.MinZ > sz1) continue;
            if (best < double.PositiveInfinity && this.Entry(i, origin, ix, iy, iz) > best + (1e-9 * (1 + best))) continue;

            if (node.Count > 0) {
                for (var k = node.Start; k < node.Start + node.Count; k++) {
                    var t = this._leafTris[k].AsTriangle();
                    if (wants is not null && !wants(t)) continue;
                    if (!Geom.Pierces(origin, end, t, out var s, out _)) continue;
                    var d = s * maxDistance;
                    if (d >= best) continue;
                    best = d;
                    triangle = this._leafIds[k];
                }

                continue;
            }

            var left = i + 1;
            var right = -node.Count;
            if (this.Entry(left, origin, ix, iy, iz) <= this.Entry(right, origin, ix, iy, iz)) {
                stack[pending++] = right;
                stack[pending++] = left;
            } else {
                stack[pending++] = left;
                stack[pending++] = right;
            }
        }

        if (triangle < 0) return false;
        distance = best;
        return true;
    }

    private double Entry(int i, Vec3 o, double ix, double iy, double iz) {
        ref var n = ref this._nodes[i];
        var t = 0.0;
        if (!double.IsInfinity(ix)) t = Math.Max(t, Math.Min((n.MinX - o.X) * ix, (n.MaxX - o.X) * ix));
        if (!double.IsInfinity(iy)) t = Math.Max(t, Math.Min((n.MinY - o.Y) * iy, (n.MaxY - o.Y) * iy));
        if (!double.IsInfinity(iz)) t = Math.Max(t, Math.Min((n.MinZ - o.Z) * iz, (n.MaxZ - o.Z) * iz));
        return t;
    }

    public Triangle3 Triangle(int i) => this._tris[i].AsTriangle();

    public bool WithinPackedTriangle(Vector3 a, Vector3 b, Vector3 c, double radius) {
        var centre = (a + b + c) / 3f;
        var reach = Math.Max(Vector3.Distance(centre, a), Math.Max(Vector3.Distance(centre, b), Vector3.Distance(centre, c)));
        var cap = radius + reach + Math.Max(1, Math.Max(Math.Abs(centre.X), Math.Max(Math.Abs(centre.Y), Math.Abs(centre.Z)))) * Math.Pow(2, -21);
        var box = Aabb.Empty.Include(centre);
        Span<int> stack = this._depth < StackSlots - 1 ? stackalloc int[StackSlots] : new int[this._depth + 2];
        var pending = 0;
        if (this._used > 0) stack[pending++] = 0;
        while (pending > 0) {
            var i = stack[--pending];
            ref var node = ref this._nodes[i];
            if (box.DistanceSquared(new Aabb(node.MinX, node.MinY, node.MinZ, node.MaxX, node.MaxY, node.MaxZ)) > cap * cap) continue;
            if (node.Count <= 0) { stack[pending++] = i + 1; stack[pending++] = -node.Count; continue; }
            for (var k = node.Start; k < node.Start + node.Count; k++) {
                var other = this._leafTris[k].AsTriangle();
                if (Geom.PointTriangle(Vec3.Of(centre), other) <= cap) return true;
            }
        }
        return false;
    }


    public List<BvhNode> Walk(int maxDepth) {
        if (maxDepth < 0) throw new ArgumentOutOfRangeException(nameof(maxDepth));
        var nodes = new List<BvhNode>();
        if (this._used == 0) return nodes;
        _ = Visit(0, 0);
        return nodes;

        int Visit(int i, int depth) {
            var node = this._nodes[i];
            var triangles = node.Count > 0 ? node.Count : Visit(i + 1, depth + 1) + Visit(-node.Count, depth + 1);
            if (depth <= maxDepth)
                nodes.Add(new BvhNode(i, depth, node.Count > 0, triangles,
                    [(float)node.MinX, (float)node.MinY, (float)node.MinZ, (float)node.MaxX, (float)node.MaxY, (float)node.MaxZ]));
            return triangles;
        }
    }
}
