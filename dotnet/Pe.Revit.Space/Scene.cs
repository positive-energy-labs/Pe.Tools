using System.IO;
using System.Numerics;
using Pe.Revit.Loader.Documents;

namespace Pe.Revit.Space;

/// <summary>Bounded native acquisition for scenes, projected once per op through the portable <see cref="SceneProjector" />.</summary>
public static class Scene {
    /// <param name="staging">When given, a scene that searched one complete region stages its replayable snapshot there.</param>
    public static SceneMetadata Write(
        Document document,
        SceneRequest request,
        Stream vertices,
        System.Threading.CancellationToken cancellationToken = default,
        SpaceStaging? staging = null
    ) {
        var clock = System.Diagnostics.Stopwatch.StartNew();
        if (request.MaxTriangles is < SceneReplayRequest.MinTriangles or > SceneReplayRequest.MaxAllowedTriangles)
            throw new ArgumentException($"maxTriangles must be between {SceneReplayRequest.MinTriangles} and {SceneReplayRequest.MaxAllowedTriangles}.");
        if (!Enum.IsDefined(typeof(SceneContextRepresentation), request.ContextRepresentation))
            throw new ArgumentException("contextRepresentation must be overview, none or meshes.");
        if (!Finite(request.ContextPaddingFt) || request.ContextPaddingFt is < SceneReplayRequest.MinContextPaddingFt or > SceneReplayRequest.MaxContextPaddingFt)
            throw new ArgumentException($"contextPaddingFt must be between {SceneReplayRequest.MinContextPaddingFt} and {SceneReplayRequest.MaxContextPaddingFt}.");

        var declared = request.Region?.Resolve(document);
        if (declared is { } admitted) {
            if (request.Bounds is { } given && !admitted.Contains(given))
                throw new ArgumentException("bounds must lie inside the region.");
            if (request.ElementIds is not { Count: > 0 } && request.UniqueIds is not { Count: > 0 })
                request = request with { Bounds = request.Bounds ?? admitted };
        }
        if (request.Bounds is { } b && (!Finite(b.MinX, b.MinY, b.MinZ, b.MaxX, b.MaxY, b.MaxZ)
            || b.MinX >= b.MaxX || b.MinY >= b.MaxY || b.MinZ >= b.MaxZ))
            throw new ArgumentException("bounds must be finite ordered host-internal-ft bounds.");
        var ids = new HashSet<long>(request.ElementIds ?? []);
        // Focus named by UniqueId resolves in this document; an unknown one is disclosed, never guessed.
        var unresolved = new List<string>();
        foreach (var uniqueId in (request.UniqueIds ?? []).Distinct()) {
            if (string.IsNullOrWhiteSpace(uniqueId)) throw new ArgumentException("uniqueIds must not be blank.");
            if (document.GetElement(uniqueId) is { } named) ids.Add(named.Id.Value());
            else unresolved.Add(uniqueId);
        }
        var focusNamed = ids.Count > 0 || unresolved.Count > 0;
        if (request.FocusOnly && (!focusNamed || request.Bounds is not null))
            throw new ArgumentException("focusOnly requires elementIds or uniqueIds and cannot specify bounds.");
        var overview = request.ContextRepresentation == SceneContextRepresentation.Overview;
        var requestedPadding = request.ContextPaddingFt;
        var effectivePadding = overview ? requestedPadding : Math.Max(5.0, requestedPadding);
        var context = request.FocusOnly ? SceneContextRepresentation.None : request.ContextRepresentation;
        if (context == SceneContextRepresentation.Meshes && !focusNamed && request.Bounds is null)
            throw new ArgumentException("meshes context requires elementIds, uniqueIds or explicit bounds.");
        if (request.SliceMaxElements is <= 0)
            throw new ArgumentException("sliceMaxElements must be positive.");
        if (request.SliceMaxMilliseconds is { } sliceMs && (!Finite(sliceMs) || sliceMs <= 0))
            throw new ArgumentException("sliceMaxMilliseconds must be a finite positive number.");

        var budget = new SceneBudget(request.MaxTriangles, cancellationToken, request.SliceMaxElements, request.SliceMaxMilliseconds);
        // The API hold spans this whole call; the slice clock starts at the first context-loop stop check, so fixed
        // setup (levels, plan, focus, reach, bounds) never spends sliceMaxMilliseconds (SceneSliceClock).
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

        if (declared is { } inside)
            foreach (var id in ids)
                if (document.GetElement(id.ToElementId()) is { } candidate && host.SceneBounds(candidate) is { } box && !inside.Contains(box))
                    throw new ArgumentException($"Element {id} lies outside the region; a scene's focus elements must lie inside it.");

        var plannedMembers = new List<(long Id, Aabb Box, XYZ[] Corners)>();
        foreach (var id in ids) {
            if (document.GetElement(id.ToElementId()) is not { } element || host.SceneBounds(element) is not { } box) continue;
            var run = ReadRun(element, Transform.Identity);
            if (run is not null) box = run.Bounds();
            plannedMembers.Add((id, box, run is null
                ? box.Expand(effectivePadding).Corners()
                : SceneProjector.RunReachCorners(run, effectivePadding).Select(v => v.AsXyz()).ToArray()));
        }
        var plannedBound = request.Bounds ?? plannedMembers.Select(m => m.Box.Expand(effectivePadding)).Aggregate(Aabb.Empty, SpatialBounds.Union);
        var plannedReach = request.Bounds is { } explicitPlan
            ? new List<XYZ[]> { explicitPlan.Corners() }
            : plannedMembers.Select(m => m.Corners).ToList();

        var plans = Timed("plan", () => world.Partitions.Select(p => context == SceneContextRepresentation.None
            ? ReachPlan.Empty(p) : p.Plan(plannedReach, plannedBound.Corners())).ToList());
        var hostPlan = plans[0];
        var hostIds = hostPlan.Keep.Concat(ids.Select(id => id.ToElementId()).Where(id => document.GetElement(id) is not null)).Distinct().ToArray();
        plans[0] = hostPlan with { Keep = hostIds, Counted = hostPlan.Counted + hostIds.Length - hostPlan.Keep.Count };
        world.Acquisition = new GeometryLedger.Read(plans, overview);

        var oriented = new Oriented(budget);
        var focusSubjects = new List<SubjectExclusion>();
        var focusMeshTris = new List<Triangle3>();
        var focusBoxes = new List<Aabb>();
        var focusRunBoxes = new List<Aabb>();
        // Focus named but never drawn; the projector counts each as missing focus (never complete or exact).
        var undrawnFocus = unresolved
            .Select(uniqueId => new SceneUnavailableElement(0, uniqueId, null, "No element has this UniqueId in this document."))
            .ToList();
        var focusBounds = Aabb.Empty;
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
        // Every element this call reads, in order; a resumable stop requires all of it still in session memory.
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
            // Only an uncached read spends sliceMaxMilliseconds; a warm session hit is replay and spends nothing.
            var started = SceneBudget.Timestamp();
            try {
                captured = partition.CaptureScene(element, budget, oriented.Meshes, prefix, out var hit, out var cached);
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

        try {
            // 1. Acquire focus elements.
            var drawnFocusCount = 0;
            foreach (var id in ids) {
                budget.Check();
                var element = document.GetElement(id.ToElementId());
                if (element is null || !Ingest.Allowed(element)) {
                    undrawnFocus.Add(new SceneUnavailableElement(id, element?.UniqueId, element?.Category?.Name,
                        element is null ? "Element is absent from this document." : "Element has no supported visible scene representation."));
                    continue;
                }
                var subject = new SubjectExclusion(host.DocumentKey, host.Placement, element.UniqueId);
                var bounds = host.SceneBounds(element);
                var run = bounds is not null ? ReadRun(element, host.Transform) : null;
                if (run is not null && bounds is not null) {
                    var repBounds = run.Bounds();
                    RecordPrimitive(host, element, repBounds, run, null);
                    focusSubjects.Add(subject);
                    focusBoxes.Add(repBounds);
                    focusRunBoxes.Add(repBounds);
                    focusBounds = focusBounds.Union(repBounds);
                    drawnFocusCount++;
                    continue;
                }
                if (bounds is { } frameBounds && request.ContextRepresentation != SceneContextRepresentation.Meshes) {
                    var frame = overview ? SceneProjector.OverviewBox(frameBounds) : oriented.Family(element, host.Transform, host.DocumentKey);
                    if (frame is not null) {
                        RecordPrimitive(host, element, frameBounds, null, frame);
                        focusSubjects.Add(subject);
                        focusBoxes.Add(frameBounds);
                        focusBounds = focusBounds.Union(frameBounds);
                        drawnFocusCount++;
                        continue;
                    }
                }
                if (overview) {
                    undrawnFocus.Add(new SceneUnavailableElement(id, element.UniqueId, element.Category?.Name, "Overview: no bounding box available."));
                    continue;
                }
                SpaceAcquisitionStore.CapturedGeometry captured;
                try { captured = CaptureWhole(host, element, bounds); }
                catch (SceneLimitException ex) {
                    throw new InvalidOperationException($"Exact focus acquisition stopped ({ex.Reason}); no partial focus artifact was published. Narrow the selected scope.", ex);
                }
                if (captured.Rows.Length == 0) {
                    undrawnFocus.Add(new SceneUnavailableElement(id, element.UniqueId, element.Category?.Name, "No visible mesh was produced at Medium or Fine detail."));
                    continue;
                }
                if (focusCount + captured.Triangles.Length > request.MaxTriangles)
                    throw new ArgumentException("Selected mesh exceeds maxTriangles; narrow elementIds or raise the budget.");
                focusCount += captured.Triangles.Length;
                focusSubjects.Add(subject);
                foreach (var t in captured.Triangles) focusMeshTris.Add(t.AsTriangle());
                foreach (var row in captured.Rows) {
                    focusBoxes.Add(row.Box);
                    focusBounds = focusBounds.Union(row.Box);
                }
                drawnFocusCount++;
            }
            if (focusNamed && drawnFocusCount == 0 && request.Bounds is null)
                throw new ArgumentException("None of the requested focus elements produced a visible host representation"
                    + (unresolved.Count > 0 ? $" (no element has UniqueId {string.Join(", ", unresolved)})." : "."));

            Aabb? crop = request.Bounds;
            var reach = new List<XYZ[]>();
            if (context != SceneContextRepresentation.None) {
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

            // 2. Acquire context elements once (stopping cleanly at slice or triangle budget so excess elements are never tessellated).
            var projectedTriangles = focusCount;
            if (context != SceneContextRepresentation.None) {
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
                        if (partition.Kind == SourceKind.Host && ids.Contains(element.Id.Value())) continue;
                        if (overview && budget.EvaluateSliceStop(prefix) is var overviewStop and not SceneSliceStopKind.Continue) {
                            sliceStopped = true;
                            limit ??= SceneSlicePolicy.LimitReason(overviewStop);
                            deferred += read.Kept.Count - idx;
                            for (var rem = idx; rem < read.Kept.Count; rem++) DeferCandidate(partition, read.Kept[rem]);
                            break;
                        }
                        var box = Timed("bounds", () => partition.SceneBounds(element));
                        if (box is null) {
                            limit ??= "missing-bounds";
                            Cut(partition);
                            partition.Outcomes.Add(new Acquisition(partition.Placement, element.UniqueId, AcquisitionOutcome.Failed, AcquisitionReason.Unsupported));
                            continue;
                        }
                        reads[partition] = reads[partition] with { Kept = reads[partition].Kept + 1 };
                        if (overview) {
                            // Overview has no session cache: every element is an uncached read that spends the slice.
                            var started = SceneBudget.Timestamp();
                            RecordPrimitive(partition, element, box.Value, Timed("runs", () => ReadRun(element, partition.Transform)), null);
                            prefix.Unsessioned();
                            budget.RecordSliceMiss(started, cachedInSession: false);
                            continue;
                        }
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
                        var captured = CaptureWhole(candidate.Source, candidate.Element, candidate.Bounds);
                        if (captured.Acquisition.Outcome is AcquisitionOutcome.Partial or AcquisitionOutcome.Failed) {
                            limit ??= "missing-geometry";
                            Cut(candidate.Source);
                        } else {
                            // Count only triangles that survive focus proximity / crop so remote compound bodies never prematurely trip MaxTriangles.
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

            // 3. Build canonical snapshot once and project PSC1 once through SceneProjector.
            world.QuestionScope = crop;
            world.Reach = reach.Select(box => (IReadOnlyList<double>)box.SelectMany(p => new[] { p.X, p.Y, p.Z }).ToArray()).ToArray();
            world.Representation = SpaceRepresentations.For(context);
            world.AcquisitionRequested = !overview;
            world.Reused = sessionHits > 0 && budget.GeometryCalls == 0;
            if (!overview && context != SceneContextRepresentation.None && proximity is null && crop is { } sceneScope) {
                var omissions = world.OmissionsFor(world.Partitions).ToList();
                if (limit is not null && !omissions.Any(o => o.Box is null))
                    omissions.Add(new Omission(host.Placement, null, CoverageReason.Deferred, null));
                var searched = world.AskedRegion(sceneScope, curves: false);
                if (searched.Rules.CoversBox(sceneScope)) world.SearchedRegion = searched with { Omissions = omissions };
            }

            var evidence = world.EvidenceFor(world.Partitions, Filter.Default);
            var projectionBounds = crop ?? (focusBounds == Aabb.Empty ? new Aabb(0, 0, 0, 1, 1, 1) : focusBounds);
            var export = SpaceSnapshot.BuildForProjection(world, evidence, levels, projectionBounds);
            if (staging is not null && evidence.SearchedRegion is not null && !document.IsModifiable) {
                staging.Snapshot(export);
            }

            var decodedChunks = new Dictionary<string, DecodedGeometryChunk>(export.Chunks.Count, StringComparer.OrdinalIgnoreCase);
            foreach (var chunk in export.Chunks) {
                if (SpaceGeometryChunkCodec.TryDecodeVerified(chunk.Bytes, chunk.Ref, out var decoded, out _) && decoded is not null)
                    decodedChunks[chunk.Ref.Sha256] = decoded;
            }

            apiHold.Dispose();
            phases["ledger"] = world.Partitions.Sum(p => p.LedgerMilliseconds);
            var basisValidations = world.Partitions.Count(p => p.HasValidatedBasis);
            var ledgerTouches = world.Partitions.Sum(p => p.LedgerTouches);
            var work = new SceneWork(broad, extracted, extractedTriangles, clock.Elapsed.TotalMilliseconds,
                budget.PeakRetainedTriangles, budget.NativeCalls, budget.Diagnostics(), budget.NativeTriangles,
                budget.GeometryCalls - focusGeometryCalls, phases,
                budget.Slice.LongestHoldMilliseconds, budget.Slice.CumulativeHoldMilliseconds, budget.Slice.HoldCount,
                basisValidations, ledgerTouches, sessionHits);

            var sourceReads = reads.ToDictionary(
                kv => kv.Key.Placement,
                kv => new SceneSourceRead(kv.Value.Reach.Counted, kv.Value.Kept, kv.Value.Reach.Excluded,
                    kv.Value.Reach.RejectedAfterLoad, kv.Value.Cut, kv.Value.Reach.Milliseconds,
                    kv.Value.Reach.QueryMilliseconds, kv.Value.Reach.ExcludeMilliseconds, kv.Value.Reach.IterateMilliseconds));

            var replayRequest = new SceneReplayRequest(focusSubjects, requestedPadding, context, request.MaxTriangles, request.Bounds);
            var liveContext = new SceneLiveProjectionContext(
                RequestedElementIds: ids.ToList(),
                UndrawnFocus: undrawnFocus,
                SourceReads: sourceReads,
                Work: work,
                DeferredCandidates: deferred,
                AcquisitionLimitedElements: limited,
                AcquisitionLimitReason: limit,
                GeometryCost: evidence.GeometryCost,
                Reused: evidence.Reused);

            var projected = SceneProjector.Project(export.Snapshot, decodedChunks, replayRequest, vertices, cancellationToken, liveContext);
            var m = projected.Metadata;
            return new SceneMetadata("space-scene-v6", m.Evidence, m.Bounds, m.Triangles, m.Elements, m.RequestedElementIds,
                m.OmittedElements, m.Sources, m.Phase, m.UnavailableElements, m.Work, m.Completeness, m.DetachedElementIds, m.Levels) {
                RequestedContextPaddingFt = m.RequestedContextPaddingFt,
                EffectiveContextPaddingFt = m.EffectiveContextPaddingFt
            };
        } finally {
            apiHold.Dispose();
            oriented.Meshes.Entries.Clear();
        }
    }

    internal static SceneRun? ReadRun(Element element, Transform transform) => Oriented.Run(element, transform);

    private static bool Finite(params double[] values) => values.All(v => !double.IsNaN(v) && !double.IsInfinity(v));
}
