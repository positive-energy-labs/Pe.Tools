using System.Diagnostics;

namespace Pe.Space;

public static partial class SpaceReplay {
    private static bool TryParseCensus(CensusRequest? req, out Aabb box, out Filter filter, out string? error) {
        box = default;
        filter = Filter.Default;
        if (req is null || !TryReadBox(req.Box, out box, strict: false)) {
            error = "Census requires six ordered finite host-internal-feet bounds.";
            return false;
        }
        return TryParseFilter(req.Filter, out filter, out error);
    }

    private static SpaceReplayResponse ExecuteCensus(ReplayContext ctx, CensusRequest? req) {
        if (!TryParseCensus(req, out var box, out var filter, out var error))
            return ctx.Gap(SpaceReplayGapKind.UnsupportedQuestion, error!);

        filter = ctx.Scoped(filter);
        var askedRules = ctx.BuildAskedRules(filter, box);
        if (ctx.VerifyCoverage(box, askedRules) is { } coverageGap) return coverageGap;

        var activeSources = ctx.ActiveSources(filter);
        var buckets = new Dictionary<(SourceKind, string, PrimKind, string?, string?), (int Elements, int Triangles)>();
        var top = new List<CensusTop>();
        var cats = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        int candidates = 0, examined = 0, skipped = 0;

        foreach (var src in activeSources) {
            ctx.Cancellation.ThrowIfCancellationRequested();
            foreach (var row in src.Rows) {
                candidates++;
                if (!filter.Wants(row, src.DocumentKey, src.Placement) || !row.Box.Overlaps(box)) {
                    skipped++;
                    continue;
                }
                examined++;
                cats.Add(row.Category);
                var key = (src.Kind, row.Category, row.Kind, row.Layer, row.Proposal);
                var cur = buckets.TryGetValue(key, out var v) ? v : (0, 0);
                buckets[key] = (cur.Item1 + 1, cur.Item2 + row.Triangles);
                top.Add(new CensusTop(src.HandleFor(row), row.Triangles));
            }
        }

        var queryEvidence = ctx.BuildEvidence(box,
            askedRules with { Categories = cats.OrderBy(c => c, StringComparer.OrdinalIgnoreCase).ToArray() })
            .Summarize();
        var answer = new CensusAnswer(
            queryEvidence,
            new Searched(activeSources.Count, cats.Count, candidates, examined, skipped),
            buckets.Select(kv => new CensusBucket(kv.Key.Item1, kv.Key.Item2, kv.Key.Item3, kv.Value.Elements,
                    kv.Value.Triangles, kv.Key.Item4, kv.Key.Item5))
                .OrderByDescending(b => b.Triangles).ToList(),
            top.OrderByDescending(t => t.Triangles).Take(10).ToList(),
            Math.Round(ctx.Clock.Elapsed.TotalMilliseconds, 3));
        return ctx.Answered(census: answer);
    }

    private static bool TryParseSlice(
        SliceRequest? req,
        out Aabb regionBox,
        out Aabb slab,
        out int maxPieces,
        out Filter filter,
        out string? error
    ) {
        regionBox = default;
        slab = default;
        maxPieces = 0;
        filter = Filter.Default;
        if (req is null) { error = "Slice question requires a SliceRequest payload."; return false; }
        if (!TryResolveBoxRegion(req.Region, out regionBox, out error)) return false;
        if (!ValidCoord(req.Z0) || !ValidCoord(req.Z1) || req.Z1 <= req.Z0
            || req.Z0 < regionBox.MinZ || req.Z1 > regionBox.MaxZ) {
            error = "Slice heights z0 < z1 must be finite and lie inside the region.";
            return false;
        }
        maxPieces = req.MaxPieces ?? 50_000;
        if (maxPieces < 0) { error = "maxPieces must be nonnegative."; return false; }
        if (!TryParseFilter(req.Filter, out filter, out error)) return false;
        slab = HorizontalSlice.Slab(req.Z0, req.Z1, regionBox);
        return true;
    }

    private static SpaceReplayResponse ExecuteSlice(ReplayContext ctx, SliceRequest? req) {
        if (!TryParseSlice(req, out var regionBox, out var slab, out var maxPieces, out var filter, out var error))
            return ctx.Gap(SpaceReplayGapKind.UnsupportedQuestion, error!);

        filter = ctx.Scoped(filter);
        var askedRules = ctx.BuildAskedRules(filter, slab);
        if (ctx.VerifyCoverage(slab, askedRules) is { } coverageGap) return coverageGap;

        var activeSources = ctx.ActiveSources(filter);
        var cats = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var kept = new List<SliceElement>();
        int candidates = 0, examined = 0, skipped = 0, totalPieces = 0, keptPieces = 0;
        var truncated = false;

        foreach (var src in activeSources) {
            ctx.Cancellation.ThrowIfCancellationRequested();
            for (var i = 0; i < src.Rows.Length; i++) {
                candidates++;
                var row = src.Rows[i];
                var triStart = src.RowTriOffsets[i];
                var triEnd = triStart + row.Triangles;
                if (!filter.Wants(row, src.DocumentKey, src.Placement)
                    || HorizontalSlice.Pieces(src.Triangles, triStart, triEnd, row.Box, req!.Z0, req.Z1, regionBox) is not { } mine) {
                    skipped++;
                    continue;
                }
                examined++;
                totalPieces += mine.Count;
                cats.Add(row.Category);
                if (!truncated) {
                    if (keptPieces + mine.Count > maxPieces) {
                        truncated = true;
                    } else {
                        kept.Add(new SliceElement(src.HandleFor(row), mine));
                        keptPieces += mine.Count;
                    }
                }
            }
        }

        var queryEvidence = ctx.BuildEvidence(slab,
            askedRules with { Categories = cats.OrderBy(c => c, StringComparer.OrdinalIgnoreCase).ToArray() })
            .Summarize();
        var answer = new SliceAnswer(
            queryEvidence,
            new Searched(activeSources.Count, cats.Count, candidates, examined, skipped),
            kept, keptPieces, Math.Round(ctx.Clock.Elapsed.TotalMilliseconds, 3),
            Total: totalPieces, Truncated: truncated);
        return ctx.Answered(slice: answer);
    }

    private static bool TryParseProbe(
        ProbeRequest? req,
        out Vec3 at,
        out double maxDistanceFt,
        out ProbePurpose purpose,
        out Aabb column,
        out Filter filter,
        out string? error
    ) {
        at = default;
        maxDistanceFt = 0;
        purpose = ProbePurpose.Obstructions;
        column = default;
        filter = Filter.Default;
        if (req is null) { error = "Probe question requires a ProbeRequest payload."; return false; }
        if (!TryResolveBoxRegion(req.Region, out var regionBox, out error)) return false;
        if (!TryReadPoint(req.At, out at)) { error = "Probe requires a finite 3D point."; return false; }
        if (!regionBox.Contains(at)) {
            error = $"Probe point ({at.X:0.###}, {at.Y:0.###}, {at.Z:0.###}) lies outside the declared region.";
            return false;
        }
        maxDistanceFt = req.MaxDistanceFt ?? 200.0;
        if (!IsPositive(maxDistanceFt)) { error = "maxDistanceFt must be positive and finite."; return false; }
        purpose = req.Purpose ?? ProbePurpose.Obstructions;
        if (!Enum.IsDefined(typeof(ProbePurpose), purpose)) { error = "Unknown ProbePurpose value."; return false; }
        if (!TryParseFilter(req.Filter, out filter, out error)) return false;
        column = VerticalProbe.ProbeScope(new Aabb(at.X, at.Y, 0, at.X, at.Y, 0), at.Z, maxDistanceFt);
        return true;
    }

    private static SpaceReplayResponse ExecuteProbe(ReplayContext ctx, ProbeRequest? req) {
        if (!TryParseProbe(req, out var at, out var maxDistanceFt, out var purpose, out var column, out var filter, out var error))
            return ctx.Gap(SpaceReplayGapKind.UnsupportedQuestion, error!);

        filter = ctx.Scoped(filter);
        var askedRules = ctx.BuildAskedRules(filter, column);
        if (ctx.VerifyCoverage(column, askedRules) is { } coverageGap) return coverageGap;

        IReadOnlyList<double> levelZs = [];
        if (purpose == ProbePurpose.RoomHeights) {
            if (ctx.Snapshot.Levels is not { } levels)
                return ctx.Gap(SpaceReplayGapKind.Omitted,
                    "RoomHeights probe requires host levels in the persisted observation snapshot.", RegionGap.Omitted);
            var hostLevelSource = levels.Sources.FirstOrDefault(s => s.Source == 0);
            if (hostLevelSource is null || hostLevelSource.Status != "loaded" || hostLevelSource.UnavailableLevelIds.Count > 0)
                return ctx.Gap(SpaceReplayGapKind.Omitted,
                    "Host levels in the persisted snapshot are incomplete or unavailable for RoomHeights probe.", RegionGap.Omitted);
            levelZs = levels.Planes
                .SelectMany(p => p.Members)
                .Where(m => m.Source == 0)
                .Select(m => m.ProjectElevationFt)
                .Distinct()
                .OrderBy(z => z)
                .ToArray();
        }

        var activeSources = ctx.ActiveSources(filter);
        var cats = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var candidates = 0;
        ProbeHit? down = null, up = null;

        foreach (var src in activeSources) {
            ctx.Cancellation.ThrowIfCancellationRequested();
            candidates += src.Rows.Length;
            var tree = Bvh<Triangle3>.Build(src.Triangles);
            bool Wants(int pi) => filter.Wants(src.Rows[pi], src.DocumentKey, src.Placement);
            var (below, above) = tree.Probe(at, maxDistanceFt, Wants, purpose, pi => src.Rows[pi].HeightRole, levelZs);
            if (below is { } floor && (down is null || floor.DistanceFt < down.DistanceFt))
                down = Report(src, floor);
            if (above is { } ceiling && (up is null || ceiling.DistanceFt < up.DistanceFt))
                up = Report(src, ceiling);

            ProbeHit Report(ReplayedSource s, RayHit hit) {
                var row = s.Rows[hit.Prim];
                cats.Add(row.Category);
                return new ProbeHit(s.HandleFor(row), Math.Round(hit.DistanceFt, 6), Math.Round(hit.Z, 6));
            }
        }

        var queryEvidence = ctx.BuildEvidence(column,
            askedRules with { Categories = cats.OrderBy(c => c, StringComparer.OrdinalIgnoreCase).ToArray() })
            .Summarize();
        var answer = new ProbeAnswer(
            queryEvidence,
            new Searched(activeSources.Count, cats.Count, candidates, (down is null ? 0 : 1) + (up is null ? 0 : 1), 0),
            down, up, maxDistanceFt, Math.Round(ctx.Clock.Elapsed.TotalMilliseconds, 3), purpose);
        return ctx.Answered(probe: answer);
    }

    private static bool TryParseContainment(
        PointContainmentRequest? req,
        out Vec3 point,
        out Aabb pointBox,
        out Filter filter,
        out string? error
    ) {
        point = default;
        pointBox = default;
        filter = Filter.Default;
        if (req is null || req.Point is not { Length: 3 } || !TryReadPoint(req.Point, out point)) {
            error = "Containment question requires a finite 3D point.";
            return false;
        }
        if (!TryParseFilter(req.Filter, out filter, out error)) return false;
        pointBox = new Aabb(point.X, point.Y, point.Z, point.X, point.Y, point.Z);
        return true;
    }

    private static SpaceReplayResponse ExecuteContainment(ReplayContext ctx, PointContainmentRequest? req) {
        if (!TryParseContainment(req, out var point, out var pointBox, out var filter, out var error))
            return ctx.Gap(SpaceReplayGapKind.UnsupportedQuestion, error!);

        filter = ctx.Scoped(filter);
        var askedRules = ctx.BuildAskedRules(filter, pointBox);
        if (ctx.VerifyCoverage(pointBox, askedRules) is { } coverageGap) return coverageGap;

        var activeSources = ctx.ActiveSources(filter);
        var result = ctx.ClassifyPoints(activeSources, filter, [point]);
        var categories = activeSources.SelectMany(s => s.Rows)
            .Where(r => r.Box.Contains(point))
            .Select(r => r.Category)
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .OrderBy(c => c, StringComparer.OrdinalIgnoreCase)
            .ToArray();

        var queryEvidence = ctx.BuildEvidence(pointBox, askedRules with { Categories = categories });
        var answer = new PointContainmentAnswer(
            queryEvidence, result.Verdict, result.Subject, result.Handle, result.Reason, ctx.Clock.Elapsed.TotalMilliseconds);
        return ctx.Answered(containment: answer);
    }

    private static bool TryParseCorridor(CorridorQueryRequest? req, out Aabb box, out Filter filter, out string? error) {
        box = default;
        filter = Filter.Default;
        if (req is null || !TryReadBox(req.Box, out box, strict: true)) {
            error = "Corridor query requires ordered finite bounds [minX,minY,minZ,maxX,maxY,maxZ] with positive volume.";
            return false;
        }
        return TryParseFilter(req.Filter, out filter, out error);
    }

    private static SpaceReplayResponse ExecuteCorridor(ReplayContext ctx, CorridorQueryRequest? req) {
        if (!TryParseCorridor(req, out var box, out var filter, out var error))
            return ctx.Gap(SpaceReplayGapKind.UnsupportedQuestion, error!);

        filter = ctx.Scoped(filter);
        var askedRules = ctx.BuildAskedRules(filter, box);
        if (ctx.VerifyCoverage(box, askedRules) is { } coverageGap) return coverageGap;

        var activeSources = ctx.ActiveSources(filter);
        var obstacles = new List<CorridorObstacle>();
        var categories = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var candidates = 0;
        var skipped = 0;

        foreach (var src in activeSources) {
            ctx.Cancellation.ThrowIfCancellationRequested();
            foreach (var row in src.Rows) {
                if (!filter.Wants(row, src.DocumentKey, src.Placement)) {
                    skipped++;
                    continue;
                }
                candidates++;
                if (!row.Box.Overlaps(box)) continue;
                categories.Add(row.Category);
                obstacles.Add(new CorridorObstacle(src.HandleFor(row), src.Placement, row.Box, row.Triangles));
            }
        }

        var queryEvidence = ctx.BuildEvidence(box,
            askedRules with { Categories = categories.OrderBy(c => c, StringComparer.OrdinalIgnoreCase).ToArray() });
        var answer = new CorridorQueryAnswer(
            queryEvidence, new Searched(activeSources.Count, categories.Count, candidates, candidates, skipped),
            obstacles, ctx.Clock.Elapsed.TotalMilliseconds);
        return ctx.Answered(corridor: answer);
    }

    private static SpaceDetail DetailForSceneContext(SceneContextRepresentation context) =>
        context == SceneContextRepresentation.Overview ? SpaceDetail.Outline : SpaceDetail.Mesh;

    internal static IReadOnlyList<SubjectExclusion> DeduplicateFocus(IReadOnlyList<SubjectExclusion>? focus) {
        if (focus is not { Count: > 0 }) return [];
        var seen = new HashSet<(Placement Placement, string UniqueId)>();
        var list = new List<SubjectExclusion>(focus.Count);
        foreach (var f in focus) {
            if (seen.Add((f.Placement, f.SubjectUniqueId))) list.Add(f);
        }
        return list;
    }

    private static bool TryParseScene(SceneReplayRequest? req, out SceneReplayRequest? parsed, out string? error) {
        parsed = null;
        if (req is null) { error = "Scene question requires a SceneReplayRequest payload."; return false; }
        if (req.Validate() is { } validationError) { error = validationError; return false; }
        parsed = req;
        error = null;
        return true;
    }

    private static SpaceReplayResponse ExecuteScene(
        SpaceObservationSnapshot snapshot,
        SpaceReplayProvenance provenance,
        Dictionary<string, DecodedGeometryChunk> decodedChunks,
        SceneReplayRequest? req,
        Func<Action<Stream>, (SpaceStagedFile File, SpaceStagingReceipt? Receipt)>? stageScene,
        IReadOnlyList<string>? heldScenes,
        Stopwatch clock,
        CancellationToken cancellation
    ) {
        if (!TryParseScene(req, out var sceneReq, out var error))
            return MakeGap(provenance, clock, SpaceReplayGapKind.UnsupportedQuestion, error!);

        var dedupFocus = DeduplicateFocus(sceneReq!.Focus);
        var dedupReq = dedupFocus.Count == (sceneReq.Focus?.Count ?? 0)
            ? sceneReq
            : sceneReq with { Focus = dedupFocus };
        var overview = dedupReq.ContextRepresentation == SceneContextRepresentation.Overview;
        var contextMode = dedupReq.ContextRepresentation;
        var requiredDetail = DetailForSceneContext(contextMode);
        var effectivePadding = overview ? dedupReq.ContextPaddingFt : Math.Max(5.0, dedupReq.ContextPaddingFt);

        // If every requested focus member was unresolved before reaching the engine and there are no bounds,
        // refuse honestly with Omitted (no live retry can resolve client-dropped ids).
        if (dedupFocus.Count == 0 && dedupReq.Bounds is null && dedupReq.UnresolvedElementIds is { Count: > 0 })
            return MakeGap(provenance, clock, SpaceReplayGapKind.Omitted,
                "No requested focus element could be resolved to a UniqueId.", RegionGap.Omitted);

        // 1. Validate focus readings separately from context boxes: unrelated retained evidence NEVER answers for an unobserved focus.
        var readingByKey = new Dictionary<(Placement Placement, string UniqueId), FocusReading>();
        foreach (var fr in snapshot.FocusReadings ?? []) {
            if (fr?.Subject is not null) readingByKey[(fr.Subject.Placement, fr.Subject.SubjectUniqueId)] = fr;
        }
        var elementByKey = new Dictionary<(Placement Placement, string UniqueId), (PlacedSourceSnapshot Source, PlacedElementRef Element)>();
        foreach (var src in snapshot.Sources ?? []) {
            foreach (var el in src.Elements ?? [])
                elementByKey[(src.Placement, el.SubjectUniqueId)] = (src, el);
        }
        var frames = new Dictionary<Placement, Frame3>(snapshot.Basis.Sources.Count);
        foreach (var srcObs in snapshot.Basis.Sources) {
            if (Frame3.TryFromMatrix(srcObs.ToHost, out var f) && f.IsRigid)
                frames[srcObs.Placement] = f;
        }

        Aabb? PlacedBoundsOf(PlacedSourceSnapshot src, PlacedElementRef el) {
            if (el.Run is { } run) return run.Bounds();
            if (el.OrientedBox is { } ob) return ob.Bounds();
            if (el.HostBox is { } hb) return hb;
            if (el.Outcome is AcquisitionOutcome.Acquired or AcquisitionOutcome.Approximate && el.ChunkSha256 is { Length: > 0 } sha
                && decodedChunks.TryGetValue(sha, out var decoded) && frames.TryGetValue(src.Placement, out var frame)) {
                var placed = frame.PlaceRows(decoded.Rows, decoded.Triangles, src.SourceIndex,
                    PlacementPrecision.PackedFloat32, includeCurves: false);
                if (placed.Rows.Length > 0) {
                    var b = Aabb.Empty;
                    foreach (var row in placed.Rows) b = b.Union(row.Box);
                    if (b.MinX <= b.MaxX) return b;
                }
            }
            return null;
        }

        static bool SatisfiesFocusDetail(PlacedElementRef el, SceneContextRepresentation mode) => mode switch {
            SceneContextRepresentation.Overview =>
                el.Run is not null || el.OrientedBox is not null || el.HostBox is not null
                || el.Outcome is AcquisitionOutcome.Acquired or AcquisitionOutcome.Empty or AcquisitionOutcome.Failed or AcquisitionOutcome.Partial,
            SceneContextRepresentation.None =>
                el.Run is not null || el.OrientedBox is { Frame: SceneBoxFrame.Symbol }
                || (el.Outcome == AcquisitionOutcome.Approximate && el.ChunkSha256 is { Length: > 0 })
                || el.Outcome is AcquisitionOutcome.Acquired or AcquisitionOutcome.Empty or AcquisitionOutcome.Failed or AcquisitionOutcome.Partial,
            _ =>
                el.Run is not null
                || (el.Outcome == AcquisitionOutcome.Approximate && el.ChunkSha256 is { Length: > 0 })
                || el.Outcome is AcquisitionOutcome.Acquired or AcquisitionOutcome.Empty or AcquisitionOutcome.Failed or AcquisitionOutcome.Partial
        };

        Aabb? linkedReach = null;
        var unobservedFocus = new List<SubjectExclusion>();
        var presentFocus = new List<(SubjectExclusion Subject, Aabb Box)>();
        var confirmedAbsentCount = 0;
        var removedBy = new List<string>();

        foreach (var focusSub in dedupFocus) {
            var key = (focusSub.Placement, focusSub.SubjectUniqueId);
            var hasReading = readingByKey.TryGetValue(key, out var reading) && reading.Subject.DocumentKey == focusSub.DocumentKey;
            if (hasReading && reading!.Status == FocusReadingStatus.ConfirmedAbsent) {
                confirmedAbsentCount++;
                if (reading.RemovedByProposal is { } edit) removedBy.Add(edit);
                continue;
            }
            var hasElement = elementByKey.TryGetValue(key, out var entry)
                && (string.IsNullOrEmpty(entry.Source.DocumentKey) || entry.Source.DocumentKey == focusSub.DocumentKey);
            if (hasElement && SatisfiesFocusDetail(entry.Element, contextMode)) {
                var elBounds = PlacedBoundsOf(entry.Source, entry.Element) ?? (hasReading ? reading!.Bounds : null);
                if (elBounds is { } b) presentFocus.Add((focusSub, b));
                continue;
            }
            if (hasReading && reading!.Status == FocusReadingStatus.Present && overview && reading.Bounds is { } rb) {
                presentFocus.Add((focusSub, rb));
                continue;
            }
            // Linked outline bounds are already in host feet. A first read has only identity,
            // so native capture resolves that placement and plans its reach there.
            if (focusSub.Placement.LinkUniqueId is not null && contextMode != SceneContextRepresentation.None)
                linkedReach = ((hasElement ? PlacedBoundsOf(entry.Source, entry.Element) : null)
                    ?? (hasReading ? reading!.Bounds : null))?.Expand(effectivePadding);
            unobservedFocus.Add(focusSub);
        }

        var loadedKinds = (snapshot.Sources ?? [])
            .Where(s => snapshot.Basis.Sources.Any(o => o.Placement == s.Placement && o.Availability == SceneSourceState.Loaded))
            .Select(s => s.Kind)
            .Distinct()
            .ToArray();
        var sceneRules = new SpaceCaptureRules(
            loadedKinds.Length > 0 ? loadedKinds : [SourceKind.Host],
            [],
            [PrimKind.Solid, PrimKind.Mesh],
            [],
            [],
            AcquisitionRequested: !overview);
        var searchedBoxes = snapshot.SearchedBoxes();

        List<SubjectExclusion> UncoveredFocus() {
            var missing = new List<SubjectExclusion>();
            foreach (var (subject, box) in presentFocus) {
                var ask = new CoverageAsk(snapshot.Basis, box.Expand(effectivePadding), requiredDetail, sceneRules, AllowDisclosedOmissions: true);
                if (!SpaceCoverage.Cover(snapshot.Basis, searchedBoxes, ask).IsCovered)
                    missing.Add(subject);
            }
            return missing;
        }

        if (unobservedFocus.Count > 0) {
            // Include already-observed focus subjects (e.g., duct runs from overview) whose context
            // reach is not yet covered at the asked detail so one capture satisfies both focus and context.
            var neededSubjects = contextMode != SceneContextRepresentation.None && dedupReq.Bounds is null && presentFocus.Count > 0
                ? DeduplicateFocus([.. unobservedFocus, .. UncoveredFocus()])
                : unobservedFocus;
            return MakeGap(provenance, clock, SpaceReplayGapKind.OutsideReach,
                $"Requested focus subject(s) have not been observed at the required detail ({contextMode}).",
                RegionGap.OutsideReach,
                // Multiple subjects plan independent boxes in native capture, never a hull.
                neededBox: dedupReq.Bounds ?? (neededSubjects.Count == 1 ? linkedReach : null),
                neededFocus: new SpaceReplayNeededFocus(neededSubjects, dedupReq.ContextPaddingFt, contextMode, requiredDetail),
                neededDetail: requiredDetail);
        }

        if (dedupFocus.Count > 0 && dedupReq.Bounds is null && confirmedAbsentCount == dedupFocus.Count) {
            return removedBy.Count == 0
                ? MakeGap(provenance, clock, SpaceReplayGapKind.Omitted,
                    "All requested focus subjects were confirmed absent at this model state.", RegionGap.Omitted)
                : MakeGap(provenance, clock, SpaceReplayGapKind.Omitted,
                    $"No requested focus subject exists in this alternative: proposed {string.Join(", ", removedBy.Distinct())} removed "
                    + $"{removedBy.Count} of {dedupFocus.Count}, the rest were confirmed absent. Ask with bounds to draw the space they left.",
                    RegionGap.Omitted, proposal: removedBy[0]);
        }

        // 2. Validate context boxes through ONE SpaceCoverage.Cover gate:
        //    None -> 0 boxes; Overview -> Outline | Mesh | MeshWithCurves; Meshes -> Mesh | MeshWithCurves.
        var requiredBoxes = new List<Aabb>();
        if (contextMode != SceneContextRepresentation.None) {
            if (dedupReq.Bounds is { } explicitBounds) {
                requiredBoxes.Add(explicitBounds);
            } else {
                foreach (var (_, fb) in presentFocus)
                    requiredBoxes.Add(fb.Expand(effectivePadding));
            }
        }

        var coverAsk = new CoverageAsk(
            snapshot.Basis,
            requiredBoxes.Count > 0 ? requiredBoxes[0] : Aabb.Empty,
            requiredDetail,
            sceneRules,
            Boxes: requiredBoxes,
            AllowDisclosedOmissions: true);
        var covered = SpaceCoverage.Cover(snapshot.Basis, searchedBoxes, coverAsk);
        if (!covered.IsCovered) {
            // Focus-based scene gaps name the uncovered focus subjects so native capture plans
            // per-element reach boxes instead of a single hull bounding box.
            if (covered.Gap?.Kind == SpaceReplayGapKind.OutsideReach
                && dedupReq.Bounds is null && contextMode != SceneContextRepresentation.None && presentFocus.Count > 0) {
                var uncovered = UncoveredFocus();
                if (uncovered.Count > 0) {
                    return MakeGap(provenance, clock, SpaceReplayGapKind.OutsideReach, covered.Gap.Reason, RegionGap.OutsideReach,
                        neededBox: uncovered.Count == 1 ? covered.Gap.NeededBox : null,
                        neededFocus: new SpaceReplayNeededFocus(uncovered, dedupReq.ContextPaddingFt, contextMode, requiredDetail),
                        neededDetail: requiredDetail);
                }
            }
            return new SpaceReplayResponse(
                SpaceReplayProtocol.SchemaVersion,
                SpaceReplayStatus.Gap,
                provenance,
                covered.Gap,
                ReplayMs: clock.Elapsed.TotalMilliseconds);
        }

        SceneProjectionResult projected;
        using var vertices = new MemoryStream();
        try {
            projected = SceneProjector.Project(snapshot, decodedChunks, dedupReq, covered.Covered!, vertices, cancellation);
        } catch (ProposalBudgetException ex) {
            return MakeGap(provenance, clock, SpaceReplayGapKind.Omitted, ex.Message, RegionGap.Omitted, proposal: ex.EditIds[0]);
        } catch (ArgumentException ex) {
            return MakeGap(provenance, clock, SpaceReplayGapKind.Omitted, ex.Message, RegionGap.Omitted);
        } catch (InvalidOperationException ex) {
            return MakeGap(provenance, clock, SpaceReplayGapKind.Omitted, ex.Message, RegionGap.Omitted);
        }

        vertices.Position = 0;
        using var psc1 = new MemoryStream();
        SceneEncoder.Write(projected.Metadata, vertices, psc1);
        var bytes = psc1.ToArray();
        var staged = new SpaceStagedFile(SpaceGeometryChunkCodec.ComputeSha256Hex(bytes), bytes.LongLength);
        SpaceStagingReceipt? receipt = null;
        // A picture the host already holds under this digest is not staged again: no staging in its receipt.
        if (stageScene is not null && heldScenes?.Contains(staged.Sha256) != true)
            (staged, receipt) = stageScene(output => output.Write(bytes, 0, bytes.Length));

        var artifact = SceneEncoder.Receipt(projected.Metadata, staged);
        artifact = artifact with {
            Evidence = artifact.Evidence with {
                ObservationId = snapshot.ObservationId,
                Staging = receipt
            }
        };

        return new SpaceReplayResponse(
            SpaceReplayProtocol.SchemaVersion,
            SpaceReplayStatus.Answered,
            provenance,
            Scene: new SceneReplayAnswer(artifact, projected.Omissions),
            ReplayMs: clock.Elapsed.TotalMilliseconds);
    }
}
