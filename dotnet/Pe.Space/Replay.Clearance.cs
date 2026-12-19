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
        if (req.Proposal is { } shape) {
            error = ProposalShapes.Validate(shape);
            if (error is not null) return false;
            if (shape.Run is not { Profile.Kind: SpaceProposalProfileKind.Round } run ||
                req.Polyline is not null || req.WidthFt is not null || req.HeightFt is not null || req.ClearanceFt != 0) {
                error = "Proposal clearance requires a round run alone at zero clearance.";
                return false;
            }
            if (!TryParseFilter(req.Filter, out filter, out error)) return false;
            var cylinder = ProposalShapes.RoundProfile(run);
            points = [cylinder.Start, cylinder.End];
            // Only the coverage envelope is rectangular. RoundTriangle decides every contact.
            sweep = new SweepPath(points, 2 * cylinder.Radius, 2 * cylinder.Radius, 0);
            return true;
        }
        return TryParseSweepCore(null, req.Polyline, req.WidthFt ?? 0, req.HeightFt ?? 0, req.ClearanceFt, req.Filter,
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
            : ExecuteSweepCore(ctx, points, sweep!, ctx.Scoped(filter), asSweepKind: false,
                req!.Proposal?.Run is { } run ? ProposalShapes.RoundProfile(run) : null);

    private static SpaceReplayResponse ExecuteSweep(ReplayContext ctx, SweepRequest? req) =>
        !TryParseSweepQuestion(req, out var points, out var sweep, out var filter, out var error)
            ? ctx.Gap(SpaceReplayGapKind.UnsupportedQuestion, error!)
            : ExecuteSweepCore(ctx, points, sweep!, ctx.Scoped(filter), asSweepKind: true);

    private static SpaceReplayResponse ExecuteSweepCore(
        ReplayContext ctx,
        Vec3[] points,
        SweepPath sweep,
        Filter filter,
        bool asSweepKind,
        ProposalShapes.Cylinder? round = null
    ) {
        var askedRules = ctx.BuildAskedRules(filter, sweep.Scope, sweep.Reach);
        if (ctx.VerifyCoverage(sweep.Scope, askedRules) is { } coverageGap) return coverageGap;

        var activeSources = ctx.ActiveSources(filter);
        var clearanceFt = sweep.ClearanceFt;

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

        var unverifiedShell = false;
        for (var segIdx = 0; segIdx < sweep.Segments.Count; segIdx++) {
            var envelope = sweep.Segments[segIdx];
            var segReach = envelope.WorldBounds().Expand(clearanceFt);
            var checkPoints = new[] { envelope.Centre, points[segIdx], points[segIdx + 1] };
            SweepSegment? nearest = null;
            SweepSegment? unknown = null;

            // The nearest hit answers the segment, but only a pass over every candidate can name
            // the subjects. A penetration excuses containment for that primitive alone.
            foreach (var src in activeSources) {
                for (var r = 0; r < src.Rows.Length; r++) {
                    ctx.Cancellation.ThrowIfCancellationRequested();
                    var row = src.Rows[r];
                    if (!row.Box.Overlaps(segReach) || !filter.Wants(row, src.DocumentKey, src.Placement)) continue;
                    var offset = src.RowTriOffsets[r];
                    var gap = clearanceFt;
                    Vec3 closest = default;
                    for (var t = offset; t < offset + row.Triangles; t++) {
                        var triangle = src.Triangles[t];
                        var d = round is { } cylinder
                            ? SweepPath.RoundTriangle(cylinder, triangle, out var pt)
                            : Geom.BoxTriangle(envelope, triangle, gap, out pt);
                        if (d < gap) { gap = d; closest = pt; }
                    }
                    totalExamined += row.Triangles;

                    string? burial = null;
                    if (gap >= 0 && (row.Box.Contains(envelope.Centre) || row.Box.Contains(points[segIdx]) || row.Box.Contains(points[segIdx + 1]))) {
                        // ClassifyPoints returns the first enclosing solid. Restrict its search to this
                        // primitive, sharing the source triangle buffer and its original offsets.
                        var one = src with { Rows = [row], RowTriOffsets = [offset] };
                        var containment = ctx.ClassifyPoints([one], filter, checkPoints);
                        if (containment.Verdict == PointContainmentVerdict.Inside) {
                            gap = Math.Min(-containment.BurialDepthFt, -1e-6);
                            closest = envelope.Centre;
                            burial = containment.Reason ?? "Swept segment lies inside a closed solid.";
                        } else if (containment.Verdict == PointContainmentVerdict.Unknown && gap >= clearanceFt) {
                            unverifiedShell = true;
                            unknown ??= new SweepSegment(segIdx, "UNKNOWN", null, containment.Handle, null,
                                "unverified-enclosing-shell", containment.Reason ?? "Enclosing geometry is not a verified closed solid.");
                        }
                    }
                    if (gap >= clearanceFt) continue;

                    var subject = new SubjectExclusion(src.DocumentKey, src.Placement, row.UniqueId);
                    var handle = src.HandleFor(row);
                    var observed = burial is null ? "surface-witness" : "enclosed-in-solid";
                    var contact = gap < 0 ? "HIT" : "NEAR";
                    var rounded = Math.Round(gap, 6);
                    var point = closest.ToArray();
                    if (!obstructionsBySubject.TryGetValue((subject, row.Proposal), out var prev) || rounded < prev.DistanceFt)
                        obstructionsBySubject[(subject, row.Proposal)] = new SweepObstruction(
                            segIdx, subject, handle, contact, rounded, point, observed);
                    if (nearest is null || rounded < nearest.MinGapFt) {
                        var reason = burial ?? (gap < 0
                            ? "Swept profile intersects obstacle surface."
                            : $"Obstacle surface is {gap:F4} ft away (within {clearanceFt:F4} ft clearance).");
                        nearest = new SweepSegment(segIdx, contact, rounded, handle, point, observed, reason);
                    }
                }
            }

            if (nearest is not null) {
                segments.Add(nearest);
            } else if (unknown is not null) {
                segments.Add(unknown);
            } else if (!ctx.IsNativeVerified) {
                segments.Add(new SweepSegment(segIdx, "UNKNOWN", null, null, null,
                    "unverified-direct-ifc", "Direct IFC geometry is not native-verified; native Revit clearance check is required before certifying CLEAR."));
            } else {
                segments.Add(new SweepSegment(segIdx, "CLEAR", null, null, null,
                    "no-surface-within-clearance", "Cleared all verified surfaces and closed solids."));
            }
        }

        var queryEvidence = ctx.BuildEvidence(sweep.Scope,
            askedRules with { Categories = categories.OrderBy(c => c, StringComparer.OrdinalIgnoreCase).ToArray() })
            .Summarize();
        var complete = ctx.IsNativeVerified && queryEvidence.HasCompleteCoverage();
        var hasBlocked = segments.Any(s => s.Verdict is "HIT" or "NEAR");
        var hasUnknown = segments.Any(s => s.Verdict == "UNKNOWN");
        var verdict = hasBlocked
            ? (complete ? SweepClearanceVerdict.FullBlocked : SweepClearanceVerdict.SampledGap)
            : hasUnknown || !ctx.IsNativeVerified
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
            verdict, minClearanceFt, obstructions,
            AttributionIncomplete: !complete || unverifiedShell || obstructionsBySubject.Count > MaxObstructions);
        return asSweepKind ? ctx.Answered(sweep: answer) : ctx.Answered(clearance: answer);
    }
}
