using Pe.Space.Routing;

namespace Pe.Space;

public static partial class SpaceReplay {
    private static bool TryParseRoute(RouteRequest? routeRequest, out CorridorRouter? router, out string? error) {
        router = null;
        if (routeRequest is null) { error = "Route question requires a RouteRequest payload."; return false; }
        try {
            router = new CorridorRouter(routeRequest);
            error = null;
            return true;
        } catch (ArgumentException ex) {
            error = ex.Message;
            return false;
        }
    }

    private static SpaceReplayResponse ExecuteRoute(ReplayContext ctx, RouteRequest? routeRequest) {
        if (!TryParseRoute(routeRequest, out var parsedRouter, out var error))
            return ctx.Gap(SpaceReplayGapKind.UnsupportedQuestion, error!);
        var router = parsedRouter!;

        var corridor = router.Corridor;
        var askedRules = ctx.BuildAskedRules(Filter.Default, corridor);
        if (ctx.VerifyCoverage(corridor, askedRules) is { } coverageGap) return coverageGap;

        // Reconstruct exact corridor-scoped sources and SpatialEvidence ONLY AFTER proving full reach & zero omissions.
        var connectionSubjects = new HashSet<SubjectExclusion>();
        if (routeRequest!.From.Connection is { } fromConn) connectionSubjects.Add(fromConn);
        if (routeRequest.To.Connection is { } toConn) connectionSubjects.Add(toConn);

        var routeSources = new List<RouteSource<Triangle3>>(ctx.Sources.Count);
        var queryAcquisitions = new List<Acquisition>();
        var survivingCategories = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        foreach (var src in ctx.Sources) {
            var keptRows = new List<PrimRow>();
            var keptTris = new List<Triangle3>();

            foreach (var el in src.Elements) {
                var subject = new SubjectExclusion(src.DocumentKey, src.Placement, el.Ref.SubjectUniqueId);
                var addedShape = ProposalWorld.IsAddedShape(el.Ref);
                if (el.Ref.Outcome == AcquisitionOutcome.Empty && el.Ref.Reason == AcquisitionReason.None) {
                    if (el.PlacedBox is null || el.PlacedBox.Value.Overlaps(corridor))
                        queryAcquisitions.Add(new Acquisition(src.Placement, el.Ref.SubjectUniqueId, el.Ref.Outcome, el.Ref.Reason));
                    continue;
                }

                // Only include mesh/solid rows overlapping the requested corridor (or named port connections).
                var includeElement = connectionSubjects.Contains(subject);
                var elementRows = new List<(PrimRow Row, int TriOffset)>();
                for (var r = el.RowStart; r < el.RowStart + el.RowCount; r++) {
                    var row = src.Rows[r];
                    if (row.Kind == PrimKind.Curve2D) continue;
                    if (includeElement || row.Box.Overlaps(corridor))
                        elementRows.Add((row, src.RowTriOffsets[r]));
                }
                if (elementRows.Count == 0) continue;

                if (!addedShape)
                    queryAcquisitions.Add(new Acquisition(src.Placement, el.Ref.SubjectUniqueId, AcquisitionOutcome.Acquired, AcquisitionReason.None));
                foreach (var (row, triOffset) in elementRows) {
                    var prim = keptRows.Count;
                    keptRows.Add(row);
                    survivingCategories.Add(row.Category);
                    for (var t = triOffset; t < triOffset + row.Triangles; t++)
                        keptTris.Add(src.Triangles[t] with { Prim = prim });
                }
            }

            routeSources.Add(new RouteSource<Triangle3>(
                src.Index, src.Kind, src.Placement, src.DocumentKey, keptRows.ToArray(), keptTris.ToArray()));
        }

        var queryEvidence = ctx.BuildEvidence(corridor,
            askedRules with { Categories = survivingCategories.OrderBy(c => c, StringComparer.OrdinalIgnoreCase).ToArray() },
            queryAcquisitions);
        var answer = router.Solve(queryEvidence, routeSources, () => queryEvidence.Sources, ctx.Cancellation);
        return ctx.Answered(route: answer with { TotalMs = ctx.Clock.Elapsed.TotalMilliseconds });
    }

    private static bool TryParseClearance(
        SweepClearanceRequest? req,
        out Vec3[] points,
        out SweepPath? sweep,
        out Filter filter,
        out string? error
    ) {
        points = [];
        sweep = null;
        filter = Filter.Default;
        if (req is null) { error = "Clearance question requires a SweepClearanceRequest payload."; return false; }
        return TryParseSweepCore(null, req.Polyline, req.WidthFt, req.HeightFt, req.ClearanceFt, req.Filter,
            out points, out sweep, out filter, out error);
    }

    private static bool TryParseSweepQuestion(
        SweepRequest? req,
        out Vec3[] points,
        out SweepPath? sweep,
        out Filter filter,
        out string? error
    ) {
        points = [];
        sweep = null;
        filter = Filter.Default;
        if (req is null) { error = "Sweep question requires a SweepRequest payload."; return false; }
        if (!TryResolveBoxRegion(req.Region, out var admitBox, out error)) return false;
        return TryParseSweepCore(admitBox, req.Polyline, req.WidthFt, req.HeightFt, req.ClearanceFt, req.Filter,
            out points, out sweep, out filter, out error);
    }

    private static bool TryParseSweepCore(
        Aabb? admitRegion,
        double[][]? polyline,
        double widthFt,
        double heightFt,
        double clearanceFt,
        FilterRequest? filterRequest,
        out Vec3[] points,
        out SweepPath? sweep,
        out Filter filter,
        out string? error
    ) {
        points = [];
        sweep = null;
        filter = Filter.Default;
        if (polyline is not { Length: >= 2 } || !TryReadPoints(polyline, out points)
            || !IsPositive(widthFt) || !IsPositive(heightFt) || !IsNonNegative(clearanceFt)) {
            error = "Sweep requires at least two finite points, positive width/height, and nonnegative clearance.";
            return false;
        }
        if (admitRegion is { } admit) {
            foreach (var p in points) {
                if (!admit.Contains(p)) {
                    error = $"Sweep point ({p.X:0.###}, {p.Y:0.###}, {p.Z:0.###}) lies outside the declared region.";
                    return false;
                }
            }
        }
        if (!TryParseFilter(filterRequest, out filter, out error)) return false;
        sweep = new SweepPath(points, widthFt, heightFt, clearanceFt);
        return true;
    }

    private static SpaceReplayResponse ExecuteClearance(ReplayContext ctx, SweepClearanceRequest? req) =>
        !TryParseClearance(req, out var points, out var sweep, out var filter, out var error)
            ? ctx.Gap(SpaceReplayGapKind.UnsupportedQuestion, error!)
            : ExecuteSweepCore(ctx, points, sweep!, ctx.Scoped(filter), req!.ClearanceFt, asSweepKind: false);

    private static SpaceReplayResponse ExecuteSweep(ReplayContext ctx, SweepRequest? req) =>
        !TryParseSweepQuestion(req, out var points, out var sweep, out var filter, out var error)
            ? ctx.Gap(SpaceReplayGapKind.UnsupportedQuestion, error!)
            : ExecuteSweepCore(ctx, points, sweep!, ctx.Scoped(filter), req!.ClearanceFt, asSweepKind: true);

    private static SpaceReplayResponse ExecuteSweepCore(
        ReplayContext ctx,
        Vec3[] points,
        SweepPath sweep,
        Filter filter,
        double clearanceFt,
        bool asSweepKind
    ) {
        var askedRules = ctx.BuildAskedRules(filter, sweep.Scope, sweep.Reach);
        if (ctx.VerifyCoverage(sweep.Scope, askedRules) is { } coverageGap) return coverageGap;

        var activeSources = ctx.ActiveSources(filter);
        var trees = activeSources.Select(s => Bvh<Triangle3>.Build(s.Triangles)).ToArray();

        var totalCandidates = 0;
        var totalExamined = 0;
        var totalSkipped = 0;
        var categories = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        foreach (var src in activeSources) {
            foreach (var row in src.Rows) {
                if (filter.Wants(row, src.DocumentKey, src.Placement)) {
                    totalCandidates++;
                    categories.Add(row.Category);
                } else {
                    totalSkipped++;
                }
            }
        }

        const int MaxObstructions = 64;
        var segments = new List<SweepSegment>(sweep.Segments.Count);
        // Keyed by subject AND proposal: two added shapes share the empty subject and stay distinct obstructions.
        var obstructionsBySubject = new Dictionary<(SubjectExclusion, string?), SweepObstruction>();

        void RecordObstruction(int segIdx, ReplayedSource src, PrimRow row, string verdict, double distFt, double[]? closestPoint, string surfaceObs) {
            var subject = new SubjectExclusion(src.DocumentKey, src.Placement, row.UniqueId);
            var rounded = Math.Round(distFt, 6);
            if (!obstructionsBySubject.TryGetValue((subject, row.Proposal), out var prev) || rounded < prev.DistanceFt) {
                obstructionsBySubject[(subject, row.Proposal)] = new SweepObstruction(
                    segIdx, subject, src.HandleFor(row), verdict, rounded, closestPoint, surfaceObs);
            }
        }

        void CollectSegmentSurfaceObstructions(int segIdx) {
            var obb = sweep.Segments[segIdx];
            var segReach = obb.WorldBounds().Expand(clearanceFt);
            foreach (var src in activeSources) {
                for (var r = 0; r < src.Rows.Length; r++) {
                    var candRow = src.Rows[r];
                    if (!filter.Wants(candRow, src.DocumentKey, src.Placement) || !candRow.Box.Overlaps(segReach)) continue;
                    var bestRowGap = clearanceFt;
                    Vec3 bestRowPt = default;
                    var triStart = src.RowTriOffsets[r];
                    var triEnd = triStart + candRow.Triangles;
                    for (var t = triStart; t < triEnd; t++) {
                        var d = Geom.BoxTriangle(obb, src.Triangles[t], bestRowGap, out var pt);
                        if (d < bestRowGap) { bestRowGap = d; bestRowPt = pt; }
                    }
                    if (bestRowGap < clearanceFt) {
                        RecordObstruction(segIdx, src, candRow, bestRowGap < 0 ? "HIT" : "NEAR",
                            bestRowGap, bestRowPt.ToArray(), "surface-witness");
                    }
                }
            }
        }

        void RecordSurfaceHit(int segIdx, SurfaceHit witness, ReplayedSource src) {
            var row = src.Rows[witness.Prim];
            var cp = witness.Point.ToArray();
            var reason = witness.Gap < 0
                ? "Swept profile intersects obstacle surface."
                : $"Obstacle surface is {witness.Gap:F4} ft away (within {clearanceFt:F4} ft clearance).";
            segments.Add(new SweepSegment(segIdx, witness.Verdict, Math.Round(witness.Gap, 6), src.HandleFor(row), cp, "surface-witness", reason));
            RecordObstruction(segIdx, src, row, witness.Verdict, witness.Gap, cp, "surface-witness");
            CollectSegmentSurfaceObstructions(segIdx);
        }

        for (var segIdx = 0; segIdx < sweep.Segments.Count; segIdx++) {
            ctx.Cancellation.ThrowIfCancellationRequested();
            SurfaceHit? bestHit = null;
            ReplayedSource? bestSource = null;

            for (var sIdx = 0; sIdx < activeSources.Count; sIdx++) {
                var src = activeSources[sIdx];
                var hit = sweep.Nearest(segIdx, trees[sIdx], prim => filter.Wants(src.Rows[prim], src.DocumentKey, src.Placement), out var examined);
                totalExamined += examined;
                if (hit is { } h && (bestHit is null || h.Gap < bestHit.Value.Gap)) { bestHit = h; bestSource = src; }
            }

            if (bestHit is { } witness && bestSource is not null && witness.Gap < 0) {
                RecordSurfaceHit(segIdx, witness, bestSource);
                continue;
            }

            // Always run closed-solid containment when no penetrating (Gap < 0) surface hit exists so a buried
            // profile whose clearance reaches an enclosing face reports negative burial depth, never positive NEAR.
            var checkPoints = new[] { sweep.Segments[segIdx].Centre, points[segIdx], points[segIdx + 1] };
            var containment = ctx.ClassifyPoints(activeSources, filter, checkPoints);
            if (containment.Verdict == PointContainmentVerdict.Inside && containment.Subject is { } subj && containment.Handle is { } enclosedHandle) {
                var centre = sweep.Segments[segIdx].Centre.ToArray();
                var signedDepth = Math.Min(Math.Round(-containment.BurialDepthFt, 6), -1e-6);
                segments.Add(new SweepSegment(segIdx, "HIT", signedDepth, enclosedHandle, centre,
                    "enclosed-in-solid", containment.Reason ?? "Swept segment lies inside a closed solid."));
                if (!obstructionsBySubject.TryGetValue((subj, enclosedHandle.Proposal), out var prev) || signedDepth < prev.DistanceFt)
                    obstructionsBySubject[(subj, enclosedHandle.Proposal)] = new SweepObstruction(segIdx, subj, enclosedHandle, "HIT", signedDepth, centre, "enclosed-in-solid");
                if (bestHit is not null) CollectSegmentSurfaceObstructions(segIdx);
            } else if (bestHit is { } nearWitness && bestSource is not null) {
                RecordSurfaceHit(segIdx, nearWitness, bestSource);
            } else if (containment.Verdict == PointContainmentVerdict.Unknown) {
                segments.Add(new SweepSegment(segIdx, "UNKNOWN", null, containment.Handle, null,
                    "unverified-enclosing-shell", containment.Reason ?? "Enclosing geometry is not a verified closed solid."));
            } else {
                segments.Add(new SweepSegment(segIdx, "CLEAR", null, null, null,
                    "no-surface-within-clearance", "Cleared all verified surfaces and closed solids."));
            }
        }

        var queryEvidence = ctx.BuildEvidence(sweep.Scope,
            askedRules with { Categories = categories.OrderBy(c => c, StringComparer.OrdinalIgnoreCase).ToArray() })
            .Summarize();
        var complete = queryEvidence.HasCompleteCoverage();
        var hasBlocked = segments.Any(s => s.Verdict is "HIT" or "NEAR");
        var hasUnknown = segments.Any(s => s.Verdict == "UNKNOWN");
        var verdict = hasBlocked
            ? (complete ? SweepClearanceVerdict.FullBlocked : SweepClearanceVerdict.SampledGap)
            : hasUnknown
                ? SweepClearanceVerdict.Unknown
                : (complete ? SweepClearanceVerdict.FullClear : SweepClearanceVerdict.SampledGap);

        var obstructions = obstructionsBySubject.Values
            .OrderBy(o => o.DistanceFt)
            .ThenBy(o => o.SegmentIndex)
            .Take(MaxObstructions)
            .ToArray();
        double? minClearanceFt = obstructions.Length > 0 ? obstructions[0].DistanceFt : null;

        var searched = new Searched(activeSources.Count, categories.Count, totalCandidates, totalExamined, totalSkipped);
        var answer = new SweepAnswer(queryEvidence, searched, segments, Math.Round(ctx.Clock.Elapsed.TotalMilliseconds, 3),
            verdict, minClearanceFt, obstructions);
        return asSweepKind ? ctx.Answered(sweep: answer) : ctx.Answered(clearance: answer);
    }
}
