using System.IO;
using System.Numerics;
using Pe.Revit.Loader.Documents;

namespace Pe.Revit.Space;

/// <summary>Outcome of native spatial capture (<see cref="Scene.Capture" />).
/// Carries immutable evidence (<see cref="Export" />) and a bounded <see cref="Artifact" /> receipt;
/// NO unused PSC1 picture is drawn or retained during capture.</summary>
public sealed class SceneCaptureResult {
    internal SceneCaptureResult(
        SceneArtifact artifact, SpaceSnapshot.Export export, SceneReplayRequest replayRequest,
        IReadOnlyDictionary<Placement, SceneSourceRead> sourceReads, SceneWork work, SceneCompleteness completeness,
        IReadOnlyList<long> requestedElementIds, IReadOnlyList<SceneUnavailableElement> extraUnavailable,
        GeometryCost? geometryCost, bool reused, SearchedRegion? searchedRegion
    ) => (this.Artifact, this.Export, this.ReplayRequest, this.SourceReads, this.Work, this.Completeness,
            this.RequestedElementIds, this.ExtraUnavailable, this.GeometryCost, this.Reused, this.SearchedRegion) =
        (artifact, export, replayRequest, sourceReads, work, completeness, requestedElementIds, extraUnavailable, geometryCost, reused, searchedRegion);

    public SceneArtifact Artifact { get; }
    internal SpaceSnapshot.Export Export { get; }
    internal SceneReplayRequest ReplayRequest { get; }
    internal IReadOnlyDictionary<Placement, SceneSourceRead> SourceReads { get; }
    internal SceneWork Work { get; }
    internal SceneCompleteness Completeness { get; }
    internal IReadOnlyList<long> RequestedElementIds { get; }
    internal IReadOnlyList<SceneUnavailableElement> ExtraUnavailable { get; }
    internal GeometryCost? GeometryCost { get; }
    internal bool Reused { get; }
    internal SearchedRegion? SearchedRegion { get; }
}

/// <summary>Bounded native evidence capture for <c>revit.detail.space-scene</c>.
/// Capture stages immutable evidence only; pictures are projected on demand by <see cref="SceneProjector" />.</summary>
public static class Scene {
    /// <summary>Captures immutable native evidence (basis, searched boxes, focus readings, placed elements, chunks)
    /// and stages <c>snapshot.json</c> + chunks for every retainable capture outside a transaction.
    /// Does NOT project or encode a PSC1 picture.</summary>
    public static SceneCaptureResult Capture(
        Document document,
        SceneRequest request,
        System.Threading.CancellationToken cancellationToken = default,
        SpaceStaging? staging = null
    ) => Capture(document, request, cancellationToken, staging, onRecorded: null);

    internal static SceneCaptureResult Capture(
        Document document,
        SceneRequest request,
        System.Threading.CancellationToken cancellationToken,
        SpaceStaging? staging,
        Action<ObservationKey>? onRecorded
    ) {
        var clock = System.Diagnostics.Stopwatch.StartNew();
        if (request.MaxTriangles is < SceneReplayRequest.MinTriangles or > SceneReplayRequest.MaxAllowedTriangles)
            throw new ArgumentException($"maxTriangles must be between {SceneReplayRequest.MinTriangles} and {SceneReplayRequest.MaxAllowedTriangles}.");
        if (!Enum.IsDefined(typeof(SceneContextRepresentation), request.ContextRepresentation))
            throw new ArgumentException("contextRepresentation must be overview, none or meshes.");
        if (!Finite(request.ContextPaddingFt) || request.ContextPaddingFt is < SceneReplayRequest.MinContextPaddingFt or > SceneReplayRequest.MaxContextPaddingFt)
            throw new ArgumentException($"contextPaddingFt must be between {SceneReplayRequest.MinContextPaddingFt} and {SceneReplayRequest.MaxContextPaddingFt}.");

        var declared = request.Region?.Resolve(document);
        var hasElementIds = request.ElementIds is { Count: > 0 };
        var hasUniqueIds = request.UniqueIds is { Count: > 0 } || request.LinkedFocus is { Count: > 0 };
        if (declared is { } admitted) {
            if (request.Bounds is { } given && !admitted.Contains(given))
                throw new ArgumentException("bounds must lie inside the region.");
            if (!hasElementIds && !hasUniqueIds) request = request with { Bounds = request.Bounds ?? admitted };
        }
        if (request.Bounds is { } b && (!Finite(b.MinX, b.MinY, b.MinZ, b.MaxX, b.MaxY, b.MaxZ)
            || b.MinX >= b.MaxX || b.MinY >= b.MaxY || b.MinZ >= b.MaxZ))
            throw new ArgumentException("bounds must be finite ordered host-internal-ft bounds.");

        var ids = new HashSet<long>(request.ElementIds ?? []);
        var uniqueIds = new List<string>();
        var seenUniqueIds = new HashSet<string>(StringComparer.Ordinal);
        foreach (var uid in request.UniqueIds ?? []) {
            if (!string.IsNullOrWhiteSpace(uid) && seenUniqueIds.Add(uid)) uniqueIds.Add(uid);
        }
        var hasFocus = ids.Count > 0 || uniqueIds.Count > 0 || request.LinkedFocus is { Count: > 0 };
        if (request.FocusOnly && (!hasFocus || request.Bounds is not null))
            throw new ArgumentException("focusOnly requires focus elements and cannot specify bounds.");
        var overview = request.ContextRepresentation == SceneContextRepresentation.Overview;
        var requestedPadding = request.ContextPaddingFt;
        var effectivePadding = overview ? requestedPadding : Math.Max(5.0, requestedPadding);
        var context = request.FocusOnly ? SceneContextRepresentation.None : request.ContextRepresentation;
        if (context == SceneContextRepresentation.Meshes && !hasFocus && request.Bounds is null)
            throw new ArgumentException("meshes context requires focus elements or explicit bounds.");
        if (request.SliceMaxElements is <= 0)
            throw new ArgumentException("sliceMaxElements must be positive.");
        if (request.SliceMaxMilliseconds is { } sliceMs && (!Finite(sliceMs) || sliceMs <= 0))
            throw new ArgumentException("sliceMaxMilliseconds must be a finite positive number.");

        var budget = new SceneBudget(request.MaxTriangles, cancellationToken, request.SliceMaxElements, request.SliceMaxMilliseconds);
        // The API hold spans this WHOLE synchronous callback including staging write + staging.Complete().
        var apiHold = budget.BeginApiHold();
        var phases = new Dictionary<string, double>();
        T Timed<T>(string phase, Func<T> work) {
            var start = System.Diagnostics.Stopwatch.GetTimestamp();
            try { return work(); }
            finally {
                phases[phase] = phases.GetValueOrDefault(phase)
                    + (System.Diagnostics.Stopwatch.GetTimestamp() - start) * (1000.0 / System.Diagnostics.Stopwatch.Frequency);
            }
        }

        var levels = Timed("levels", () => Levels.Read(document, cancellationToken));
        var world = SpaceWorld.SceneSources(document);
        var host = world.Partitions[0];

        // Resolve requested focus (UniqueIds joined with ElementIds); absent UniqueIds record ConfirmedAbsent.
        var resolvedFocusElements = new List<(Partition Source, Element Element)>();
        var resolvedFocusIds = new HashSet<(Placement, long)>();
        var focusReadings = new List<FocusReading>();
        var extraUnavailable = new List<SceneUnavailableElement>();

        void AddFocusElement(Partition source, Element element) {
            if (resolvedFocusIds.Add((source.Placement, element.Id.Value())))
                resolvedFocusElements.Add((source, element));
        }

        void ResolveFocus(Partition source, string uid) {
            var el = source.Doc.GetElement(uid);
            if (el is null) {
                focusReadings.Add(new FocusReading(new SubjectExclusion(source.DocumentKey, source.Placement, uid), FocusReadingStatus.ConfirmedAbsent));
                extraUnavailable.Add(new SceneUnavailableElement(0, uid, null, "Element is absent from this document."));
            } else AddFocusElement(source, el);
        }

        foreach (var uid in uniqueIds) ResolveFocus(host, uid);
        foreach (var focus in (request.LinkedFocus ?? []).Distinct()) {
            if (focus?.Placement?.LinkUniqueId is not { Length: > 0 } || string.IsNullOrWhiteSpace(focus.SubjectUniqueId))
                throw new ArgumentException("Linked focus requires a placement and a subject UniqueId.");
            var source = world.Partitions.SingleOrDefault(p => p.Placement == focus.Placement && p.DocumentKey == focus.DocumentKey);
            // An unread placement is not evidence that the subject is absent.
            if (source is not null) ResolveFocus(source, focus.SubjectUniqueId);
        }
        foreach (var id in ids) {
            var el = document.GetElement(id.ToElementId());
            if (el is null) {
                extraUnavailable.Add(new SceneUnavailableElement(id, null, null, "Element is absent from this document."));
                continue;
            }
            AddFocusElement(host, el);
        }

        if (declared is { } inside)
            foreach (var (source, element) in resolvedFocusElements)
                if (source.SceneBounds(element) is { } box && !inside.Contains(box))
                    throw new ArgumentException($"Element {element.Id.Value()} lies outside the region; a scene's focus elements must lie inside it.");

        var plannedMembers = new List<(long Id, Aabb Box, Aabb SearchBox, XYZ[] Corners)>();
        foreach (var (source, element) in resolvedFocusElements) {
            if (source.SceneBounds(element) is not { } box) continue;
            var run = ReadRun(element, source.Transform);
            if (run is not null) box = run.Bounds();
            var searchBox = box.Expand(effectivePadding);
            // Always plan axis-aligned search boxes so every partition searches the exact box recorded in its search.
            plannedMembers.Add((element.Id.Value(), box, searchBox, searchBox.Corners()));
        }
        var plannedBound = request.Bounds ?? plannedMembers.Select(m => m.SearchBox).Aggregate(Aabb.Empty, SpatialBounds.Union);
        var plannedReach = request.Bounds is { } explicitPlan
            ? new List<XYZ[]> { explicitPlan.Corners() }
            : plannedMembers.Select(m => m.Corners).ToList();

        var plans = Timed("plan", () => world.Partitions.Select(p => context == SceneContextRepresentation.None || plannedReach.Count == 0
            ? ReachPlan.Empty(p) : p.Plan(plannedReach, plannedBound.Corners())).ToList());
        foreach (var group in resolvedFocusElements.GroupBy(e => e.Source)) {
            var index = plans.FindIndex(p => p.Source == group.Key);
            var plan = plans[index];
            var keep = plan.Keep.Concat(group.Select(e => e.Element.Id)).Distinct().ToArray();
            plans[index] = plan with { Keep = keep, Counted = plan.Counted + keep.Length - plan.Keep.Count };
        }
        world.Acquisition = new GeometryLedger.Read(plans, overview);

        var oriented = new Oriented(budget);
        var focusSubjects = new List<SubjectExclusion>();
        var focusMeshTris = new List<Triangle3>();
        var focusBoxes = new List<Aabb>();
        var focusRunBoxes = new List<Aabb>();
        var focusCount = 0;
        var extracted = 0;
        var extractedTriangles = 0;
        var broad = 0;
        var deferred = 0;
        var limited = 0;
        var sessionHits = 0;
        string? limit = null;
        var reads = new Dictionary<Partition, (SceneReach Reach, int Kept, int Cut)>();
        void Cut(Partition partition) { if (reads.TryGetValue(partition, out var r)) reads[partition] = r with { Cut = r.Cut + 1 }; }
        var prefix = new SpaceAcquisitionStore.ReplayPrefix();

        void DeferCandidate(Partition partition, Element element, Aabb? elementBounds = null) {
            Cut(partition);
            var acq = new Acquisition(partition.Placement, element.UniqueId, AcquisitionOutcome.Deferred, AcquisitionReason.Budget);
            partition.Outcomes.Add(acq);
            if (elementBounds is { } known) partition.RecordKnownBounds(element.UniqueId, known);
            partition.Captured.Add(new CapturedElement(element.Id.Value(), element.UniqueId, element.Category?.Name, null, null, acq));
        }

        void DeferRemaining(List<(Partition Source, Element Element, Aabb Bounds)> list, int startIndex, string? reason) {
            deferred += list.Count - startIndex;
            limit ??= reason;
            for (var j = startIndex; j < list.Count; j++) {
                var rest = list[j];
                DeferCandidate(rest.Source, rest.Element, rest.Bounds);
            }
        }

        SpaceAcquisitionStore.CapturedGeometry CaptureWhole(Partition partition, Element element, Aabb? elementBounds = null) {
            SpaceAcquisitionStore.CapturedGeometry captured;
            var started = SceneBudget.Timestamp();
            try {
                captured = partition.CaptureScene(element, budget, oriented.Meshes, prefix, out var hit, out var cached, onRecorded);
                if (hit) sessionHits++;
                else budget.RecordSliceMiss(started, cached);
            } catch (SceneLimitException) {
                var acq = new Acquisition(partition.Placement, element.UniqueId, AcquisitionOutcome.Deferred, AcquisitionReason.Budget);
                partition.Outcomes.Add(acq);
                if (elementBounds is { } deferredBox) partition.RecordKnownBounds(element.UniqueId, deferredBox);
                partition.Captured.Add(new CapturedElement(element.Id.Value(), element.UniqueId, element.Category?.Name, null, null, acq));
                throw;
            }
            partition.Outcomes.Add(captured.Acquisition);
            if (elementBounds is { } knownBox) partition.RecordKnownBounds(captured.Acquisition.SubjectUniqueId, knownBox);
            extracted++;
            extractedTriangles += captured.Triangles.Length;
            budget.Retained(focusCount + captured.Triangles.Length + oriented.Meshes.TriangleCount);
            return captured;
        }

        void RecordPrimitive(Partition partition, Element element, Aabb bounds, SceneRun? run, SceneOrientedBox? box) {
            var repBounds = run is not null ? run.Bounds() : box is not null ? box.Bounds() : bounds;
            var approx = new Acquisition(partition.Placement, element.UniqueId, AcquisitionOutcome.Approximate, AcquisitionReason.Unsupported);
            partition.Outcomes.Add(approx);
            partition.RecordKnownBounds(element.UniqueId, repBounds);
            var catId = element.Category?.Id.Value();
            var role = HeightRoles.Of(catId, element is ImportInstance);
            partition.Captured.Add(new CapturedElement(element.Id.Value(), element.UniqueId, element.Category?.Name, null, null,
                approx, catId, role, run, box));
        }

        var preferDirectIfc = request.Representation == SceneRepresentationMode.PreferDirect
            && !overview
            && !document.IsModifiable
            && staging is not null;

        try {
            // 1. Acquire focus elements and record FocusReadings.
            var drawnFocusCount = 0;
            foreach (var (source, element) in resolvedFocusElements) {
                budget.Check();
                var id = element.Id.Value();
                var subject = new SubjectExclusion(source.DocumentKey, source.Placement, element.UniqueId);
                if (!Ingest.Allowed(element)) {
                    focusReadings.Add(new FocusReading(subject, FocusReadingStatus.Present, source.SceneBounds(element)));
                    extraUnavailable.Add(new SceneUnavailableElement(id, element.UniqueId, element.Category?.Name,
                        "Element has no supported visible scene representation."));
                    continue;
                }
                var bounds = source.SceneBounds(element);
                var run = bounds is not null ? ReadRun(element, source.Transform) : null;
                if (run is not null && bounds is not null) {
                    var repBounds = run.Bounds();
                    RecordPrimitive(source, element, repBounds, run, null);
                    focusReadings.Add(new FocusReading(subject, FocusReadingStatus.Present, repBounds));
                    focusSubjects.Add(subject);
                    focusBoxes.Add(repBounds);
                    focusRunBoxes.Add(repBounds);
                    drawnFocusCount++;
                    continue;
                }
                if (bounds is { } frameBounds && request.ContextRepresentation != SceneContextRepresentation.Meshes) {
                    var frame = overview ? SceneProjector.OverviewBox(frameBounds) : oriented.Family(element, source.Transform, source.DocumentKey);
                    if (frame is not null) {
                        RecordPrimitive(source, element, frameBounds, null, frame);
                        focusReadings.Add(new FocusReading(subject, FocusReadingStatus.Present, frameBounds));
                        focusSubjects.Add(subject);
                        focusBoxes.Add(frameBounds);
                        drawnFocusCount++;
                        continue;
                    }
                }
                if (overview) {
                    focusReadings.Add(new FocusReading(subject, FocusReadingStatus.Present, null));
                    extraUnavailable.Add(new SceneUnavailableElement(id, element.UniqueId, element.Category?.Name, "Overview: no bounding box available."));
                    continue;
                }
                if (preferDirectIfc && bounds is { } directFocusBounds
                    && !source.HasWarmSessionHit(element)
                    && source.TryDeferToDirectIfc(element, directFocusBounds, isFocus: true)) {
                    focusReadings.Add(new FocusReading(subject, FocusReadingStatus.Present, directFocusBounds));
                    focusSubjects.Add(subject);
                    focusBoxes.Add(directFocusBounds);
                    drawnFocusCount++;
                    continue;
                }
                SpaceAcquisitionStore.CapturedGeometry captured;
                try { captured = CaptureWhole(source, element, bounds); }
                catch (SceneLimitException ex) {
                    throw new InvalidOperationException($"Exact focus acquisition stopped ({ex.Reason}); no partial focus artifact was published. Narrow the selected scope.", ex);
                }
                if (captured.Rows.Length == 0) {
                    focusReadings.Add(new FocusReading(subject, FocusReadingStatus.Present, bounds));
                    extraUnavailable.Add(new SceneUnavailableElement(id, element.UniqueId, element.Category?.Name, "No visible mesh was produced at Medium or Fine detail."));
                    continue;
                }
                if (focusCount + captured.Triangles.Length > request.MaxTriangles)
                    throw new ArgumentException("Selected mesh exceeds maxTriangles; narrow focus or raise the budget.");
                focusCount += captured.Triangles.Length;
                var elBox = Aabb.Empty;
                foreach (var row in captured.Rows) {
                    focusBoxes.Add(row.Box);
                    elBox = elBox.Union(row.Box);
                }
                focusReadings.Add(new FocusReading(subject, FocusReadingStatus.Present, elBox.MinX <= elBox.MaxX ? elBox : bounds));
                focusSubjects.Add(subject);
                foreach (var t in captured.Triangles) focusMeshTris.Add(t.AsTriangle());
                drawnFocusCount++;
            }
            // If only legacy numeric ElementIds were requested and none produced geometry, keep legacy error;
            // UniqueId focus with ConfirmedAbsent still stages a valid snapshot with ConfirmedAbsent readings.
            if (ids.Count > 0 && uniqueIds.Count == 0 && drawnFocusCount == 0 && request.Bounds is null)
                throw new ArgumentException("None of the requested elementIds produced a visible host representation.");

            Aabb? crop = request.Bounds;
            var reach = new List<XYZ[]>();
            if (context != SceneContextRepresentation.None && plannedReach.Count > 0) {
                reach = request.Bounds is { } explicitBounds ? [explicitBounds.Corners()] : plannedReach;
                if (crop is null && reach.Count > 0)
                    crop = reach.SelectMany(corners => corners)
                        .Aggregate(Aabb.Empty, (box, p) => box.Include(new Vector3((float)p.X, (float)p.Y, (float)p.Z)));
            }
            phases["focus"] = clock.Elapsed.TotalMilliseconds - phases.GetValueOrDefault("levels");
            var focusGeometryCalls = budget.GeometryCalls;

            var focusIndex = new SceneFocusIndex(focusBoxes.ToArray());
            var runIndex = new SceneFocusIndex(focusRunBoxes.ToArray());
            var proximity = context == SceneContextRepresentation.Meshes && focusMeshTris.Count > 0
                ? Bvh<Triangle3>.Build(focusMeshTris.ToArray())
                : null;

            // 2. Acquire context elements (bounded by slice or triangle budget).
            var projectedTriangles = focusCount;
            if (context != SceneContextRepresentation.None && plannedReach.Count > 0) {
                var candidates = new List<(Partition Source, Element Element, Aabb Bounds)>();
                var sliceStopped = false;
                foreach (var plan in plans) {
                    var partition = plan.Source;
                    budget.Check();
                    if (sliceStopped) {
                        deferred += plan.Keep.Count;
                        continue;
                    }
                    var read = Timed("reach", () => partition.Load(plan));
                    reads[partition] = (read, 0, 0);
                    broad += read.Counted;
                    for (var idx = 0; idx < read.Kept.Count; idx++) {
                        var element = read.Kept[idx];
                        budget.Check();
                        if (resolvedFocusIds.Contains((partition.Placement, element.Id.Value()))) continue;
                        if (overview) {
                            if (budget.EvaluateSliceStop(prefix) is var overviewStop and not SceneSliceStopKind.Continue) {
                                sliceStopped = true;
                                limit ??= SceneSlicePolicy.LimitReason(overviewStop);
                                for (var rem = idx; rem < read.Kept.Count; rem++) {
                                    if (resolvedFocusIds.Contains((partition.Placement, read.Kept[rem].Id.Value()))) continue;
                                    deferred++;
                                    DeferCandidate(partition, read.Kept[rem]);
                                }
                                break;
                            }
                            var started = SceneBudget.Timestamp();
                            if (!SpaceAcquisitionStore.TryCaptureOverview(partition, element, prefix,
                                    () => Timed("runs", () => ReadRun(element, Transform.Identity)),
                                    out var ovBox, out var ovRun, out var ovHit, out var ovCached)) {
                                limit ??= "missing-bounds";
                                Cut(partition);
                                partition.Outcomes.Add(new Acquisition(partition.Placement, element.UniqueId, AcquisitionOutcome.Failed, AcquisitionReason.Unsupported));
                                continue;
                            }
                            reads[partition] = reads[partition] with { Kept = reads[partition].Kept + 1 };
                            RecordPrimitive(partition, element, ovBox, ovRun, null);
                            if (ovHit) sessionHits++;
                            else budget.RecordSliceMiss(started, ovCached);
                            continue;
                        }
                        var box = Timed("bounds", () => partition.SceneBounds(element));
                        if (box is null) {
                            limit ??= "missing-bounds";
                            Cut(partition);
                            partition.Outcomes.Add(new Acquisition(partition.Placement, element.UniqueId, AcquisitionOutcome.Failed, AcquisitionReason.Unsupported));
                            continue;
                        }
                        reads[partition] = reads[partition] with { Kept = reads[partition].Kept + 1 };
                        candidates.Add((partition, element, box.Value));
                    }
                }

                candidates = IncrementalAcquisitionPlanner.OrderCandidates(
                    candidates,
                    focusIndex,
                    request.Bounds ?? crop,
                    static c => c.Bounds,
                    static _ => false,
                    static c => c.Source.Source,
                    static c => c.Element.Id.Value());

                for (var i = 0; i < candidates.Count; i++) {
                    if (budget.EvaluateSliceStop(prefix) is var sliceStop and not SceneSliceStopKind.Continue) {
                        DeferRemaining(candidates, i, SceneSlicePolicy.LimitReason(sliceStop));
                        break;
                    }
                    if (projectedTriangles >= request.MaxTriangles) {
                        DeferRemaining(candidates, i, "output-budget");
                        break;
                    }
                    var candidate = candidates[i];
                    try {
                        budget.Check();
                        if (preferDirectIfc
                            && !candidate.Source.HasWarmSessionHit(candidate.Element)
                            && candidate.Source.TryDeferToDirectIfc(candidate.Element, candidate.Bounds, isFocus: false)) {
                            continue;
                        }
                        var captured = CaptureWhole(candidate.Source, candidate.Element, candidate.Bounds);
                        if (captured.Acquisition.Outcome is AcquisitionOutcome.Partial or AcquisitionOutcome.Failed) {
                            limit ??= "missing-geometry";
                            Cut(candidate.Source);
                        } else {
                            projectedTriangles += SceneProjector.CountSurvivingTriangles(captured.Rows, captured.Triangles,
                                crop, proximity, focusIndex, runIndex, focusRunBoxes.Count > 0, effectivePadding);
                        }
                    } catch (SceneLimitException ex) {
                        limited++;
                        limit = ex.Reason;
                        Cut(candidate.Source);
                        if (ex.Reason != "element-acquisition-limit") {
                            DeferRemaining(candidates, i + 1, ex.Reason);
                            break;
                        }
                    }
                }
            }

            // 3. Build immutable snapshot (Searches + FocusReadings + chunks) and stage every retainable capture.
            var detail = overview ? SpaceDetail.Outline : SpaceDetail.Mesh;
            world.QuestionScope = crop;
            world.Reach = reach.Select(box => (IReadOnlyList<double>)box.SelectMany(p => new[] { p.X, p.Y, p.Z }).ToArray()).ToArray();
            world.Detail = detail;
            world.AcquisitionRequested = !overview;
            world.Reused = sessionHits > 0 && budget.GeometryCalls == 0;

            var searches = new List<SpaceSearch>();
            if (context != SceneContextRepresentation.None && (request.Bounds is not null || plannedMembers.Count > 0)) {
                var omissions = world.OmissionsFor(world.Partitions);
                // A stopped read may leave candidates it never recorded: withhold the host whole, still one deferral per placement.
                if (limit is not null && !omissions.Any(o => o.Box is null))
                    omissions = SpaceCoverage.CollapseDeferrals([.. omissions, new Omission(host.Placement, null, CoverageReason.Deferred, null)]);
                var captureRules = new SpaceCaptureRules(
                    world.Partitions.Select(p => p.Kind).Distinct().ToList(),
                    [],
                    [PrimKind.Solid, PrimKind.Mesh],
                    [],
                    [],
                    AcquisitionRequested: !overview);
                // One search records every omission once; each of its boxes answers for the ones that bear on it
                // (SpaceCoverage.ScopeTo). Per-box lists once repeated an omission per overlapping focus member box,
                // members × omissions past the runner's frame and Revit's heap.
                if (request.Bounds is { } explicitBox) {
                    searches.Add(new SpaceSearch([explicitBox], detail, captureRules, omissions));
                    if (!overview) {
                        var sr = world.AskedRegion(explicitBox, curves: false);
                        if (sr.Rules.CoversBox(explicitBox))
                            world.SearchedRegion = sr with { Omissions = SpaceCoverage.ScopeTo(explicitBox, omissions) };
                    }
                } else {
                    searches.Add(new SpaceSearch(plannedMembers.Select(m => m.SearchBox).ToArray(), detail, captureRules, omissions));
                }
            }

            var evidence = world.EvidenceFor(world.Partitions, Filter.Default);
            var export = SpaceSnapshot.Build(world, evidence, levels, searches, focusReadings);
            SpaceStagingReceipt? stagingReceipt = null;
            if (staging is not null && !document.IsModifiable) {
                staging.Snapshot(export);
                var directSources = new List<IfcDirectSourceBinding>();
                foreach (var p in world.Partitions) {
                    if (p.PendingDirectIfc.Count == 0 || p.DirectIfc.PrivateIfcPath is not { Length: > 0 } privPath)
                        continue;
                    var obs = world.Observations.FirstOrDefault(o => o.Placement == p.Placement);
                    if (obs is null || obs.Revision.Kind != RevisionKind.Observed || obs.Revision.Opening is null || obs.Revision.ChangeRevision is null)
                        continue;
                    directSources.Add(new IfcDirectSourceBinding(
                        p.Source,
                        p.Placement,
                        p.DocumentKey,
                        p.LinkInstanceId,
                        obs.Revision.Version ?? "",
                        obs.Revision.ChangeRevision.Value,
                        obs.Revision.Opening,
                        obs.ToHost,
                        privPath,
                        p.DirectIfc.FileLength,
                        p.DirectIfc.FileLastWriteUtcTicks,
                        p.PendingDirectIfc.ToArray(),
                        p.DirectIfc.AuthoritativeIfcToLinkTransform,
                        p.DirectIfc.ImportTransformAuthority));
                }
                if (directSources.Count > 0) {
                    staging.IfcDirect(new IfcDirectStagingManifest(
                        SpaceReplayProtocol.SchemaVersion,
                        world.HostDocumentKey,
                        world.HostFence,
                        world.CurrentEpoch,
                        directSources));
                }
                stagingReceipt = staging.Complete();
            }

            List<string>? directIfcFallbackReasons = null;
            if (preferDirectIfc) {
                var reasons = new HashSet<string>(StringComparer.Ordinal);
                foreach (var p in world.Partitions) {
                    if (p.Kind != SourceKind.IfcLink) continue;
                    if (!p.DirectIfc.IsEligible && !string.IsNullOrWhiteSpace(p.DirectIfc.ReasonCode))
                        reasons.Add(p.DirectIfc.ReasonCode);
                    if (p.HasDirectIfcDuplicateGuidFallback)
                        reasons.Add("ifc-native-duplicate-guid");
                }
                if (reasons.Count > 0)
                    directIfcFallbackReasons = reasons.OrderBy(r => r, StringComparer.Ordinal).ToList();
            }

            // Close the API hold ONLY AFTER staging completes, measuring the full synchronous native callback exit.
            apiHold.Dispose();
            phases["ledger"] = world.Partitions.Sum(p => p.LedgerMilliseconds);
            var basisValidations = world.Partitions.Count(p => p.HasValidatedBasis);
            var ledgerTouches = world.Partitions.Sum(p => p.LedgerTouches);
            var work = new SceneWork(broad, extracted, extractedTriangles, clock.Elapsed.TotalMilliseconds,
                budget.PeakRetainedTriangles, budget.NativeCalls, budget.Diagnostics(), budget.NativeTriangles,
                budget.GeometryCalls - focusGeometryCalls, phases,
                budget.Slice.LongestHoldMilliseconds, budget.Slice.CumulativeHoldMilliseconds, budget.Slice.HoldCount,
                basisValidations, ledgerTouches, sessionHits, directIfcFallbackReasons);

            var sourceReads = reads.ToDictionary(
                kv => kv.Key.Placement,
                kv => new SceneSourceRead(kv.Value.Reach.Counted, kv.Value.Kept, kv.Value.Reach.Excluded,
                    kv.Value.Reach.RejectedAfterLoad, kv.Value.Cut, kv.Value.Reach.Milliseconds,
                    kv.Value.Reach.QueryMilliseconds, kv.Value.Reach.ExcludeMilliseconds, kv.Value.Reach.IterateMilliseconds));

            var completeness = SceneCompleteness.From(evidence, deferred, limited, limit,
                exactDetail: detail != SpaceDetail.Outline);
            var totalElements = export.Snapshot.Sources.Sum(s => s.Elements.Count);
            var levelReceipt = new SceneLevelReceipt(
                levels.Planes.Sum(p => p.Members.Count), levels.Planes.Count,
                levels.Planes.Count(p => p.Members.Count > 1), levels.Sources.Count(s => s.Status != "loaded"), levels.Work);
            var receipt = new SceneReceipt(
                SceneProjector.Format, SpatialEvidence.HostInternalFt,
                evidence.DocumentKey, evidence.Revision, evidence.ObservedAt,
                crop ?? plannedBound, extractedTriangles, totalElements,
                focusSubjects.Count, Math.Max(0, totalElements - focusSubjects.Count),
                ids.Count + uniqueIds.Count + (request.LinkedFocus?.Count ?? 0), 0, extraUnavailable.Count,
                evidence.Sources.Count, evidence.Sources.Count(s => s.Availability != SceneSourceState.Loaded),
                0, context == SceneContextRepresentation.None ? "focus" : "context",
                work, completeness, levelReceipt);
            // Capture draws NO unused PSC1 picture; Artifact ref is empty until Pe.Space projects on demand.
            var sceneEvidence = SceneEvidence.From(evidence, new SceneArtifactReference("", "", 0)) with {
                Staging = stagingReceipt
            };
            var artifact = new SceneArtifact(receipt, sceneEvidence);
            var replayRequest = new SceneReplayRequest(focusSubjects, requestedPadding, context, request.MaxTriangles, request.Bounds);
            return new SceneCaptureResult(artifact, export, replayRequest, sourceReads, work, completeness,
                ids.Concat(resolvedFocusElements.Where(e => e.Source == host).Select(e => e.Element.Id.Value())).Distinct().ToList(), extraUnavailable, evidence.GeometryCost, evidence.Reused, evidence.SearchedRegion);
        } finally {
            apiHold.Dispose();
            oriented.Meshes.Entries.Clear();
        }
    }

    /// <summary>In-process Revit test adapter: captures native evidence and projects through <see cref="SceneProjector" />.
    /// Production RPC calls <see cref="Capture" /> directly.</summary>
    public static SceneMetadata Write(
        Document document,
        SceneRequest request,
        Stream vertices,
        System.Threading.CancellationToken cancellationToken = default,
        SpaceStaging? staging = null
    ) => Write(document, request, vertices, cancellationToken, staging, onRecorded: null);

    internal static SceneMetadata Write(
        Document document,
        SceneRequest request,
        Stream vertices,
        System.Threading.CancellationToken cancellationToken,
        SpaceStaging? staging,
        Action<ObservationKey>? onRecorded
    ) {
        var capture = Capture(document, request, cancellationToken, staging, onRecorded);
        var export = capture.Export;
        var decodedChunks = new Dictionary<string, DecodedGeometryChunk>(export.Chunks.Count, StringComparer.OrdinalIgnoreCase);
        foreach (var chunk in export.Chunks) {
            if (SpaceGeometryChunkCodec.TryDecodeVerified(chunk.Bytes, chunk.Ref, out var decoded, out _) && decoded is not null)
                decodedChunks[chunk.Ref.Sha256] = decoded;
        }
        var basis = export.Snapshot.Basis;
        var detail = request.ContextRepresentation == SceneContextRepresentation.Overview ? SpaceDetail.Outline : SpaceDetail.Mesh;
        var coverAsk = new CoverageAsk(
            basis,
            Aabb.Empty,
            detail,
            new SpaceCaptureRules([SourceKind.Host], [], [PrimKind.Solid, PrimKind.Mesh], [], [], detail != SpaceDetail.Outline),
            Boxes: [],
            AllowDisclosedOmissions: true);
        var coverage = SpaceCoverage.Cover(basis, export.Snapshot.SearchedBoxes(), coverAsk).Covered!;
        var projected = SceneProjector.Project(export.Snapshot, decodedChunks, capture.ReplayRequest, coverage, vertices, cancellationToken);
        var m = projected.Metadata;
        var sources = m.Sources.Select(s => capture.SourceReads.TryGetValue(s.Placement, out var r) ? s with { Read = r } : s).ToList();
        var unavailable = capture.ExtraUnavailable.Concat(m.UnavailableElements).ToList();
        var mergedCompleteness = capture.Completeness.Complete ? m.Completeness : capture.Completeness;
        var evidence = m.Evidence with {
            GeometryCost = capture.GeometryCost,
            Reused = capture.Reused,
            SearchedRegion = request.Bounds is not null && !request.FocusOnly && request.ContextRepresentation == SceneContextRepresentation.Meshes
                ? capture.SearchedRegion
                : null
        };
        return m with {
            Evidence = evidence,
            RequestedElementIds = capture.RequestedElementIds,
            Sources = sources,
            UnavailableElements = unavailable,
            Work = capture.Work,
            Completeness = mergedCompleteness
        };
    }

    internal static SceneRun? ReadRun(Element element, Transform transform) => Oriented.Run(element, transform);

    private static bool Finite(params double[] values) => values.All(v => !double.IsNaN(v) && !double.IsInfinity(v));
}
