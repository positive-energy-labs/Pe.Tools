using Pe.Shared.RevitData;
namespace Pe.Revit.Space;

/// <summary>
///     Original CAD curves whose existing ribbon band overlaps the requested slab. Completion means
///     the selected imports were visited; it does not mean physical openings were inventoried.
/// </summary>
public sealed record OriginalCurvesAnswer(
    SpatialEvidence Evidence,
    Searched Searched,
    IReadOnlyList<OriginalCurve> Curves,
    IReadOnlyList<CurveCaptureFailure> Failures,
    string Scope,
    double Ms
) : IEvidenced<SpatialEvidence>;

/// <summary>
///     Queries over operation-owned geometry. A Document entry reads only its own question's scope; pass one World,
///     prepared for a scope covering every related question, to share capture across them.
/// </summary>
public static class Verbs {
    // ponytail: an unclipped slice reads its whole band; Revit keeps elements within 20 miles (105,600 ft) of the origin.
    private const double Far = 1e6;

    /// <summary>The scope of a probe from height z anywhere over this plan box: its xy, maxDistanceFt down and up.</summary>
    public static Aabb ProbeScope(Aabb plan, double z, double maxDistanceFt = 200.0) =>
        new(plan.MinX, plan.MinY, z - maxDistanceFt, plan.MaxX, plan.MaxY, z + maxDistanceFt);

    private static Aabb Slab(double z0, double z1, Aabb? xyClip) => xyClip is { } c
        ? new Aabb(c.MinX, c.MinY, Math.Min(z0, z1), c.MaxX, c.MaxY, Math.Max(z0, z1))
        : new Aabb(-Far, -Far, Math.Min(z0, z1), Far, Far, Math.Max(z0, z1));

    /// <summary>Every point within clearance of a segment's profile box lies inside that box grown by it.</summary>
    private static List<XYZ[]> SweepReach(IReadOnlyList<XYZ> polyline, double widthFt, double heightFt, double clearanceFt) =>
        Enumerable.Range(0, Math.Max(0, polyline.Count - 1))
            .Select(i => Obb.FromSegment(polyline[i], polyline[i + 1], widthFt, heightFt).Corners(clearanceFt)).ToList();

    internal static bool Curves(Filter? filter) => filter?.Kinds?.Contains(PrimKind.Curve2D) == true;

    private static Aabb Bounds(IEnumerable<XYZ[]> boxes) => boxes.SelectMany(corners => corners)
        .Aggregate(Aabb.Empty, (box, p) => new Aabb(Math.Min(box.MinX, p.X), Math.Min(box.MinY, p.Y), Math.Min(box.MinZ, p.Z),
            Math.Max(box.MaxX, p.X), Math.Max(box.MaxY, p.Y), Math.Max(box.MaxZ, p.Z)));

    /// <summary>
    ///     Rereads selected host or linked CAD imports. XY rejects curves outside the box; z0..z1
    ///     selects curves through the same per-curve storey-band assumption used by ribbons.
    /// </summary>
    public static OriginalCurvesAnswer OriginalCurves(Document document, double z0, double z1, Aabb xyClip, Filter filter) =>
        OriginalCurves(SpaceWorld.Prepare(document, Slab(z0, z1, xyClip), curves: true), z0, z1, xyClip, filter);

    public static OriginalCurvesAnswer OriginalCurves(
        World world,
        double z0,
        double z1,
        Aabb xyClip,
        Filter filter
    ) {
        if (z1 < z0) (z0, z1) = (z1, z0);
        world.Require(Slab(z0, z1, xyClip), new Filter(Kinds: [PrimKind.Curve2D]));
        var sw = System.Diagnostics.Stopwatch.StartNew();

        var touched = world.Partitions.Where(p => filter.Wants(p.Kind)).ToList();
        var result = new List<OriginalCurve>();
        var failures = new List<CurveCaptureFailure>();
        var categories = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        int candidates = 0, examined = 0, skipped = 0;

        foreach (var partition in touched) {
            var imports = partition.Prims.Where(r => r.Kind == PrimKind.Curve2D)
                .GroupBy(r => r.ElementId).OrderBy(g => g.Key);
            var levels = new FilteredElementCollector(partition.Doc).OfClass(typeof(Level)).Cast<Level>()
                .Select(l => (l.ProjectElevation, l.Name)).ToList();
            foreach (var rows in imports) {
                var eligible = rows.Where(row => partition.Wants(filter, row)).ToList();
                if (eligible.Count == 0 || !eligible.Any(r => OverlapsXy(r.Box, xyClip))) {
                    continue;
                }
                if (partition.Doc.GetElement(rows.Key.ToElementId()) is not ImportInstance import) {
                    failures.Add(new CurveCaptureFailure([], "traversal", $"import {rows.Key} was unavailable"));
                    continue;
                }

                var curves = new List<Ingest.CapturedCurve>();
                var importFailures = new List<CurveCaptureFailure>();
                Ingest.ReadCurves(import, curves, importFailures);
                var importHandle = partition.HandleFor(eligible[0]);
                failures.AddRange(importFailures.Select(f => f with { Handle = importHandle }));
                candidates += curves.Count;
                foreach (var curve in curves) {
                    var row = eligible.FirstOrDefault(r => string.Equals(r.Layer, curve.Layer, StringComparison.OrdinalIgnoreCase));
                    if (row is null || !CurveOverlaps(curve.Points, levels, partition.Transform, z0, z1, xyClip)) {
                        skipped++;
                        continue;
                    }
                    examined++;
                    _ = categories.Add(row.Category);
                    try {
                        result.Add(ToOriginal(partition.HandleFor(row), curve, partition.Transform));
                    } catch (Exception ex) {
                        failures.Add(new CurveCaptureFailure(curve.Path, "curve-pose", ex.Message,
                            partition.HandleFor(row)));
                    }
                }
            }
        }

        sw.Stop();
        return new OriginalCurvesAnswer(
            world.EvidenceFor(touched, filter),
            new Searched(touched.Count, categories.Count, candidates, examined, skipped),
            result, failures,
            "selected-import-curves-by-ribbon-band; not-a-physical-opening-inventory",
            Math.Round(sw.Elapsed.TotalMilliseconds, 3));
    }

    private static bool CurveOverlaps(
        IList<XYZ> points,
        IReadOnlyList<(double Z, string Name)> levels,
        Transform transform,
        double z0,
        double z1,
        Aabb clip
    ) {
        var band = Ingest.Band(levels, points);
        double minX = double.MaxValue, minY = double.MaxValue, minZ = double.MaxValue;
        double maxX = double.MinValue, maxY = double.MinValue, maxZ = double.MinValue;
        foreach (var point in points) {
            Include(point);
            Include(new XYZ(point.X, point.Y, band.TopZ));
        }
        return minX <= clip.MaxX && maxX >= clip.MinX
            && minY <= clip.MaxY && maxY >= clip.MinY
            && minZ <= z1 && maxZ >= z0;

        void Include(XYZ point) {
            var host = transform.IsIdentity ? point : transform.OfPoint(point);
            minX = Math.Min(minX, host.X); maxX = Math.Max(maxX, host.X);
            minY = Math.Min(minY, host.Y); maxY = Math.Max(maxY, host.Y);
            minZ = Math.Min(minZ, host.Z); maxZ = Math.Max(maxZ, host.Z);
        }
    }

    private static OriginalCurve ToOriginal(Handle handle, Ingest.CapturedCurve curve, Transform transform) {
        double[] Point(XYZ p) {
            var q = transform.IsIdentity ? p : transform.OfPoint(p);
            return [q.X, q.Y, q.Z];
        }
        double[] Vector(XYZ p) {
            var q = transform.IsIdentity ? p : transform.OfVector(p);
            return [q.X, q.Y, q.Z];
        }
        OriginalArc? arc = null;
        if (curve.Native is Arc a) {
            var radiusVector = transform.IsIdentity ? a.XDirection * a.Radius : transform.OfVector(a.XDirection * a.Radius);
            arc = new OriginalArc(Point(a.Center), radiusVector.GetLength(), a.IsBound,
                a.IsBound ? Point(a.GetEndPoint(0)) : null,
                a.IsBound ? Point(a.GetEndPoint(1)) : null,
                Vector(a.XDirection), Vector(a.YDirection), Vector(a.Normal),
                a.IsBound ? a.GetEndParameter(0) : null,
                a.IsBound ? a.GetEndParameter(1) : null);
        }
        return new OriginalCurve(handle, curve.Path, curve.Layer, curve.Kind,
            curve.Points.Select(Point).ToList(), arc);
    }

    /// <summary>
    ///     What is in this box, by source, category, and kind, plus the ten fattest elements. An element is admitted when its
    ///     own-frame box meets the box: the whole-model read also counted rotated elements whose axis-aligned host box
    ///     reached in while no piece of their geometry did (ADR 0025; ruled 2026-10-28, spatial ledger).
    /// </summary>
    public static CensusAnswer Census(Document document, Aabb box, Filter? filter = null) =>
        Census(SpaceWorld.Prepare(document, box, curves: Curves(filter)), box, filter);

    public static CensusAnswer Census(World world, Aabb box, Filter? filter = null) {
        filter ??= Filter.Default;
        world.Require(box, filter);
        var sw = System.Diagnostics.Stopwatch.StartNew();


        var touched = world.Partitions.Where(p => filter.Wants(p.Kind)).ToList();
        var buckets = new Dictionary<(SourceKind, string, PrimKind, string?), (int Elements, int Triangles)>();
        var top = new List<CensusTop>();
        var cats = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        int candidates = 0, examined = 0, skipped = 0;

        foreach (var p in touched) {
            foreach (var row in p.Prims) {
                candidates++;
                if (!p.Wants(filter, row)) {
                    skipped++;
                    continue;
                }

                if (!row.Box.Overlaps(box)) {
                    skipped++;
                    continue;
                }

                examined++;
                _ = cats.Add(row.Category);
                var key = (p.Kind, row.Category, row.Kind, row.Layer);
                var cur = buckets.TryGetValue(key, out var v) ? v : (0, 0);
                buckets[key] = (cur.Item1 + 1, cur.Item2 + row.Triangles);
                top.Add(new CensusTop(p.HandleFor(row), row.Triangles));
            }
        }

        sw.Stop();
        return new CensusAnswer(
            world.EvidenceFor(touched, filter),
            new Searched(touched.Count, cats.Count, candidates, examined, skipped),
            buckets.Select(kv => new CensusBucket(kv.Key.Item1, kv.Key.Item2, kv.Key.Item3, kv.Value.Elements,
                    kv.Value.Triangles, kv.Key.Item4))
                .OrderByDescending(b => b.Triangles).ToList(),
            top.OrderByDescending(t => t.Triangles).Take(10).ToList(),
            Math.Round(sw.Elapsed.TotalMilliseconds, 3));
    }

    public const int DefaultMaxSweepWitnesses = 8;
    public const int DefaultMaxProbePoints = 64;
    private const double ManifoldGridScale = 10_000.0; // 1e-4 ft (~0.0012 in)

    // Non-axis-aligned irrational directions for robust odd-even ray-parity containment testing.
    private static readonly (double X, double Y, double Z)[] ContainmentRayDirs = [
        NormalizeDir(0.9731, 0.1729, 0.1523),
        NormalizeDir(-0.2143, 0.9417, 0.2591),
        NormalizeDir(0.1387, -0.2719, 0.9522),
        NormalizeDir(-0.7813, -0.5129, 0.3557),
        NormalizeDir(0.4127, 0.6319, -0.6561),
    ];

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

    /// <summary>Pure-managed view of one partition, shared by Revit-backed verbs and deterministic tests.</summary>
    internal readonly record struct ManagedSource(
        int Source,
        SourceKind Kind,
        string DocumentKey,
        Placement Placement,
        long? LinkInstanceId,
        string? LinkInstanceUniqueId,
        PrimRow[] Prims,
        Tri[] Tris,
        int[] Starts,
        Bvh Bvh
    ) {
        public static ManagedSource From(Partition p) => new(
            p.Source, p.Kind, p.DocumentKey, p.Placement, p.LinkInstanceId, p.LinkInstanceUniqueId,
            p.Prims, p.Tris, p.Starts, p.Bvh);

        public Handle HandleFor(PrimRow row) => new(
            this.DocumentKey, row.ElementId, row.UniqueId, this.LinkInstanceId, row.Category, row.Kind,
            row.Layer, row.Extrusion, row.HeightRole, this.LinkInstanceUniqueId);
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

    private sealed class WitnessAccumulator {
        public required Handle Handle { get; set; }
        public required string Relation { get; set; }
        public double DistanceFt { get; set; }
        public (double X, double Y, double Z) ClosestPoint { get; set; }
        public double MinZ { get; set; }
        public double MaxZ { get; set; }
    }

    private static (double X, double Y, double Z) NormalizeDir(double x, double y, double z) {
        var len = Math.Sqrt((x * x) + (y * y) + (z * z));
        return (x / len, y / len, z / len);
    }

    /// <summary>
    ///     Sweep a rectangular profile along a polyline, collecting up to <paramref name="maxWitnesses" /> distinct
    ///     colliding/near elements per segment and certifying CLEAR only when coverage is complete and closed-manifold
    ///     containment proves the segment is outside every enclosing solid.
    /// </summary>
    public static SweepAnswer Sweep(
        Document document,
        IReadOnlyList<XYZ> polyline,
        double widthFt,
        double heightFt,
        double clearanceFt,
        Filter? filter = null,
        int maxWitnesses = DefaultMaxSweepWitnesses
    ) {
        var reach = SweepReach(polyline, widthFt, heightFt, clearanceFt);
        return Sweep(SpaceWorld.Prepare(document, Bounds(reach), reach, Curves(filter)), polyline, widthFt, heightFt, clearanceFt, filter, maxWitnesses);
    }

    public static SweepAnswer Sweep(
        World world,
        IReadOnlyList<XYZ> polyline,
        double widthFt,
        double heightFt,
        double clearanceFt,
        Filter? filter = null,
        int maxWitnesses = DefaultMaxSweepWitnesses
    ) {
        filter ??= Filter.Default;
        world.Require(Bounds(SweepReach(polyline, widthFt, heightFt, clearanceFt)), filter);
        var touched = world.Partitions.Where(p => filter.Wants(p.Kind)).ToList();
        var evidence = world.EvidenceFor(touched, filter);
        var sources = touched.Select(ManagedSource.From).ToArray();
        var points = polyline.Select(p => (p.X, p.Y, p.Z)).ToArray();
        return SweepCore(sources, evidence, points, widthFt, heightFt, clearanceFt, filter, maxWitnesses);
    }

    internal static SweepAnswer SweepCore(
        IReadOnlyList<ManagedSource> sources,
        SpatialEvidence evidence,
        IReadOnlyList<(double X, double Y, double Z)> polyline,
        double widthFt,
        double heightFt,
        double clearanceFt,
        Filter filter,
        int maxWitnesses = DefaultMaxSweepWitnesses
    ) {
        if (maxWitnesses < 1) throw new ArgumentOutOfRangeException(nameof(maxWitnesses), "Must be at least 1.");
        var sw = System.Diagnostics.Stopwatch.StartNew();
        var cats = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var segments = new List<SweepSegment>(Math.Max(0, polyline.Count - 1));
        var coverageComplete = evidence.HasCompleteCoverage();
        int candidates = 0, examined = 0, skipped = 0;

        for (var i = 0; i + 1 < polyline.Count; i++) {
            var p0 = polyline[i];
            var p1 = polyline[i + 1];
            // The box is the unpadded profile. Clearance is the cap on the search and the NEAR
            // threshold, not padding on the solid: a gap is always measured to the profile itself.
            var frame = BoxFrame.FromSegment(p0.X, p0.Y, p0.Z, p1.X, p1.Y, p1.Z, widthFt, heightFt);
            var wb = frame.WorldBounds();
            var reachBox = wb.Expand(clearanceFt);

            var witnesses = new Dictionary<(int Source, long ElementId), WitnessAccumulator>();
            var enclosingCandidates = new Dictionary<(int Source, long ElementId), (ManagedSource Source, List<int> RowIndices, Aabb Box)>();

            // Pass 1: find all distinct elements within clearanceFt (and gather AABB-enclosing candidates).
            foreach (var s in sources) {
                var prims = s.Prims;
                var tris = s.Tris;
                var starts = s.Starts;
                candidates += prims.Length;

                for (var pi = 0; pi < prims.Length; pi++) {
                    var row = prims[pi];
                    if (!filter.Wants(row, s.DocumentKey, s.Placement)) {
                        skipped++;
                        continue;
                    }

                    // Track elements whose AABB encloses the segment centerline midpoint for containment testing.
                    if (ContainsPoint(row.Box, frame.Cx, frame.Cy, frame.Cz)) {
                        var ekey = (s.Source, row.ElementId);
                        if (!enclosingCandidates.TryGetValue(ekey, out var entry)) {
                            enclosingCandidates[ekey] = (s, [pi], row.Box);
                        } else {
                            entry.RowIndices.Add(pi);
                            enclosingCandidates[ekey] = (s, entry.RowIndices, UnionAabb(entry.Box, row.Box));
                        }
                    }

                    if (!row.Box.Overlaps(reachBox)) {
                        skipped++;
                        continue;
                    }

                    var elemBest = clearanceFt;
                    (double X, double Y, double Z) elemAt = (frame.Cx, frame.Cy, frame.Cz);
                    var elemHit = false;
                    var tStart = starts[pi];
                    var tEnd = starts[pi + 1];
                    for (var k = tStart; k < tEnd; k++) {
                        examined++;
                        var d = Geom.BoxTriangle(in frame, in tris[k], elemBest, out var cp);
                        if (d >= elemBest) continue;
                        elemBest = d;
                        elemAt = cp;
                        elemHit = true;
                    }

                    if (!elemHit) continue;

                    _ = cats.Add(row.Category);
                    var key = (s.Source, row.ElementId);
                    var rel = elemBest < 0 ? "HIT" : "NEAR";
                    if (!witnesses.TryGetValue(key, out var existing)) {
                        witnesses[key] = new WitnessAccumulator {
                            Handle = s.HandleFor(row),
                            Relation = rel,
                            DistanceFt = elemBest,
                            ClosestPoint = elemAt,
                            MinZ = row.Box.MinZ,
                            MaxZ = row.Box.MaxZ,
                        };
                    } else {
                        existing.MinZ = Math.Min(existing.MinZ, row.Box.MinZ);
                        existing.MaxZ = Math.Max(existing.MaxZ, row.Box.MaxZ);
                        if (elemBest < existing.DistanceFt) {
                            existing.DistanceFt = elemBest;
                            existing.ClosestPoint = elemAt;
                            existing.Relation = rel;
                            existing.Handle = s.HandleFor(row);
                        }
                    }
                }
            }

            // Pass 2: closed-manifold containment test on enclosing AABB candidates not already surface-HIT.
            var hasNonManifoldEnclosure = false;
            foreach (var (key, entry) in enclosingCandidates) {
                if (witnesses.TryGetValue(key, out var already) && already.DistanceFt < 0) continue;

                var elemTris = new List<Tri>();
                foreach (var pi in entry.RowIndices) {
                    var tStart = entry.Source.Starts[pi];
                    var tEnd = entry.Source.Starts[pi + 1];
                    for (var k = tStart; k < tEnd; k++) elemTris.Add(entry.Source.Tris[k]);
                }

                if (!IsClosedManifold(elemTris)) {
                    hasNonManifoldEnclosure = true;
                    continue;
                }

                if (!IsPointInsideClosedMesh(frame.Cx, frame.Cy, frame.Cz, elemTris, entry.Box)) continue;

                // Segment centerline lies strictly inside a closed solid: compute exact distance to enclosing shell.
                var wallDist = double.PositiveInfinity;
                (double X, double Y, double Z) wallAt = (frame.Cx, frame.Cy, frame.Cz);
                for (var k = 0; k < elemTris.Count; k++) {
                    examined++;
                    var t = elemTris[k];
                    var d = Geom.BoxTriangle(in frame, in t, wallDist, out var cp);
                    if (d < wallDist) {
                        wallDist = d;
                        wallAt = cp;
                    }
                }

                var primaryRow = entry.Source.Prims[entry.RowIndices[0]];
                _ = cats.Add(primaryRow.Category);
                var negGap = wallDist <= 0 ? Math.Min(wallDist, -1e-6) : -Math.Max(wallDist, 1e-6);
                witnesses[key] = new WitnessAccumulator {
                    Handle = entry.Source.HandleFor(primaryRow),
                    Relation = "INSIDE",
                    DistanceFt = negGap,
                    ClosestPoint = wallAt,
                    MinZ = entry.Box.MinZ,
                    MaxZ = entry.Box.MaxZ,
                };
            }

            // Pass 3: rank distinct witnesses and emit honest verdict.
            var ranked = witnesses.Values
                .OrderBy(w => w.DistanceFt)
                .ThenBy(w => w.Handle.ElementId)
                .ToList();
            var keptWitnesses = ranked.Take(maxWitnesses)
                .Select(w => new SweepWitness(
                    w.Handle,
                    w.Relation,
                    Math.Round(w.DistanceFt, 6),
                    [Math.Round(w.ClosestPoint.X, 6), Math.Round(w.ClosestPoint.Y, 6), Math.Round(w.ClosestPoint.Z, 6)],
                    [Math.Round(w.MinZ, 3), Math.Round(w.MaxZ, 3)],
                    w.Handle.Category))
                .ToArray();

            if (ranked.Count > 0) {
                var first = ranked[0];
                if (first.DistanceFt < 0) {
                    var isInside = first.Relation == "INSIDE";
                    segments.Add(new SweepSegment(
                        i,
                        "HIT",
                        Math.Round(first.DistanceFt, 6),
                        first.Handle,
                        [first.ClosestPoint.X, first.ClosestPoint.Y, first.ClosestPoint.Z],
                        isInside ? "contained" : "observed",
                        isInside ? "inside-solid" : "surface-hit",
                        keptWitnesses,
                        ranked.Count,
                        null));
                } else {
                    var gapRounded = Math.Round(first.DistanceFt, 6);
                    var reason = hasNonManifoldEnclosure ? "non-manifold-enclosure"
                        : !coverageComplete ? "incomplete-coverage"
                        : "within-clearance";
                    segments.Add(new SweepSegment(
                        i,
                        "NEAR",
                        gapRounded,
                        first.Handle,
                        [first.ClosestPoint.X, first.ClosestPoint.Y, first.ClosestPoint.Z],
                        "observed",
                        reason,
                        keptWitnesses,
                        ranked.Count,
                        gapRounded));
                }
            } else if (hasNonManifoldEnclosure) {
                segments.Add(new SweepSegment(
                    i,
                    "UNKNOWN",
                    null,
                    null,
                    null,
                    "none-observed",
                    "non-manifold-enclosure",
                    [],
                    0,
                    null));
            } else if (!coverageComplete) {
                segments.Add(new SweepSegment(
                    i,
                    "UNKNOWN",
                    null,
                    null,
                    null,
                    "none-observed",
                    "incomplete-coverage",
                    [],
                    0,
                    null));
            } else {
                // Coverage is complete, no surface within clearance, and not enclosed by any solid: certify CLEAR.
                var bestMiss = double.PositiveInfinity;
                Handle? missHandle = null;
                (double X, double Y, double Z)? missAt = null;
                foreach (var s in sources) {
                    var prims = s.Prims;
                    var hit = s.Bvh.ClosestToBox(
                        in frame, bestMiss, pi => filter.Wants(prims[pi], s.DocumentKey, s.Placement),
                        out var gap, out var at, out var ex);
                    examined += ex;
                    if (hit < 0 || gap >= bestMiss) continue;
                    bestMiss = gap;
                    var row = prims[s.Bvh.Triangle(hit).Prim];
                    missHandle = s.HandleFor(row);
                    missAt = at;
                    _ = cats.Add(row.Category);
                }

                var minClearance = missHandle is not null
                    ? Math.Round(bestMiss, 6)
                    : Math.Round(clearanceFt, 6);
                segments.Add(new SweepSegment(
                    i,
                    "CLEAR",
                    missHandle is not null ? minClearance : null,
                    missHandle,
                    missAt is { } ma ? [ma.X, ma.Y, ma.Z] : null,
                    missHandle is not null ? "nearest-miss" : "none-observed",
                    "certified-clear",
                    [],
                    0,
                    minClearance));
            }
        }

        sw.Stop();
        return new SweepAnswer(
            evidence,
            new Searched(sources.Count, cats.Count, candidates, examined, skipped),
            segments,
            Math.Round(sw.Elapsed.TotalMilliseconds, 3));
    }

    /// <summary>
    ///     Closed-manifold (zero-boundary) test on an element's triangle mesh: requires at least 4 non-degenerate
    ///     triangles and every undirected quantized edge incident on an even number of triangles (2 for a strict
    ///     2-manifold solid; even >= 2 for kissing multi-solid elements). Any open boundary edge returns false.
    /// </summary>
    internal static bool IsClosedManifold(IReadOnlyList<Tri> tris) {
        if (tris.Count < 4) return false;
        var edges = new Dictionary<(QuantizedVertex, QuantizedVertex), int>(tris.Count * 2);
        var nonDegenerate = 0;

        for (var i = 0; i < tris.Count; i++) {
            var t = tris[i];
            var v0 = QuantizedVertex.From(t.A);
            var v1 = QuantizedVertex.From(t.B);
            var v2 = QuantizedVertex.From(t.C);
            if (v0 == v1 || v1 == v2 || v2 == v0) continue;
            nonDegenerate++;
            AddEdge(edges, v0, v1);
            AddEdge(edges, v1, v2);
            AddEdge(edges, v2, v0);
        }

        if (nonDegenerate < 4 || edges.Count == 0) return false;
        foreach (var count in edges.Values)
            if ((count & 1) != 0) return false;
        return true;

        static void AddEdge(Dictionary<(QuantizedVertex, QuantizedVertex), int> map, QuantizedVertex a, QuantizedVertex b) {
            var key = a.CompareTo(b) < 0 ? (a, b) : (b, a);
            map.TryGetValue(key, out var count);
            map[key] = count + 1;
        }
    }

    /// <summary>
    ///     Exact odd-even ray-parity containment test for a point against a verified closed-manifold mesh.
    ///     Casts non-axis-aligned rays, discards any ray that grazes a triangle edge/vertex, and takes a
    ///     majority vote across up to 3 clean rays.
    /// </summary>
    internal static bool IsPointInsideClosedMesh(double px, double py, double pz, IReadOnlyList<Tri> tris, Aabb box) {
        var dx = box.MaxX - box.MinX;
        var dy = box.MaxY - box.MinY;
        var dz = box.MaxZ - box.MinZ;
        var rayLen = Math.Sqrt((dx * dx) + (dy * dy) + (dz * dz)) + 10.0;

        var cleanRays = 0;
        var insideVotes = 0;
        for (var r = 0; r < ContainmentRayDirs.Length && cleanRays < 3; r++) {
            var dir = ContainmentRayDirs[r];
            var ex = px + (dir.X * rayLen);
            var ey = py + (dir.Y * rayLen);
            var ez = pz + (dir.Z * rayLen);
            var hits = 0;
            var grazing = false;

            for (var i = 0; i < tris.Count; i++) {
                var status = RayTriangleParity(px, py, pz, ex, ey, ez, tris[i]);
                if (status < 0) {
                    grazing = true;
                    break;
                }
                hits += status;
            }

            if (grazing) continue;
            cleanRays++;
            if ((hits & 1) == 1) insideVotes++;
        }

        return cleanRays > 0 && insideVotes * 2 > cleanRays;
    }

    /// <summary>Returns 1 for a clean interior hit, 0 for a clean miss, or -1 if the ray grazes an edge/vertex/plane.</summary>
    private static int RayTriangleParity(
        double p0x, double p0y, double p0z,
        double p1x, double p1y, double p1z,
        in Tri t
    ) {
        double ax = t.A.X, ay = t.A.Y, az = t.A.Z;
        double bx = t.B.X, by = t.B.Y, bz = t.B.Z;
        double cx = t.C.X, cy = t.C.Y, cz = t.C.Z;
        double dx = p1x - p0x, dy = p1y - p0y, dz = p1z - p0z;
        double e1x = bx - ax, e1y = by - ay, e1z = bz - az;
        double e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
        double hx = (dy * e2z) - (dz * e2y), hy = (dz * e2x) - (dx * e2z), hz = (dx * e2y) - (dy * e2x);
        var det = (e1x * hx) + (e1y * hy) + (e1z * hz);
        if (Math.Abs(det) < 1e-12) return 0;

        var inv = 1.0 / det;
        double sx = p0x - ax, sy = p0y - ay, sz = p0z - az;
        var u = inv * ((sx * hx) + (sy * hy) + (sz * hz));
        if (u < -1e-6 || u > 1.0 + 1e-6) return 0;

        double qx = (sy * e1z) - (sz * e1y), qy = (sz * e1x) - (sx * e1z), qz = (sx * e1y) - (sy * e1x);
        var v = inv * ((dx * qx) + (dy * qy) + (dz * qz));
        if (v < -1e-6 || u + v > 1.0 + 1e-6) return 0;

        var s = inv * ((e2x * qx) + (e2y * qy) + (e2z * qz));
        if (s <= 0.0 || s > 1.0) return 0;

        if (u < 1e-6 || v < 1e-6 || (1.0 - u - v) < 1e-6) return -1;
        return 1;
    }

    private static bool ContainsPoint(Aabb box, double x, double y, double z) =>
        x >= box.MinX && x <= box.MaxX && y >= box.MinY && y <= box.MaxY && z >= box.MinZ && z <= box.MaxZ;

    private static Aabb UnionAabb(Aabb a, Aabb b) => new(
        Math.Min(a.MinX, b.MinX), Math.Min(a.MinY, b.MinY), Math.Min(a.MinZ, b.MinZ),
        Math.Max(a.MaxX, b.MaxX), Math.Max(a.MaxY, b.MaxY), Math.Max(a.MaxZ, b.MaxZ));

    /// <summary>
    ///     Every triangle overlapping the horizontal slab z0..z1, clipped to it and flattened: the
    ///     exact 2D footprint of the model at that height, per element. Sutherland-Hodgman against
    ///     the two planes, then z is dropped. A piece is convex and has 3 to 5 points because it is
    ///     one triangle cut by two parallel planes.
    ///     <para>
    ///         <paramref name="xyClip" /> rejects, it does not cut: an element whose bounds miss the
    ///         rectangle is skipped, but a surviving piece is still the whole triangle clipping and
    ///         may reach outside. Cutting in xy would emit pieces that are no longer triangle
    ///         clippings, and every consumer of this shape assumes they are. The Document entry reads only the band
    ///         within the clip, so an element is admitted when its own-frame box meets that region; a rotated element
    ///         whose axis-aligned box alone reaches the clip is not (ADR 0025; ruled 2026-10-28, spatial ledger).
    ///     </para>
    /// </summary>
    public static SliceAnswer Slice(Document document, double z0, double z1, Filter? filter = null, Aabb? xyClip = null) =>
        Slice(SpaceWorld.Prepare(document, Slab(z0, z1, xyClip), curves: Curves(filter)), z0, z1, filter, xyClip);

    public static SliceAnswer Slice(
        World world,
        double z0,
        double z1,
        Filter? filter = null,
        Aabb? xyClip = null
    ) {
        filter ??= Filter.Default;
        if (z1 < z0) (z0, z1) = (z1, z0);
        world.Require(Slab(z0, z1, xyClip), filter);
        var sw = System.Diagnostics.Stopwatch.StartNew();


        var touched = world.Partitions.Where(p => filter.Wants(p.Kind)).ToList();
        var cats = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var elements = new List<SliceElement>();
        int candidates = 0, examined = 0, skipped = 0, pieces = 0;

        foreach (var p in touched) {
            var prims = p.Prims;
            var tris = p.Tris;
            var starts = p.Starts;
            for (var i = 0; i < prims.Length; i++) {
                candidates++;
                var row = prims[i];
                if (!p.Wants(filter, row) || row.Box.MaxZ < z0 || row.Box.MinZ > z1
                    || (xyClip is { } clip && !OverlapsXy(row.Box, clip))) {
                    skipped++;
                    continue;
                }

                List<double[]>? mine = null;
                for (var k = starts[i]; k < starts[i + 1]; k++) {
                    var t = tris[k];
                    var lo = Math.Min(t.A.Z, Math.Min(t.B.Z, t.C.Z));
                    var hi = Math.Max(t.A.Z, Math.Max(t.B.Z, t.C.Z));
                    if (hi < z0 || lo > z1) continue;
                    var ring = ClipToSlab(t, z0, z1);
                    if (ring is null) continue;
                    (mine ??= []).Add(ring);
                }

                if (mine is null) {
                    skipped++;
                    continue;
                }

                examined++;
                pieces += mine.Count;
                _ = cats.Add(row.Category);
                elements.Add(new SliceElement(p.HandleFor(row), mine));
            }
        }

        sw.Stop();
        return new SliceAnswer(
            world.EvidenceFor(touched, filter),
            new Searched(touched.Count, cats.Count, candidates, examined, skipped),
            elements,
            pieces,
            Math.Round(sw.Elapsed.TotalMilliseconds, 3));
    }

    private static bool OverlapsXy(Aabb box, Aabb clip) =>
        box.MinX <= clip.MaxX && box.MaxX >= clip.MinX && box.MinY <= clip.MaxY && box.MaxY >= clip.MinY;

    /// <summary>Clips one triangle to z0..z1 and drops z. Null when nothing survives or the piece has
    /// no area, which is the same 2e-8 gate the slice export used.</summary>
    private static double[]? ClipToSlab(Tri t, double z0, double z1) {
        Span<Vector3> buf = stackalloc Vector3[8];
        buf[0] = t.A;
        buf[1] = t.B;
        buf[2] = t.C;
        var n = ClipPlane(buf, 3, (float)z0, true);
        if (n < 3) return null;
        n = ClipPlane(buf, n, (float)z1, false);
        if (n < 3) return null;

        var first = buf[0];
        var hasLength = false;
        for (var i = 1; i < n; i++)
            if (buf[i].X != first.X || buf[i].Y != first.Y) { hasLength = true; break; }
        if (!hasLength) return null;

        var ring = new double[n * 2];
        for (var i = 0; i < n; i++) {
            ring[i * 2] = buf[i].X;
            ring[(i * 2) + 1] = buf[i].Y;
        }

        return ring;
    }

    /// <summary>Sutherland-Hodgman against one horizontal plane, in place. Returns the new count;
    /// a triangle cut by two planes never exceeds five points, and the buffer holds eight.</summary>
    private static int ClipPlane(Span<Vector3> poly, int count, float z, bool keepAbove) {
        Span<Vector3> outp = stackalloc Vector3[8];
        var n = 0;
        for (var i = 0; i < count; i++) {
            var cur = poly[i];
            var prev = poly[(i + count - 1) % count];
            var cIn = keepAbove ? cur.Z >= z : cur.Z <= z;
            var pIn = keepAbove ? prev.Z >= z : prev.Z <= z;
            if (cIn) {
                if (!pIn) outp[n++] = Lerp(prev, cur, z);
                outp[n++] = cur;
            } else if (pIn) {
                outp[n++] = Lerp(prev, cur, z);
            }
        }

        for (var i = 0; i < n; i++) poly[i] = outp[i];
        return n;
    }

    private static Vector3 Lerp(Vector3 a, Vector3 b, float z) {
        var t = (z - a.Z) / (b.Z - a.Z);
        return new Vector3(a.X + ((b.X - a.X) * t), a.Y + ((b.Y - a.Y) * t), z);
    }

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
        world.Require(BatchColumns(points, maxDistanceFt), filter);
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

            double? clearBandFt = null;
            if (ceilingSoffitZ is { } soffit) {
                double? plenumTop = null;
                if (structZ is { } sz && sz > soffit) plenumTop = sz;
                if (mepZ is { } mz && mz > soffit && (plenumTop is null || mz < plenumTop.Value)) plenumTop = mz;
                if (plenumTop is { } top)
                    clearBandFt = Math.Round(top - soffit, 4);
                else if (down is not null)
                    clearBandFt = Math.Round(Math.Max(0.0, soffit - down.Z), 4);
            } else if (down is not null) {
                double? lowestOverhead = null;
                if (structZ is { } sz) lowestOverhead = sz;
                if (mepZ is { } mz && (lowestOverhead is null || mz < lowestOverhead.Value)) lowestOverhead = mz;
                if (up is not null && (lowestOverhead is null || up.Z < lowestOverhead.Value)) lowestOverhead = up.Z;
                if (lowestOverhead is { } overhead)
                    clearBandFt = Math.Round(Math.Max(0.0, overhead - down.Z), 4);
            }

            samples.Add(new ProbePointSample(
                [Math.Round(px, 3), Math.Round(py, 3), Math.Round(pz, 3)],
                down?.Z,
                ceilingSoffitZ,
                structZ,
                mepZ,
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

    private static bool IsStructureCategory(string category) => StructureCategories.Contains(category);

    private static bool IsMepCategory(string category) => MepCategories.Contains(category);
}
