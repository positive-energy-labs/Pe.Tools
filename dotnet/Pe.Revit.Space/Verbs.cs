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
    private const double ManifoldGridScale = 100_000.0; // 1e-5 ft (~0.00012 in); rejects >= 2e-5 ft open seams
    private const double ContactTolFt = 1e-9;

    internal enum ContainmentResult {
        Outside,
        Inside,
        Indeterminate,
    }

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

    private struct EdgeIncidence {
        public int Tri0;
        public sbyte Dir0;
        public int Tri1;
        public sbyte Dir1;
        public int Count;
    }

    private sealed record ManifoldShell(List<Tri> Tris, double SignedVolume, Aabb Box);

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
        var segReachCorners = SweepReach(polyline, widthFt, heightFt, clearanceFt);
        world.RequireCorners(segReachCorners, filter);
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

        // Pre-group ALL filter-passing PrimRows per (Source, ElementId) with per-element union AABB
        // so elements split across multiple PrimRows (e.g. separate face rows) keep their full solid identity.
        var elementGroups = new Dictionary<(int Source, long ElementId), (ManagedSource Source, List<int> RowIndices, Aabb UnionBox)>();
        foreach (var s in sources) {
            var prims = s.Prims;
            for (var pi = 0; pi < prims.Length; pi++) {
                var row = prims[pi];
                if (!filter.Wants(row, s.DocumentKey, s.Placement)) continue;
                var ekey = (s.Source, row.ElementId);
                if (!elementGroups.TryGetValue(ekey, out var entry)) {
                    elementGroups[ekey] = (s, [pi], row.Box);
                } else {
                    entry.RowIndices.Add(pi);
                    elementGroups[ekey] = (s, entry.RowIndices, UnionAabb(entry.UnionBox, row.Box));
                }
            }
        }

        for (var i = 0; i + 1 < polyline.Count; i++) {
            var p0 = polyline[i];
            var p1 = polyline[i + 1];
            // The box is the unpadded profile. Clearance is the cap on the search and the NEAR
            // threshold, not padding on the solid: a gap is always measured to the profile itself.
            var frame = BoxFrame.FromSegment(p0.X, p0.Y, p0.Z, p1.X, p1.Y, p1.Z, widthFt, heightFt);
            var wb = frame.WorldBounds();
            var reachBox = wb.Expand(Math.Max(clearanceFt, 1e-6));

            var witnesses = new Dictionary<(int Source, long ElementId), WitnessAccumulator>();

            // Pass 1: find all distinct elements within clearanceFt (or in exact face contact d <= ContactTolFt).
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
                        // When clearanceFt == 0 and no hit yet, pass a small positive cap so exact face contact
                        // (d == 0) is reported with its contact point rather than pruned by BoxTriangle's `d >= cap`.
                        var queryCap = elemHit ? elemBest : Math.Max(clearanceFt, 1e-6);
                        var d = Geom.BoxTriangle(in frame, in tris[k], queryCap, out var cp);
                        var isContact = d <= ContactTolFt;
                        if (!isContact && d >= clearanceFt) continue;
                        if (elemHit && d >= elemBest) continue;
                        elemBest = d;
                        elemAt = cp;
                        elemHit = true;
                    }

                    if (!elemHit) continue;

                    _ = cats.Add(row.Category);
                    var key = (s.Source, row.ElementId);
                    var rel = elemBest <= ContactTolFt ? "HIT" : "NEAR";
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

            // Pass 2: strict oriented 2-manifold shell decomposition + Van Oosterom-Strackee winding test
            // on every element whose union AABB encloses frame.C and is not already surface-HIT.
            var hasNonManifoldEnclosure = false;
            foreach (var (key, entry) in elementGroups) {
                if (!ContainsPoint(entry.UnionBox, frame.Cx, frame.Cy, frame.Cz)) continue;
                if (witnesses.TryGetValue(key, out var already) && already.DistanceFt <= ContactTolFt) continue;

                var elemTris = new List<Tri>();
                foreach (var pi in entry.RowIndices) {
                    var tStart = entry.Source.Starts[pi];
                    var tEnd = entry.Source.Starts[pi + 1];
                    for (var k = tStart; k < tEnd; k++) elemTris.Add(entry.Source.Tris[k]);
                }

                var containment = EvaluateContainment(frame.Cx, frame.Cy, frame.Cz, elemTris);
                if (containment == ContainmentResult.Indeterminate) {
                    hasNonManifoldEnclosure = true;
                    continue;
                }
                if (containment == ContainmentResult.Outside) continue;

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
                    MinZ = entry.UnionBox.MinZ,
                    MaxZ = entry.UnionBox.MaxZ,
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
                if (first.DistanceFt <= ContactTolFt) {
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
                        hasNonManifoldEnclosure || !coverageComplete ? null : gapRounded));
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
