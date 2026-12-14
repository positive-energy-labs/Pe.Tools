namespace Pe.Revit.Space;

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
        out XYZ closest,
        out int examined
    ) {
        var frame = box.ToFrame();
        var hit = this.ClosestToBox(in frame, cap, acceptPrim, out distance, out var cp, out examined);
        closest = new XYZ(cp.X, cp.Y, cp.Z);
        return hit;
    }

    /// <summary>Pure-numeric oriented box query with zero native Revit wrapper allocations.</summary>
    internal int ClosestToBox(
        in BoxFrame box,
        double cap,
        Func<int, bool>? acceptPrim,
        out double distance,
        out (double X, double Y, double Z) closest,
        out int examined
    ) {
        distance = cap;
        closest = (box.Cx, box.Cy, box.Cz);
        examined = 0;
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
                    if (acceptPrim is not null && !acceptPrim(t.Prim)) continue;
                    examined++;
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

    /// <summary>
    ///     The first triangle a ray meets, exactly. Moller-Trumbore per candidate through the same
    ///     routine SegmentTriangle's pierce case uses, so nothing new is trusted here.
    ///     <paramref name="direction" /> need not be a unit vector; <paramref name="distance" /> comes
    ///     back in feet along it. False when nothing is hit inside maxDistance.
    /// </summary>
    public bool FirstHitAlongRay(
        XYZ origin,
        XYZ direction,
        double maxDistance,
        Func<Tri, bool>? wants,
        out double distance,
        out int triangle
    ) => this.FirstHitAlongRay(origin.X, origin.Y, origin.Z, direction.X, direction.Y, direction.Z,
        maxDistance, wants, out distance, out triangle);

    /// <summary>Pure-numeric ray query with zero native Revit wrapper allocations and live bound tightening.</summary>
    internal bool FirstHitAlongRay(
        double ox, double oy, double oz,
        double dx, double dy, double dz,
        double maxDistance,
        Func<Tri, bool>? wants,
        out double distance,
        out int triangle
    ) {
        distance = double.PositiveInfinity;
        triangle = -1;
        if (this._used == 0) return false;

        var len = Math.Sqrt((dx * dx) + (dy * dy) + (dz * dz));
        if (len < 1e-12 || maxDistance <= 0) return false;
        var invLen = 1.0 / len;
        var ux = dx * invLen;
        var uy = dy * invLen;
        var uz = dz * invLen;
        var ex = ox + (ux * maxDistance);
        var ey = oy + (uy * maxDistance);
        var ez = oz + (uz * maxDistance);

        double sx0 = Math.Min(ox, ex), sy0 = Math.Min(oy, ey), sz0 = Math.Min(oz, ez);
        double sx1 = Math.Max(ox, ex), sy1 = Math.Max(oy, ey), sz1 = Math.Max(oz, ez);

        var best = double.PositiveInfinity;
        Span<int> stack = stackalloc int[64];
        var pending = 0;
        stack[pending++] = 0;
        while (pending > 0) {
            var i = stack[--pending];
            ref var node = ref this._nodes[i];
            if (node.MaxX < sx0 || node.MinX > sx1
                || node.MaxY < sy0 || node.MinY > sy1
                || node.MaxZ < sz0 || node.MinZ > sz1) continue;

            if (node.Count > 0) {
                var end = node.Start + node.Count;
                for (var k = node.Start; k < end; k++) {
                    var ti = this._order[k];
                    ref readonly var t = ref this._tris[ti];
                    if (wants is not null && !wants(t)) continue;
                    if (!Geom.Pierces(ox, oy, oz, ex, ey, ez, in t, out var s)) continue;
                    var d = s * maxDistance;
                    if (d >= best) continue;
                    best = d;
                    triangle = ti;
                    // Tighten segment bounds as closer hits arrive, keeping a tiny rounding margin.
                    var reach = best * (1.0 + 1e-12) + 1e-12;
                    var hx = ox + (ux * reach);
                    var hy = oy + (uy * reach);
                    var hz = oz + (uz * reach);
                    sx0 = Math.Min(ox, hx); sx1 = Math.Max(ox, hx);
                    sy0 = Math.Min(oy, hy); sy1 = Math.Max(oy, hy);
                    sz0 = Math.Min(oz, hz); sz1 = Math.Max(oz, hz);
                }

                continue;
            }

            stack[pending++] = i + 1;
            stack[pending++] = -node.Count;
        }

        if (triangle < 0) return false;
        distance = best;
        return true;
    }

    public Tri Triangle(int i) => this._tris[i];

    /// <summary>Conservative triangle-to-surface gate. The centroid ball encloses the whole
    /// candidate triangle, so a crossing interior cannot be lost. Retained geometry can extend
    /// at most radius + twice that triangle's centroid radius from the exact focus surface.</summary>
    internal bool Within(Tri triangle, double radius) {
        var centre = (triangle.A + triangle.B + triangle.C) / 3f;
        var reach = Math.Max(Vector3.Distance(centre, triangle.A), Math.Max(Vector3.Distance(centre, triangle.B), Vector3.Distance(centre, triangle.C)));
        // Float input rounding can only broaden this gate, never reject boundary contact.
        var cap = radius + reach + Math.Max(1, Math.Max(Math.Abs(centre.X), Math.Max(Math.Abs(centre.Y), Math.Abs(centre.Z)))) * Math.Pow(2, -21);
        var capSq = cap * cap;
        var box = Aabb.Empty.Include(centre);
        // Median splits halve an int-sized triangle count. At most 32 nodes can be pending
        // on this depth-first path, including the root; LeafMax=8 tightens that bound to 29.
        Span<int> stack = stackalloc int[64];
        var pending = 0;
        if (this._used > 0) stack[pending++] = 0;
        while (pending > 0) {
            var i = stack[--pending];
            ref var node = ref this._nodes[i];
            if (box.DistanceSquared(new Aabb(node.MinX, node.MinY, node.MinZ, node.MaxX, node.MaxY, node.MaxZ)) > capSq) continue;
            if (node.Count <= 0) { stack[pending++] = i + 1; stack[pending++] = -node.Count; continue; }
            var end = node.Start + node.Count;
            for (var k = node.Start; k < end; k++) {
                ref readonly var other = ref this._tris[this._order[k]];
                if (Geom.PointTriangle(centre, other) <= cap) return true;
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
                    [node.MinX, node.MinY, node.MinZ, node.MaxX, node.MaxY, node.MaxZ]));
            return triangles;
        }
    }
}
