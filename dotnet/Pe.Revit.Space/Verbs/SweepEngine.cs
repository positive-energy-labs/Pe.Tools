namespace Pe.Revit.Space;

public static partial class Verbs {
    private const double ContactTolFt = 1e-9;

    private sealed class WitnessAccumulator {
        public required Handle Handle { get; set; }
        public required string Relation { get; set; }
        public double DistanceFt { get; set; }
        public (double X, double Y, double Z) ClosestPoint { get; set; }
        public double MinZ { get; set; }
        public double MaxZ { get; set; }
    }

    /// <summary>Every point within clearance of a segment's profile box lies inside that box grown by it.</summary>
    private static List<XYZ[]> SweepReach(IReadOnlyList<XYZ> polyline, double widthFt, double heightFt, double clearanceFt) =>
        Enumerable.Range(0, Math.Max(0, polyline.Count - 1))
            .Select(i => Obb.FromSegment(polyline[i], polyline[i + 1], widthFt, heightFt).Corners(clearanceFt)).ToList();

    private static Aabb Bounds(IEnumerable<XYZ[]> boxes) => boxes.SelectMany(corners => corners)
        .Aggregate(Aabb.Empty, (box, p) => new Aabb(Math.Min(box.MinX, p.X), Math.Min(box.MinY, p.Y), Math.Min(box.MinZ, p.Z),
            Math.Max(box.MaxX, p.X), Math.Max(box.MaxY, p.Y), Math.Max(box.MaxZ, p.Z)));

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

    private static bool ContainsPoint(Aabb box, double x, double y, double z) =>
        x >= box.MinX && x <= box.MaxX && y >= box.MinY && y <= box.MaxY && z >= box.MinZ && z <= box.MaxZ;

    private static Aabb UnionAabb(Aabb a, Aabb b) => new(
        Math.Min(a.MinX, b.MinX), Math.Min(a.MinY, b.MinY), Math.Min(a.MinZ, b.MinZ),
        Math.Max(a.MaxX, b.MaxX), Math.Max(a.MaxY, b.MaxY), Math.Max(a.MaxZ, b.MaxZ));
}
