namespace Pe.Revit.Space;

public static partial class Verbs {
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
    internal static bool IsClosedManifold(IReadOnlyList<Tri> tris) => TryDecomposeManifoldShells(tris, out _);

    /// <summary>
    ///     Partitions an element's triangles into strict oriented 2-manifold shells and evaluates exact point
    ///     containment using the Van Oosterom-Strackee solid-angle generalized winding number (zero ray-grazing
    ///     degeneracy). Handles multi-solid overlaps, standalone inverted solids, and interior void cavities.
    /// </summary>
    internal static ContainmentResult EvaluateContainment(double px, double py, double pz, IReadOnlyList<Tri> tris) {
        if (!TryDecomposeManifoldShells(tris, out var shells))
            return ContainmentResult.Indeterminate;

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

        var edges = new Dictionary<(QuantizedVertex, QuantizedVertex), EdgeIncidence>(tris.Count * 2);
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

    private static bool ContainsBoxWithTol(Aabb outer, Aabb inner, double tol) =>
        outer.MinX - tol <= inner.MinX && outer.MaxX + tol >= inner.MaxX
        && outer.MinY - tol <= inner.MinY && outer.MaxY + tol >= inner.MaxY
        && outer.MinZ - tol <= inner.MinZ && outer.MaxZ + tol >= inner.MaxZ;
}
