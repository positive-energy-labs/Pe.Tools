namespace Pe.Revit.Space;

public static partial class Verbs {
    private static readonly HashSet<string> StructureCategories = new(StringComparer.OrdinalIgnoreCase) {
        "Structural Framing", "Structural Columns", "Structural Trusses", "Structural Foundations",
        "Structural Connections", "Structural Stiffeners", "Floors", "Roofs", "Columns",
    };

    private static readonly HashSet<string> MepCategories = new(StringComparer.OrdinalIgnoreCase) {
        "Ducts", "Duct Fittings", "Duct Accessories", "Flex Ducts", "Duct Insulations", "Duct Linings", "Air Terminals",
        "Pipes", "Pipe Fittings", "Pipe Accessories", "Flex Pipes", "Pipe Insulations",
        "Mechanical Equipment", "Conduits", "Conduit Fittings", "Cable Trays", "Cable Tray Fittings",
        "Electrical Equipment", "Electrical Fixtures", "Lighting Fixtures", "Lighting Devices",
        "Plumbing Fixtures", "Plumbing Equipment", "Sprinklers", "Fire Alarm Devices",
    };

    /// <summary>
    ///     Straight down and straight up from one point: the first thing under it and the first thing
    ///     over it, plus a structured ceiling-plenum headroom sample. Answers null rather than guessing
    ///     when the ray leaves the model without hitting anything.
    /// </summary>
    public static ProbeAnswer Probe(Document document, XYZ at, Filter? filter = null, double maxDistanceFt = 200.0, ProbePurpose purpose = ProbePurpose.Obstructions) =>
        Probe(SpaceWorld.Prepare(document, Column(at, maxDistanceFt), curves: Curves(filter)), at, filter, maxDistanceFt, purpose);

    private static Aabb Column(XYZ at, double maxDistanceFt) => ProbeScope(new Aabb(at.X, at.Y, 0, at.X, at.Y, 0), at.Z, maxDistanceFt);

    private static Aabb BatchColumns(IReadOnlyList<XYZ> points, double maxDistanceFt) {
        double minX = double.MaxValue, minY = double.MaxValue, minZ = double.MaxValue;
        double maxX = double.MinValue, maxY = double.MinValue, maxZ = double.MinValue;
        foreach (var p in points) {
            if (p.X < minX) minX = p.X; if (p.X > maxX) maxX = p.X;
            if (p.Y < minY) minY = p.Y; if (p.Y > maxY) maxY = p.Y;
            if (p.Z < minZ) minZ = p.Z; if (p.Z > maxZ) maxZ = p.Z;
        }
        return new Aabb(minX, minY, minZ - maxDistanceFt, maxX, maxY, maxZ + maxDistanceFt);
    }

    public static ProbeAnswer Probe(
        World world,
        XYZ at,
        Filter? filter = null,
        double maxDistanceFt = 200.0,
        ProbePurpose purpose = ProbePurpose.Obstructions
    ) => ProbeBatch(world, [at], filter, maxDistanceFt, purpose);

    /// <summary>
    ///     Evaluate multiple probe columns in a single <see cref="SpaceWorld.Prepare(Document, Aabb, IReadOnlyList{XYZ[]}, bool)" />
    ///     call, returning a compact ceiling-plenum headroom map in <see cref="ProbeAnswer.Samples" />.
    /// </summary>
    public static ProbeAnswer ProbeBatch(
        Document document,
        IReadOnlyList<XYZ> points,
        Filter? filter = null,
        double maxDistanceFt = 200.0,
        ProbePurpose purpose = ProbePurpose.Obstructions
    ) {
        if (points is not { Count: > 0 }) throw new ArgumentException("At least one probe point is required.", nameof(points));
        if (points.Count > DefaultMaxProbePoints)
            throw new ArgumentOutOfRangeException(nameof(points), $"Batch probe supports at most {DefaultMaxProbePoints} points per call.");
        var scope = BatchColumns(points, maxDistanceFt);
        var reach = points.Select(p => Column(p, maxDistanceFt).Corners()).ToList();
        return ProbeBatch(SpaceWorld.Prepare(document, scope, reach, Curves(filter)), points, filter, maxDistanceFt, purpose);
    }

    public static ProbeAnswer ProbeBatch(
        World world,
        IReadOnlyList<XYZ> points,
        Filter? filter = null,
        double maxDistanceFt = 200.0,
        ProbePurpose purpose = ProbePurpose.Obstructions
    ) {
        if (points is not { Count: > 0 }) throw new ArgumentException("At least one probe point is required.", nameof(points));
        filter ??= Filter.Default;
        var columns = points.Select(p => Column(p, maxDistanceFt)).ToList();
        world.Require(columns, filter);
        var touched = world.Partitions.Where(p => filter.Wants(p.Kind)).ToList();
        var levelZs = new FilteredElementCollector(world.HostDocument).OfClass(typeof(Level)).Cast<Level>()
            .Select(l => l.ProjectElevation).ToList();
        var sources = touched.Select(ManagedSource.From).ToArray();
        var coords = points.Select(p => (p.X, p.Y, p.Z)).ToArray();
        return ProbeBatchCore(sources, world.EvidenceFor(touched, filter), levelZs, coords, filter, maxDistanceFt, purpose);
    }

    /// <summary>Expand a 2D grid specification into host-coordinate probe triples inside <paramref name="region" />.</summary>
    public static List<(double X, double Y, double Z)> ExpandProbeGrid(Aabb region, ProbeGridRequest grid) {
        if (double.IsNaN(grid.Z) || double.IsInfinity(grid.Z))
            throw new ArgumentException("grid.z must be finite.", nameof(grid));
        if (grid.Z < region.MinZ || grid.Z > region.MaxZ)
            throw new ArgumentException($"grid.z ({grid.Z:0.###}) lies outside the region Z band [{region.MinZ:0.###}, {region.MaxZ:0.###}].", nameof(grid));
        if (double.IsNaN(grid.StepFt) || double.IsInfinity(grid.StepFt) || grid.StepFt <= 0)
            throw new ArgumentOutOfRangeException(nameof(grid), "grid.stepFt must be positive and finite.");

        double minX = region.MinX, minY = region.MinY, maxX = region.MaxX, maxY = region.MaxY;
        if (grid.Box2D is not null) {
            if (grid.Box2D.Length != 4 || grid.Box2D.Any(v => double.IsNaN(v) || double.IsInfinity(v))
                || grid.Box2D[0] > grid.Box2D[2] || grid.Box2D[1] > grid.Box2D[3])
                throw new ArgumentException("grid.box2D needs four finite ordered coordinates [minX, minY, maxX, maxY].", nameof(grid));
            minX = grid.Box2D[0];
            minY = grid.Box2D[1];
            maxX = grid.Box2D[2];
            maxY = grid.Box2D[3];
            if (minX < region.MinX || maxX > region.MaxX || minY < region.MinY || maxY > region.MaxY)
                throw new ArgumentException("grid.box2D must lie inside the declared region.", nameof(grid));
        }

        var maxPoints = grid.MaxPoints ?? DefaultMaxProbePoints;
        if (maxPoints is < 1 or > DefaultMaxProbePoints)
            throw new ArgumentOutOfRangeException(nameof(grid), $"grid.maxPoints must be between 1 and {DefaultMaxProbePoints}.");

        var spanX = Math.Max(0.0, maxX - minX);
        var spanY = Math.Max(0.0, maxY - minY);
        var step = grid.StepFt;
        var nx = Math.Max(1, (int)Math.Floor(spanX / step) + 1);
        var ny = Math.Max(1, (int)Math.Floor(spanY / step) + 1);
        if ((long)nx * ny > maxPoints) {
            // Auto-coarsen uniformly so the grid still covers the full requested extent inside maxPoints.
            var scale = Math.Sqrt(((double)nx * ny) / maxPoints);
            step *= scale;
            nx = Math.Max(1, (int)Math.Floor(spanX / step) + 1);
            ny = Math.Max(1, (int)Math.Floor(spanY / step) + 1);
            while ((long)nx * ny > maxPoints) {
                if (nx >= ny && nx > 1) nx--;
                else if (ny > 1) ny--;
                else break;
            }
        }

        var points = new List<(double X, double Y, double Z)>(nx * ny);
        for (var ix = 0; ix < nx; ix++) {
            var x = nx == 1 ? (minX + maxX) * 0.5 : minX + (spanX * ix / (nx - 1));
            for (var iy = 0; iy < ny; iy++) {
                var y = ny == 1 ? (minY + maxY) * 0.5 : minY + (spanY * iy / (ny - 1));
                points.Add((x, y, grid.Z));
            }
        }
        return points;
    }

    internal static ProbeAnswer ProbeBatchCore(
        IReadOnlyList<ManagedSource> sources,
        SpatialEvidence evidence,
        IReadOnlyList<double> levelZs,
        IReadOnlyList<(double X, double Y, double Z)> points,
        Filter filter,
        double maxDistanceFt,
        ProbePurpose purpose
    ) {
        var sw = System.Diagnostics.Stopwatch.StartNew();
        var cats = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var candidates = sources.Sum(s => s.Prims.Length);
        var samples = new List<ProbePointSample>(points.Count);
        ProbeHit? firstFloor = null;
        ProbeHit? firstCeiling = null;
        var examined = 0;

        for (var idx = 0; idx < points.Count; idx++) {
            var (px, py, pz) = points[idx];
            ProbeHit? down = null;
            ProbeHit? up = null;
            double? ceilingCatZ = null;
            double? structZ = null;
            double? mepZ = null;

            foreach (var s in sources) {
                var prims = s.Prims;
                bool Wants(int pi) => filter.Wants(prims[pi], s.DocumentKey, s.Placement);

                bool FloorPred(Tri t) => Wants(t.Prim) && (purpose == ProbePurpose.Obstructions
                    || HeightRoles.Floor(prims[t.Prim].HeightRole, t, levelZs));
                bool OverheadPred(Tri t) => Wants(t.Prim) && (purpose == ProbePurpose.Obstructions
                    || HeightRoles.Overhead(prims[t.Prim].HeightRole));
                bool CeilingCatPred(Tri t) => Wants(t.Prim) && IsCeilingCategory(prims[t.Prim].Category);
                bool StructurePred(Tri t) => Wants(t.Prim) && IsStructureCategory(prims[t.Prim].Category);
                bool MepPred(Tri t) => Wants(t.Prim) && IsMepCategory(prims[t.Prim].Category);

                if (s.Bvh.FirstHitAlongRay(px, py, pz, 0, 0, -1, maxDistanceFt, FloorPred, out var dd, out var ti)
                    && (down is null || dd < down.DistanceFt)) {
                    var row = prims[s.Bvh.Triangle(ti).Prim];
                    down = new ProbeHit(s.HandleFor(row), Math.Round(dd, 6), Math.Round(pz - dd, 6));
                    _ = cats.Add(row.Category);
                }

                if (s.Bvh.FirstHitAlongRay(px, py, pz, 0, 0, 1, maxDistanceFt, OverheadPred, out var du, out var ui)
                    && (up is null || du < up.DistanceFt)) {
                    var row = prims[s.Bvh.Triangle(ui).Prim];
                    up = new ProbeHit(s.HandleFor(row), Math.Round(du, 6), Math.Round(pz + du, 6));
                    _ = cats.Add(row.Category);
                }

                if (s.Bvh.FirstHitAlongRay(px, py, pz, 0, 0, 1, maxDistanceFt, CeilingCatPred, out var dc, out _)) {
                    var z = Math.Round(pz + dc, 6);
                    if (ceilingCatZ is null || z < ceilingCatZ.Value) ceilingCatZ = z;
                }

                if (s.Bvh.FirstHitAlongRay(px, py, pz, 0, 0, 1, maxDistanceFt, StructurePred, out var ds, out _)) {
                    var z = Math.Round(pz + ds, 6);
                    if (structZ is null || z < structZ.Value) structZ = z;
                }

                if (s.Bvh.FirstHitAlongRay(px, py, pz, 0, 0, 1, maxDistanceFt, MepPred, out var dm, out _)) {
                    var z = Math.Round(pz + dm, 6);
                    if (mepZ is null || z < mepZ.Value) mepZ = z;
                }
            }

            if (idx == 0) {
                firstFloor = down;
                firstCeiling = up;
            }
            examined += (down is null ? 0 : 1) + (up is null ? 0 : 1);

            var ceilingSoffitZ = ceilingCatZ
                ?? (up is not null && !IsStructureCategory(up.Handle.Category) && !IsMepCategory(up.Handle.Category)
                    ? up.Z
                    : (double?)null);

            double? lowestStructureAboveCeilingZ = null;
            double? lowestMepAboveCeilingZ = null;
            if (ceilingSoffitZ is { } soffit) {
                var plenumOriginZ = soffit + 1e-4;
                var maxZ = pz + maxDistanceFt;
                // Intersect the full vertical line (px, py, z) per element without a lower-Z cutoff so
                // (a) starting a probe inside a ceiling-straddling duct still sees its entry face below pz, and
                // (b) sorted paired intervals [z_2k, z_2k+1] distinguish two disconnected solids (below & above
                //     the ceiling) from one continuous solid straddling the ceiling plane (B013).
                var structHits = new Dictionary<(int Source, long ElementId), List<double>>();
                var mepHits = new Dictionary<(int Source, long ElementId), List<double>>();

                foreach (var s in sources) {
                    var prims = s.Prims;
                    var tris = s.Tris;
                    var starts = s.Starts;
                    for (var pi = 0; pi < prims.Length; pi++) {
                        var row = prims[pi];
                        if (px < row.Box.MinX - 1e-6 || px > row.Box.MaxX + 1e-6
                            || py < row.Box.MinY - 1e-6 || py > row.Box.MaxY + 1e-6
                            || row.Box.MinZ > maxZ) continue;
                        var isStruct = IsStructureCategory(row.Category);
                        var isMep = !isStruct && IsMepCategory(row.Category);
                        if (!isStruct && !isMep) continue;
                        if (!filter.Wants(row, s.DocumentKey, s.Placement)) continue;

                        var tStart = starts[pi];
                        var tEnd = starts[pi + 1];
                        var elemKey = (s.Source, row.ElementId);
                        var dict = isStruct ? structHits : mepHits;
                        for (var k = tStart; k < tEnd; k++) {
                            if (!VerticalLineHitsTriZ(px, py, in tris[k], out var hitZ)) continue;
                            if (hitZ > maxZ) continue;
                            if (!dict.TryGetValue(elemKey, out var list)) {
                                list = new List<double>(4);
                                dict[elemKey] = list;
                            }
                            list.Add(hitZ);
                        }
                    }
                }

                static double? LowestAboveOrStraddling(
                    Dictionary<(int Source, long ElementId), List<double>> hitsByElem,
                    double soffitZ,
                    double originZ
                ) {
                    double? best = null;
                    foreach (var raw in hitsByElem.Values) {
                        if (raw.Count == 0) continue;
                        raw.Sort();
                        // Deduplicate hits from shared diagonal edges on horizontal quads.
                        var zs = new List<double>(raw.Count);
                        foreach (var z in raw) {
                            if (zs.Count == 0 || z - zs[zs.Count - 1] > 1e-5) zs.Add(z);
                        }
                        for (var k = 0; k + 1 < zs.Count; k += 2) {
                            var lo = zs[k];
                            var hi = zs[k + 1];
                            double candidate;
                            if (lo <= originZ && hi > originZ) {
                                candidate = soffitZ; // Continuous interval straddles the ceiling into the plenum.
                            } else if (lo > originZ) {
                                candidate = lo;
                            } else {
                                continue;
                            }
                            var rounded = Math.Round(candidate, 6);
                            if (best is null || rounded < best.Value) best = rounded;
                        }
                        if ((zs.Count & 1) == 1) {
                            var last = zs[zs.Count - 1];
                            if (last > originZ) {
                                var rounded = Math.Round(last, 6);
                                if (best is null || rounded < best.Value) best = rounded;
                            }
                        }
                    }
                    return best;
                }

                lowestStructureAboveCeilingZ = LowestAboveOrStraddling(structHits, soffit, plenumOriginZ);
                lowestMepAboveCeilingZ = LowestAboveOrStraddling(mepHits, soffit, plenumOriginZ);
            }

            double? clearBandFt = null;
            if (ceilingSoffitZ is { } observedSoffit) {
                double? plenumTop = null;
                if (lowestStructureAboveCeilingZ is { } sz) plenumTop = sz;
                if (lowestMepAboveCeilingZ is { } mz && (plenumTop is null || mz < plenumTop.Value)) plenumTop = mz;
                if (plenumTop is { } top)
                    clearBandFt = Math.Round(Math.Max(0.0, top - observedSoffit), 4);
            }

            samples.Add(new ProbePointSample(
                [Math.Round(px, 3), Math.Round(py, 3), Math.Round(pz, 3)],
                down?.Z,
                ceilingSoffitZ,
                ceilingSoffitZ.HasValue ? lowestStructureAboveCeilingZ : structZ,
                ceilingSoffitZ.HasValue ? lowestMepAboveCeilingZ : mepZ,
                clearBandFt));
        }

        sw.Stop();
        return new ProbeAnswer(
            evidence,
            new Searched(sources.Count, cats.Count, candidates, examined, 0),
            firstFloor,
            firstCeiling,
            maxDistanceFt,
            Math.Round(sw.Elapsed.TotalMilliseconds, 3),
            purpose,
            samples);
    }

    private static bool IsCeilingCategory(string category) =>
        string.Equals(category, "Ceilings", StringComparison.OrdinalIgnoreCase);

    private static bool VerticalLineHitsTriZ(double px, double py, in Tri t, out double hitZ) {
        hitZ = 0;
        double e1x = t.B.X - t.A.X, e1y = t.B.Y - t.A.Y, e1z = t.B.Z - t.A.Z;
        double e2x = t.C.X - t.A.X, e2y = t.C.Y - t.A.Y, e2z = t.C.Z - t.A.Z;
        // Solve (px, py) = A.xy + u * e1.xy + v * e2.xy in 2D.
        var det = (e1x * e2y) - (e1y * e2x);
        if (Math.Abs(det) < 1e-12) return false;
        var inv = 1.0 / det;
        double dx = px - t.A.X, dy = py - t.A.Y;
        var u = ((dx * e2y) - (dy * e2x)) * inv;
        if (u < -1e-7 || u > 1.0 + 1e-7) return false;
        var v = ((e1x * dy) - (e1y * dx)) * inv;
        if (v < -1e-7 || u + v > 1.0 + 1e-7) return false;
        hitZ = t.A.Z + (u * e1z) + (v * e2z);
        return true;
    }

    private static bool IsStructureCategory(string category) => StructureCategories.Contains(category);

    private static bool IsMepCategory(string category) => MepCategories.Contains(category);
}
