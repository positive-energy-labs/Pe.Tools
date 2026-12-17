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
        out SubjectExclusion? launchElement,
        out string? error
    ) {
        points = [];
        sweep = null;
        filter = Filter.Default;
        launchElement = null;
        if (req is null) { error = "Clearance question requires a SweepClearanceRequest payload."; return false; }
        return TryParseSweepCore(null, req.Polyline, req.WidthFt, req.HeightFt, req.ClearanceFt, req.Filter, req.LaunchElement,
            out points, out sweep, out filter, out launchElement, out error);
    }

    private static bool TryParseSweepQuestion(
        SweepRequest? req,
        out Vec3[] points,
        out SweepPath? sweep,
        out Filter filter,
        out SubjectExclusion? launchElement,
        out string? error
    ) {
        points = [];
        sweep = null;
        filter = Filter.Default;
        launchElement = null;
        if (req is null) { error = "Sweep question requires a SweepRequest payload."; return false; }
        if (!TryResolveBoxRegion(req.Region, out var admitBox, out error)) return false;
        return TryParseSweepCore(admitBox, req.Polyline, req.WidthFt, req.HeightFt, req.ClearanceFt, req.Filter, req.LaunchElement,
            out points, out sweep, out filter, out launchElement, out error);
    }

    private static bool TryParseSweepCore(
        Aabb? admitRegion,
        double[][]? polyline,
        double widthFt,
        double heightFt,
        double clearanceFt,
        FilterRequest? filterRequest,
        SubjectExclusion? rawLaunchElement,
        out Vec3[] points,
        out SweepPath? sweep,
        out Filter filter,
        out SubjectExclusion? launchElement,
        out string? error
    ) {
        points = [];
        sweep = null;
        filter = Filter.Default;
        launchElement = null;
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
        if (rawLaunchElement is not null) {
            if (string.IsNullOrWhiteSpace(rawLaunchElement.DocumentKey)
                || rawLaunchElement.Placement is null
                || string.IsNullOrWhiteSpace(rawLaunchElement.Placement.HostDocumentKey)
                || string.IsNullOrWhiteSpace(rawLaunchElement.SubjectUniqueId)) {
                error = "Launch element must name a documentKey, placement, and subjectUniqueId.";
                return false;
            }
            launchElement = rawLaunchElement;
        }
        sweep = new SweepPath(points, widthFt, heightFt, clearanceFt);
        return true;
    }

    private static SpaceReplayResponse ExecuteClearance(ReplayContext ctx, SweepClearanceRequest? req) =>
        !TryParseClearance(req, out var points, out var sweep, out var filter, out var launchElement, out var error)
            ? ctx.Gap(SpaceReplayGapKind.UnsupportedQuestion, error!)
            : ExecuteSweepCore(ctx, points, sweep!, filter, launchElement, req!.ClearanceFt, asSweepKind: false);

    private static SpaceReplayResponse ExecuteSweep(ReplayContext ctx, SweepRequest? req) =>
        !TryParseSweepQuestion(req, out var points, out var sweep, out var filter, out var launchElement, out var error)
            ? ctx.Gap(SpaceReplayGapKind.UnsupportedQuestion, error!)
            : ExecuteSweepCore(ctx, points, sweep!, filter, launchElement, req!.ClearanceFt, asSweepKind: true);

    private static SpaceReplayResponse ExecuteSweepCore(
        ReplayContext ctx,
        Vec3[] points,
        SweepPath sweep,
        Filter filter,
        SubjectExclusion? launchElement,
        double clearanceFt,
        bool asSweepKind
    ) {
        var askedRules = ctx.BuildAskedRules(filter, sweep.Scope, sweep.Reach);
        if (ctx.VerifyCoverage(sweep.Scope, askedRules) is { } coverageGap) return coverageGap;

        var launchEval = new LaunchEvaluation(LaunchDecision.None);
        if (launchElement is not null) {
            var launchRows = new List<LaunchRow>();
            foreach (var src in ctx.Sources) {
                if (src.DocumentKey != launchElement.DocumentKey || src.Placement != launchElement.Placement) continue;
                for (var r = 0; r < src.Rows.Length; r++) {
                    var row = src.Rows[r];
                    if (row.UniqueId != launchElement.SubjectUniqueId || row.Triangles <= 0) continue;
                    if (row.Kind is not (PrimKind.Solid or PrimKind.Mesh)) continue;
                    launchRows.Add(new LaunchRow(row, new ArraySegment<Triangle3>(src.Triangles, src.RowTriOffsets[r], row.Triangles)));
                }
            }
            launchEval = SweepLaunch.EvaluateStartCapExit(points, sweep, launchRows);
            if (launchRows.Count == 0) {
                return ctx.Gap(SpaceReplayGapKind.Omitted, launchEval.Reason!, RegionGap.Omitted,
                    placement: launchElement.Placement, subjectUniqueId: launchElement.SubjectUniqueId);
            }
        }

        bool IsLaunchRow(ReplayedSource src, PrimRow row) =>
            launchElement is not null
            && src.DocumentKey == launchElement.DocumentKey
            && src.Placement == launchElement.Placement
            && row.UniqueId == launchElement.SubjectUniqueId;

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
        var obstructionsBySubject = new Dictionary<SubjectExclusion, SweepObstruction>();

        void RecordObstruction(int segIdx, ReplayedSource src, PrimRow row, string verdict, double distFt, double[]? closestPoint, string surfaceObs) {
            var subject = new SubjectExclusion(src.DocumentKey, src.Placement, row.UniqueId);
            var rounded = Math.Round(distFt, 6);
            if (!obstructionsBySubject.TryGetValue(subject, out var prev) || rounded < prev.DistanceFt) {
                obstructionsBySubject[subject] = new SweepObstruction(
                    segIdx, subject, src.HandleFor(row), verdict, rounded, closestPoint, surfaceObs);
            }
        }

        for (var segIdx = 0; segIdx < sweep.Segments.Count; segIdx++) {
            ctx.Cancellation.ThrowIfCancellationRequested();
            var exemptLaunch = segIdx == 0 && launchEval.Decision == LaunchDecision.ExemptSegment0;
            SurfaceHit? bestHit = null;
            ReplayedSource? bestSource = null;

            for (var sIdx = 0; sIdx < activeSources.Count; sIdx++) {
                var src = activeSources[sIdx];
                var hit = sweep.Nearest(segIdx, trees[sIdx],
                    prim => filter.Wants(src.Rows[prim], src.DocumentKey, src.Placement) && !(exemptLaunch && IsLaunchRow(src, src.Rows[prim])),
                    out var examined);
                totalExamined += examined;
                if (hit is { } h && (bestHit is null || h.Gap < bestHit.Value.Gap)) {
                    bestHit = h;
                    bestSource = src;
                }
            }

            if (bestHit is { } witness && bestSource is not null) {
                var row = bestSource.Rows[witness.Prim];
                var handle = bestSource.HandleFor(row);
                var roundedGap = Math.Round(witness.Gap, 6);
                var reason = witness.Verdict == "HIT"
                    ? "Swept profile intersects obstacle surface."
                    : $"Obstacle surface is {witness.Gap:F4} ft away (within {clearanceFt:F4} ft clearance).";
                var cp = witness.Point.ToArray();
                segments.Add(new SweepSegment(segIdx, witness.Verdict, roundedGap, handle, cp, "surface-witness", reason));
                RecordObstruction(segIdx, bestSource, row, witness.Verdict, witness.Gap, cp, "surface-witness");

                // Also collect any additional distinct obstructing subjects on this segment so pins/callers see all blockers.
                var obb = sweep.Segments[segIdx];
                var segReach = obb.WorldBounds().Expand(clearanceFt);
                foreach (var src in activeSources) {
                    for (var r = 0; r < src.Rows.Length; r++) {
                        var candRow = src.Rows[r];
                        if (!filter.Wants(candRow, src.DocumentKey, src.Placement)
                            || (exemptLaunch && IsLaunchRow(src, candRow))
                            || !candRow.Box.Overlaps(segReach)) continue;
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
                continue;
            }

            // No surface hit within clearance: NEVER promote a surface miss inside an enclosing solid to CLEAR!
            var checkPoints = new[] { sweep.Segments[segIdx].Centre, points[segIdx], points[segIdx + 1] };
            var containment = ctx.ClassifyPoints(activeSources, filter, checkPoints, exemptLaunch ? launchElement : null);
            if (containment.Verdict == PointContainmentVerdict.Inside && containment.Subject is { } subj && containment.Handle is { } enclosedHandle) {
                var centre = sweep.Segments[segIdx].Centre.ToArray();
                segments.Add(new SweepSegment(segIdx, "HIT", 0, enclosedHandle, centre,
                    "enclosed-in-solid", containment.Reason ?? "Swept segment lies inside a closed solid."));
                if (!obstructionsBySubject.TryGetValue(subj, out var prev) || 0 < prev.DistanceFt) {
                    obstructionsBySubject[subj] = new SweepObstruction(segIdx, subj, enclosedHandle, "HIT", 0, centre, "enclosed-in-solid");
                }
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
        if (launchEval.Decision == LaunchDecision.Undecidable) {
            var blockedByOther = obstructionsBySubject.Keys.Any(k => k != launchElement);
            if (!blockedByOther) {
                return ctx.Gap(SpaceReplayGapKind.Omitted, launchEval.Reason!, RegionGap.Omitted,
                    placement: launchElement!.Placement, subjectUniqueId: launchElement.SubjectUniqueId);
            }
        }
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
