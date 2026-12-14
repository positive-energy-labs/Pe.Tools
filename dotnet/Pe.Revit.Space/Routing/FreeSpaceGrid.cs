namespace Pe.Revit.Space;

/// <summary>
///     Disposable search substrate for <see cref="CorridorRouter" />: the corridor quantized into voxels, an occupancy
///     byte per voxel, a Euclidean distance-to-obstacle field, a 3D summed-area table and a per-voxel fit mask for one
///     duct profile. It is derived from the exact triangles and never certifies anything; <c>Verbs.SweepCore</c> does.
///     Pure managed: no Revit types, so it runs in tests and on net48 alike.
/// </summary>
/// <remarks>
///     Occupancy is conservative (a voxel is blocked when any obstacle triangle overlaps its cube). The fit test is
///     not: a profile fits when no blocked voxel <em>centre</em> lies inside the profile box grown by clearance, so
///     geometry can intrude up to half a voxel. That optimism keeps real gaps open at coarse voxels; the router's
///     SweepCore refinement loop pays for it by injecting every NEAR/HIT witness back as a blocked box.
/// </remarks>
internal sealed class FreeSpaceGrid {
    public const long MaxCells = 4_000_000;
    public const byte FitX = 1, FitY = 2, FitDiagonal = 4, FitVertical = 8;

    public readonly int Nx, Ny, Nz;
    public readonly double Hx, Hy, Hz;

    /// <summary>Centre of voxel (0, 0, 0).</summary>
    public readonly double Ox, Oy, Oz;

    public readonly byte[] Occupied;
    public readonly float[] ClearanceFt;
    public readonly float[] Soft;
    public readonly byte[] Fit;
    public readonly DuctProfile Profile;
    public readonly double ClearanceRequestFt;
    private readonly int[] _sat;

    /// <summary>Bumped by every <see cref="Block" /> so cached fields know they are stale.</summary>
    public int Version { get; private set; }

    public int Cells => this.Nx * this.Ny * this.Nz;
    public int FreeCells => this.Occupied.Count(o => o == 0);

    private FreeSpaceGrid(int nx, int ny, int nz, double hx, double hy, double hz, double ox, double oy, double oz,
        DuctProfile profile, double clearanceFt) {
        (this.Nx, this.Ny, this.Nz, this.Hx, this.Hy, this.Hz, this.Ox, this.Oy, this.Oz) = (nx, ny, nz, hx, hy, hz, ox, oy, oz);
        this.Profile = profile;
        this.ClearanceRequestFt = clearanceFt;
        this.Occupied = new byte[this.Cells];
        this.ClearanceFt = new float[this.Cells];
        this.Soft = new float[this.Cells];
        this.Fit = new byte[this.Cells];
        this._sat = new int[(nx + 1) * (ny + 1) * (nz + 1)];
    }

    /// <summary>
    ///     Quantize <paramref name="corridor" /> at <paramref name="voxelFt" />, coarsening when it would exceed
    ///     <see cref="MaxCells" />. Each axis spacing stretches by up to half a voxel so both anchors (the two port
    ///     lead points) land exactly on voxel centres, which keeps port runs straight instead of ending in a jog.
    /// </summary>
    public static FreeSpaceGrid Build(
        IReadOnlyList<Verbs.ManagedSource> sources,
        Filter filter,
        Aabb corridor,
        double voxelFt,
        DuctProfile profile,
        double clearanceFt,
        IReadOnlyList<Aabb>? keepOuts,
        (double X, double Y, double Z) anchorA,
        (double X, double Y, double Z) anchorB
    ) {
        if (voxelFt <= 0) throw new ArgumentOutOfRangeException(nameof(voxelFt), "Voxel size must be positive.");
        var h = voxelFt;
        while (true) {
            var ax = Axis(corridor.MinX, corridor.MaxX, anchorA.X, anchorB.X, h);
            var ay = Axis(corridor.MinY, corridor.MaxY, anchorA.Y, anchorB.Y, h);
            var az = Axis(corridor.MinZ, corridor.MaxZ, anchorA.Z, anchorB.Z, h);
            var cells = (long)ax.N * ay.N * az.N;
            if (cells > MaxCells) {
                // Huge corridors coarsen instead of allocating gigabytes; the caller reads the spacing back.
                h *= Math.Pow(cells / (double)MaxCells, 1.0 / 3.0) * 1.02;
                continue;
            }

            var grid = new FreeSpaceGrid(ax.N, ay.N, az.N, ax.H, ay.H, az.H, ax.O, ay.O, az.O, profile, clearanceFt);
            grid.Rasterize(sources, filter);
            foreach (var k in keepOuts ?? []) grid.MarkBox(k);
            grid.Refresh();
            return grid;
        }
    }

    private static (int N, double H, double O) Axis(double lo, double hi, double a, double b, double h) {
        var delta = Math.Abs(b - a);
        // ponytail: an offset under 0.75 voxel cannot be aligned without shrinking the voxel below half size; it keeps a jog.
        var hh = delta >= 0.75 * h ? delta / Math.Round(delta / h) : h;
        var o = a - Math.Ceiling((a - lo) / hh - 0.5) * hh;
        var n = Math.Max(1, (int)Math.Floor((hi - o) / hh + 0.5) + 1);
        return (n, hh, o);
    }

    public int Index(int ix, int iy, int iz) => (iz * this.Ny + iy) * this.Nx + ix;

    public void Coordinates(int idx, out int ix, out int iy, out int iz) {
        ix = idx % this.Nx;
        var r = idx / this.Nx;
        iy = r % this.Ny;
        iz = r / this.Ny;
    }

    public bool InBounds(int ix, int iy, int iz) =>
        (uint)ix < (uint)this.Nx && (uint)iy < (uint)this.Ny && (uint)iz < (uint)this.Nz;

    public double[] Center(int idx) {
        this.Coordinates(idx, out var ix, out var iy, out var iz);
        return [this.Ox + ix * this.Hx, this.Oy + iy * this.Hy, this.Oz + iz * this.Hz];
    }

    /// <summary>Voxel whose centre is nearest the point, or -1 outside the grid.</summary>
    public int CellOf(double x, double y, double z) {
        var ix = (int)Math.Round((x - this.Ox) / this.Hx);
        var iy = (int)Math.Round((y - this.Oy) / this.Hy);
        var iz = (int)Math.Round((z - this.Oz) / this.Hz);
        return this.InBounds(ix, iy, iz) ? this.Index(ix, iy, iz) : -1;
    }

    /// <summary>The voxel nearest the point that satisfies <paramref name="accept" />, searched in growing shells.</summary>
    public int Nearest(double x, double y, double z, Func<int, bool> accept, int maxRadius = 12) {
        var ix = (int)Math.Round((x - this.Ox) / this.Hx);
        var iy = (int)Math.Round((y - this.Oy) / this.Hy);
        var iz = (int)Math.Round((z - this.Oz) / this.Hz);
        for (var r = 0; r <= maxRadius; r++) {
            var best = -1;
            var bestD = double.MaxValue;
            for (var dz = -r; dz <= r; dz++)
            for (var dy = -r; dy <= r; dy++)
            for (var dx = -r; dx <= r; dx++) {
                if (Math.Max(Math.Abs(dx), Math.Max(Math.Abs(dy), Math.Abs(dz))) != r) continue;
                int cx = ix + dx, cy = iy + dy, cz = iz + dz;
                if (!this.InBounds(cx, cy, cz)) continue;
                var idx = this.Index(cx, cy, cz);
                if (!accept(idx)) continue;
                var d = Sq((cx - ix) * this.Hx) + Sq((cy - iy) * this.Hy) + Sq((cz - iz) * this.Hz);
                if (d < bestD) (best, bestD) = (idx, d);
            }

            if (best >= 0) return best;
        }

        return -1;
    }

    /// <summary>Block every voxel whose cube overlaps the box. Call <see cref="Refresh" /> before searching again.</summary>
    public void Block(Aabb box) {
        this.MarkBox(box);
        this.Version++;
    }

    /// <summary>Rebuild the summed-area table, distance field and fit mask from occupancy. O(cells).</summary>
    public void Refresh() {
        this.BuildSat();
        this.BuildDistance();
        this.BuildFit();
        for (var i = 0; i < this.Soft.Length; i++) this.Soft[i] = RouteMoves.Soft(this, i);
    }

    private void MarkBox(Aabb box) {
        if (!this.CellRange(box, out var x0, out var y0, out var z0, out var x1, out var y1, out var z1)) return;
        for (var iz = z0; iz <= z1; iz++)
        for (var iy = y0; iy <= y1; iy++)
        for (var ix = x0; ix <= x1; ix++)
            this.Occupied[this.Index(ix, iy, iz)] = 1;
    }

    private bool CellRange(Aabb box, out int x0, out int y0, out int z0, out int x1, out int y1, out int z1) {
        x0 = Math.Max(0, (int)Math.Floor((box.MinX - this.Ox) / this.Hx + 0.5));
        y0 = Math.Max(0, (int)Math.Floor((box.MinY - this.Oy) / this.Hy + 0.5));
        z0 = Math.Max(0, (int)Math.Floor((box.MinZ - this.Oz) / this.Hz + 0.5));
        x1 = Math.Min(this.Nx - 1, (int)Math.Floor((box.MaxX - this.Ox) / this.Hx + 0.5));
        y1 = Math.Min(this.Ny - 1, (int)Math.Floor((box.MaxY - this.Oy) / this.Hy + 0.5));
        z1 = Math.Min(this.Nz - 1, (int)Math.Floor((box.MaxZ - this.Oz) / this.Hz + 0.5));
        return x0 <= x1 && y0 <= y1 && z0 <= z1;
    }

    private void Rasterize(IReadOnlyList<Verbs.ManagedSource> sources, Filter filter) {
        var gridBox = new Aabb(this.Ox - this.Hx / 2, this.Oy - this.Hy / 2, this.Oz - this.Hz / 2,
            this.Ox + (this.Nx - 0.5) * this.Hx, this.Oy + (this.Ny - 0.5) * this.Hy, this.Oz + (this.Nz - 0.5) * this.Hz);
        double hx = this.Hx / 2, hy = this.Hy / 2, hz = this.Hz / 2;
        foreach (var s in sources) {
            var prims = s.Prims;
            var allowed = prims.Select(p => filter.Wants(p, s.DocumentKey, s.Placement)).ToArray();
            var tris = s.Tris;
            s.Bvh.VisitOverlapping(in gridBox, ti => {
                var t = tris[ti];
                if ((uint)t.Prim >= (uint)allowed.Length || !allowed[t.Prim]) return;
                var box = new Aabb(
                    Math.Min(t.A.X, Math.Min(t.B.X, t.C.X)), Math.Min(t.A.Y, Math.Min(t.B.Y, t.C.Y)), Math.Min(t.A.Z, Math.Min(t.B.Z, t.C.Z)),
                    Math.Max(t.A.X, Math.Max(t.B.X, t.C.X)), Math.Max(t.A.Y, Math.Max(t.B.Y, t.C.Y)), Math.Max(t.A.Z, Math.Max(t.B.Z, t.C.Z)));
                if (!this.CellRange(box, out var x0, out var y0, out var z0, out var x1, out var y1, out var z1)) return;
                for (var iz = z0; iz <= z1; iz++)
                for (var iy = y0; iy <= y1; iy++)
                for (var ix = x0; ix <= x1; ix++) {
                    var idx = this.Index(ix, iy, iz);
                    if (this.Occupied[idx] != 0) continue;
                    if (TriangleOverlapsBox(t, this.Ox + ix * this.Hx, this.Oy + iy * this.Hy, this.Oz + iz * this.Hz, hx, hy, hz))
                        this.Occupied[idx] = 1;
                }
            });
        }
    }

    /// <summary>Akenine-Moller triangle/box separating-axis test against the box centred at c with half sizes h.</summary>
    internal static bool TriangleOverlapsBox(Tri t, double cx, double cy, double cz, double hx, double hy, double hz) {
        double v0x = t.A.X - cx, v0y = t.A.Y - cy, v0z = t.A.Z - cz;
        double v1x = t.B.X - cx, v1y = t.B.Y - cy, v1z = t.B.Z - cz;
        double v2x = t.C.X - cx, v2y = t.C.Y - cy, v2z = t.C.Z - cz;
        double e0x = v1x - v0x, e0y = v1y - v0y, e0z = v1z - v0z;
        double e1x = v2x - v1x, e1y = v2y - v1y, e1z = v2z - v1z;
        double e2x = v0x - v2x, e2y = v0y - v2y, e2z = v0z - v2z;

        bool Separated(double ax, double ay, double az) {
            var p0 = ax * v0x + ay * v0y + az * v0z;
            var p1 = ax * v1x + ay * v1y + az * v1z;
            var p2 = ax * v2x + ay * v2y + az * v2z;
            var r = hx * Math.Abs(ax) + hy * Math.Abs(ay) + hz * Math.Abs(az);
            return Math.Min(p0, Math.Min(p1, p2)) > r || Math.Max(p0, Math.Max(p1, p2)) < -r;
        }

        if (Separated(1, 0, 0) || Separated(0, 1, 0) || Separated(0, 0, 1)) return false;
        if (Separated(e0y * e1z - e0z * e1y, e0z * e1x - e0x * e1z, e0x * e1y - e0y * e1x)) return false;
        return !(Separated(0, -e0z, e0y) || Separated(0, -e1z, e1y) || Separated(0, -e2z, e2y)
            || Separated(e0z, 0, -e0x) || Separated(e1z, 0, -e1x) || Separated(e2z, 0, -e2x)
            || Separated(-e0y, e0x, 0) || Separated(-e1y, e1x, 0) || Separated(-e2y, e2x, 0));
    }

    private int Sat(int x, int y, int z) => this._sat[(z * (this.Ny + 1) + y) * (this.Nx + 1) + x];

    private void BuildSat() {
        int sx = this.Nx + 1, sy = this.Ny + 1;
        Array.Clear(this._sat, 0, this._sat.Length);
        for (var z = 1; z <= this.Nz; z++)
        for (var y = 1; y <= this.Ny; y++)
        for (var x = 1; x <= this.Nx; x++) {
            int I(int a, int b, int c) => (c * sy + b) * sx + a;
            var s = this._sat;
            s[I(x, y, z)] = this.Occupied[this.Index(x - 1, y - 1, z - 1)]
                + s[I(x - 1, y, z)] + s[I(x, y - 1, z)] + s[I(x, y, z - 1)]
                - s[I(x - 1, y - 1, z)] - s[I(x - 1, y, z - 1)] - s[I(x, y - 1, z - 1)]
                + s[I(x - 1, y - 1, z - 1)];
        }
    }

    /// <summary>Blocked voxels in the inclusive cell box; any part outside the grid counts as blocked.</summary>
    public int BlockedIn(int x0, int y0, int z0, int x1, int y1, int z1) {
        if (x0 < 0 || y0 < 0 || z0 < 0 || x1 >= this.Nx || y1 >= this.Ny || z1 >= this.Nz) return int.MaxValue;
        x1++; y1++; z1++;
        return this.Sat(x1, y1, z1) - this.Sat(x0, y1, z1) - this.Sat(x1, y0, z1) - this.Sat(x1, y1, z0)
            + this.Sat(x0, y0, z1) + this.Sat(x0, y1, z0) + this.Sat(x1, y0, z0) - this.Sat(x0, y0, z0);
    }

    // Voxels whose centres fall inside a half-extent r (see the class remark: deliberately not conservative).
    private static int Reach(double r, double h) => (int)Math.Floor(r / h + 1e-6);

    private void BuildFit() {
        var w = this.Profile.WidthFt / 2 + this.ClearanceRequestFt;
        var hh = this.Profile.HeightFt / 2 + this.ClearanceRequestFt;
        // Horizontal runs: width across, height vertical. Vertical runs follow BoxFrame: width along Y, height along X.
        // Diagonals take the bounding square of the width plus half a step, since they cut between voxel centres.
        var classes = new (byte Bit, int Kx, int Ky, int Kz)[] {
            (FitX, 0, Reach(w, this.Hy), Reach(hh, this.Hz)),
            (FitY, Reach(w, this.Hx), 0, Reach(hh, this.Hz)),
            (FitDiagonal, Reach(w + this.Hx / 2, this.Hx), Reach(w + this.Hy / 2, this.Hy), Reach(hh, this.Hz)),
            (FitVertical, Reach(hh, this.Hx), Reach(w, this.Hy), 0),
        };
        for (var iz = 0; iz < this.Nz; iz++)
        for (var iy = 0; iy < this.Ny; iy++)
        for (var ix = 0; ix < this.Nx; ix++) {
            var idx = this.Index(ix, iy, iz);
            byte mask = 0;
            if (this.Occupied[idx] == 0) {
                foreach (var (bit, kx, ky, kz) in classes)
                    if (this.BlockedIn(ix - kx, iy - ky, iz - kz, ix + kx, iy + ky, iz + kz) == 0) mask |= bit;
            }

            this.Fit[idx] = mask;
        }
    }

    /// <summary>
    ///     Exact Euclidean distance transform (Felzenszwalb-Huttenlocher, separable per axis, honouring anisotropic
    ///     spacing): centre-to-centre feet from each voxel to the nearest blocked voxel. +inf when nothing is blocked.
    /// </summary>
    private void BuildDistance() {
        var d = new double[this.Cells];
        for (var i = 0; i < d.Length; i++) d[i] = this.Occupied[i] != 0 ? 0 : double.PositiveInfinity;
        var n = Math.Max(this.Nx, Math.Max(this.Ny, this.Nz));
        var f = new double[n];
        var outBuf = new double[n];
        var v = new int[n];
        var zb = new double[n + 1];
        for (var iz = 0; iz < this.Nz; iz++)
        for (var iy = 0; iy < this.Ny; iy++)
            Pass(this.Index(0, iy, iz), 1, this.Nx, this.Hx);
        for (var iz = 0; iz < this.Nz; iz++)
        for (var ix = 0; ix < this.Nx; ix++)
            Pass(this.Index(ix, 0, iz), this.Nx, this.Ny, this.Hy);
        for (var iy = 0; iy < this.Ny; iy++)
        for (var ix = 0; ix < this.Nx; ix++)
            Pass(this.Index(ix, iy, 0), this.Nx * this.Ny, this.Nz, this.Hz);
        for (var i = 0; i < d.Length; i++) this.ClearanceFt[i] = (float)Math.Sqrt(d[i]);
        return;

        void Pass(int start, int stride, int count, double h) {
            for (var i = 0; i < count; i++) f[i] = d[start + i * stride];
            var k = -1;
            for (var q = 0; q < count; q++) {
                if (double.IsPositiveInfinity(f[q])) continue;
                double s;
                while (true) {
                    if (k < 0) { s = double.NegativeInfinity; break; }
                    var p = v[k];
                    s = (f[q] + Sq(q * h) - (f[p] + Sq(p * h))) / (2 * h * (q - p));
                    if (s > zb[k]) break;
                    k--;
                }

                k++;
                v[k] = q;
                zb[k] = s;
                zb[k + 1] = double.PositiveInfinity;
            }

            if (k < 0) return; // nothing finite on this line
            var j = 0;
            for (var q = 0; q < count; q++) {
                while (zb[j + 1] < q * h) j++;
                outBuf[q] = Sq((q - v[j]) * h) + f[v[j]];
            }

            for (var i = 0; i < count; i++) d[start + i * stride] = outBuf[i];
        }
    }

    private static double Sq(double x) => x * x;
}
