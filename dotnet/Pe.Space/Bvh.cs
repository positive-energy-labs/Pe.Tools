using System.Numerics;

namespace Pe.Space;

/// <summary>
///     Flat binary tree over one partition's triangles. Median split on the centroid of the widest
///     axis, up to 8 triangles per leaf. The caller owns the triangle array and must keep it
///     unchanged for the lifetime of the index.
/// </summary>
public sealed class Bvh<T> where T : struct, ITriangle {
    /// <summary>
    ///     Double bounds retain the input precision. <c>Count</c> above zero
    ///     means a leaf of that many entries at <c>Start</c>; otherwise the right child sits at
    ///     <c>-Count</c> and the left child is the next node.
    /// </summary>
    private struct Node {
        public double MinX, MinY, MinZ, MaxX, MaxY, MaxZ;
        public int Start;
        public int Count;
    }

    private const int LeafMax = 8;

    private readonly T[] _tris;
    private readonly int[] _order;
    private readonly Node[] _nodes;
    private readonly int _used;

    private Bvh(T[] tris, int[] order, Node[] nodes, int used) {
        this._tris = tris;
        this._order = order;
        this._nodes = nodes;
        this._used = used;
    }

    public static Bvh<T> Build(T[] tris) {
        var n = tris.Length;
        var order = new int[n];
        for (var i = 0; i < n; i++) order[i] = i;
        if (n == 0) return new Bvh<T>(tris, order, [], 0);

        var centroids = new Vec3[n];
        for (var i = 0; i < n; i++) centroids[i] = tris[i].AsTriangle().Centroid;

        // A median split only recurses above LeafMax, so every leaf holds at least LeafMax/2
        // triangles: leaves <= n/4 and total nodes <= n/2. Sized exactly, never resized.
        var nodes = new Node[(n / 2) + 1];
        var used = 0;
        Split(tris, centroids, order, 0, n, nodes, ref used);
        return new Bvh<T>(tris, order, nodes, used);
    }

    private static int Split(
        T[] tris,
        Vec3[] centroids,
        int[] order,
        int start,
        int count,
        Node[] nodes,
        ref int used
    ) {
        var self = used++;

        var mn = new Vec3(double.MaxValue, double.MaxValue, double.MaxValue);
        var mx = new Vec3(double.MinValue, double.MinValue, double.MinValue);
        for (var i = start; i < start + count; i++) {
            var t = tris[order[i]].AsTriangle();
            mn = Vec3.Min(mn, Vec3.Min(t.A, Vec3.Min(t.B, t.C)));
            mx = Vec3.Max(mx, Vec3.Max(t.A, Vec3.Max(t.B, t.C)));
        }

        nodes[self] = new Node {
            MinX = mn.X, MinY = mn.Y, MinZ = mn.Z,
            MaxX = mx.X, MaxY = mx.Y, MaxZ = mx.Z,
            Start = start,
            Count = count,
        };
        if (count <= LeafMax) return self;

        // Widest centroid axis, median split. Degenerate spreads fall back to a positional half.
        var cmn = new Vec3(double.MaxValue, double.MaxValue, double.MaxValue);
        var cmx = new Vec3(double.MinValue, double.MinValue, double.MinValue);
        for (var i = start; i < start + count; i++) {
            cmn = Vec3.Min(cmn, centroids[order[i]]);
            cmx = Vec3.Max(cmx, centroids[order[i]]);
        }

        var d = cmx - cmn;
        var axis = d.X >= d.Y && d.X >= d.Z ? 0 : d.Y >= d.Z ? 1 : 2;

        var slice = new int[count];
        Array.Copy(order, start, slice, 0, count);
        var keys = new double[count];
        for (var i = 0; i < count; i++) {
            var c = centroids[slice[i]];
            keys[i] = axis == 0 ? c.X : axis == 1 ? c.Y : c.Z;
        }

        Array.Sort(keys, slice);
        Array.Copy(slice, 0, order, start, count);

        var half = count / 2;
        _ = Split(tris, centroids, order, start, half, nodes, ref used);
        var right = Split(tris, centroids, order, start + half, count - half, nodes, ref used);
        // A right child is never the root and never the node after its parent, so -right is always
        // at most -2 and can never be mistaken for a leaf count.
        nodes[self].Count = -right;
        return self;
    }

    /// <summary>
    ///     Nearest triangle to the segment p0..p1 whose distance is under <paramref name="radius" />.
    ///     Returns -1 when nothing is inside the radius. Distances are exact segment-to-triangle,
    ///     computed in double. acceptPrim gates on the PrimRow index; filtering
    ///     there rather than after the answer is what keeps a filtered-out nearest element from
    ///     turning into a false CLEAR.
    /// </summary>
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

        var stack = new Stack<int>();
        stack.Push(0);
        while (stack.Count > 0) {
            var i = stack.Pop();
            ref var node = ref this._nodes[i];
            var r = distance;
            if (node.MaxX < sx0 - r || node.MinX > sx1 + r
                || node.MaxY < sy0 - r || node.MinY > sy1 + r
                || node.MaxZ < sz0 - r || node.MinZ > sz1 + r) continue;

            if (node.Count > 0) {
                for (var k = node.Start; k < node.Start + node.Count; k++) {
                    var ti = this._order[k];
                    var t = this._tris[ti].AsTriangle();
                    if (acceptPrim is not null && !acceptPrim(t.Prim)) continue;
                    examined++;
                    var dist = Geom.SegmentTriangle(p0, p1, t, out var cp);
                    if (dist >= distance) continue;
                    distance = dist;
                    closest = cp;
                    best = ti;
                }

                continue;
            }

            stack.Push(i + 1);
            stack.Push(-node.Count);
        }

        if (best < 0) distance = radius;
        return best;
    }

    /// <summary>
    ///     Nearest triangle to an oriented box, by signed box distance, under
    ///     <paramref name="cap" />. Returns -1 when nothing is closer than the cap.
    ///     Nodes are pruned against the box's world bounds grown by the best distance so far, which
    ///     is valid because the world AABB contains the box: a triangle within d of the box is
    ///     within d of its AABB. Once the best is negative the growth is zero and only nodes that
    ///     actually overlap the box survive.
    /// </summary>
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
        var stack = new Stack<int>();
        stack.Push(0);
        while (stack.Count > 0) {
            var i = stack.Pop();
            ref var node = ref this._nodes[i];
            var grow = Math.Max(distance, 0.0);
            if (node.MaxX < wb.MinX - grow || node.MinX > wb.MaxX + grow
                || node.MaxY < wb.MinY - grow || node.MinY > wb.MaxY + grow
                || node.MaxZ < wb.MinZ - grow || node.MinZ > wb.MaxZ + grow) continue;

            if (node.Count > 0) {
                for (var k = node.Start; k < node.Start + node.Count; k++) {
                    var ti = this._order[k];
                    var t = this._tris[ti].AsTriangle();
                    if (acceptPrim is not null && !acceptPrim(t.Prim)) continue;
                    examined++;
                    var d = Geom.BoxTriangle(box, t, distance, out var cp);
                    if (d >= distance) continue;
                    distance = d;
                    closest = cp;
                    best = ti;
                }

                continue;
            }

            stack.Push(i + 1);
            stack.Push(-node.Count);
        }

        if (best < 0) distance = cap;
        return best;
    }

    /// <summary>
    ///     The first triangle a ray meets, exactly. Moller-Trumbore per candidate through the same
    ///     routine SegmentTriangle's pierce case uses, so nothing new is trusted here.
    ///     <paramref name="direction" /> need not be a unit vector; <paramref name="distance" /> comes
    ///     back in feet along it. False when nothing is hit inside maxDistance.
    ///     ponytail: nodes are pruned against the whole ray segment's bounds, not shortened as the
    ///     best hit comes in. A headroom probe is a 200 ft segment through one storey, so the tree
    ///     already rejects almost everything; shorten it when a probe gets asked a thousand times.
    /// </summary>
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

        var best = double.PositiveInfinity;
        var stack = new Stack<int>();
        stack.Push(0);
        while (stack.Count > 0) {
            var i = stack.Pop();
            ref var node = ref this._nodes[i];
            if (node.MaxX < sx0 || node.MinX > sx1
                || node.MaxY < sy0 || node.MinY > sy1
                || node.MaxZ < sz0 || node.MinZ > sz1) continue;

            if (node.Count > 0) {
                for (var k = node.Start; k < node.Start + node.Count; k++) {
                    var ti = this._order[k];
                    var t = this._tris[ti].AsTriangle();
                    if (wants is not null && !wants(t)) continue;
                    if (!Geom.Pierces(origin, end, t, out var s, out _)) continue;
                    var d = s * maxDistance;
                    if (d >= best) continue;
                    best = d;
                    triangle = ti;
                }

                continue;
            }

            stack.Push(i + 1);
            stack.Push(-node.Count);
        }

        if (triangle < 0) return false;
        distance = best;
        return true;
    }

    public Triangle3 Triangle(int i) => this._tris[i].AsTriangle();

    /// <summary>Scene context keeps its float centroid and rounding allowance. The centroid ball encloses the whole
    /// candidate triangle, so a crossing interior cannot be lost. Retained geometry can extend
    /// at most radius + twice that triangle's centroid radius from the exact focus surface.</summary>
    public bool WithinPackedTriangle(Vector3 a, Vector3 b, Vector3 c, double radius) {
        var centre = (a + b + c) / 3f;
        var reach = Math.Max(Vector3.Distance(centre, a), Math.Max(Vector3.Distance(centre, b), Vector3.Distance(centre, c)));
        // Float input rounding can only broaden this gate, never reject boundary contact.
        var cap = radius + reach + Math.Max(1, Math.Max(Math.Abs(centre.X), Math.Max(Math.Abs(centre.Y), Math.Abs(centre.Z)))) * Math.Pow(2, -21);
        var box = Aabb.Empty.Include(centre);
        // Median splits halve an int-sized triangle count. At most 32 nodes can be pending
        // on this depth-first path, including the root; LeafMax=8 tightens that bound to 29.
        Span<int> stack = stackalloc int[32];
        var pending = 0;
        if (this._used > 0) stack[pending++] = 0;
        while (pending > 0) {
            var i = stack[--pending];
            var node = this._nodes[i];
            if (box.DistanceSquared(new Aabb(node.MinX, node.MinY, node.MinZ, node.MaxX, node.MaxY, node.MaxZ)) > cap * cap) continue;
            if (node.Count <= 0) { stack[pending++] = i + 1; stack[pending++] = -node.Count; continue; }
            for (var k = node.Start; k < node.Start + node.Count; k++) {
                var other = this._tris[this._order[k]].AsTriangle();
                if (Geom.PointTriangle(Vec3.Of(centre), other) <= cap) return true;
            }
        }
        return false;
    }


    /// <summary>Nodes through maxDepth inclusive, post-order with the root last.</summary>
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
