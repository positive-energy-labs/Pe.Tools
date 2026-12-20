using System.IO;
using System.Numerics;
using Pe.Revit.Loader.Documents;

namespace Pe.Revit.Space;

/// <summary>Outcome of native spatial capture (<see cref="Scene.Capture" />).</summary>
public sealed class SceneCaptureResult {
    internal SceneCaptureResult(SceneArtifact artifact, SpaceSnapshot.Export export, SceneWork work) => (this.Artifact, this.Export, this.Work) = (artifact, export, work);
    public SceneArtifact Artifact { get; }
    internal SpaceSnapshot.Export Export { get; }
    internal SceneWork Work { get; }
}

/// <summary>Bounded native evidence capture for <c>revit.detail.space-scene</c>.
/// Capture stages immutable evidence only; pictures are projected on demand by <see cref="SceneProjector" />.</summary>
public static class Scene {
    /// <summary>Captures immutable native evidence (basis, searched boxes, focus readings, placed elements, chunks)
    /// and stages <c>snapshot.json</c> + chunks for every retainable capture outside a transaction.
    /// Does NOT project or encode a PSC1 picture.</summary>
    public static SceneCaptureResult Capture(
        Document document, SceneRequest request, System.Threading.CancellationToken cancellationToken = default, SpaceStaging? staging = null
    ) {
        if (request.YieldOnLimit || request.Resume is not null)
            throw new ArgumentException("Only a staged scene read can yield.");
        return Read(document, request, cancellationToken, staging, null, new SceneAcquisition()).Capture!;
    }

    /// <summary>Single direct picture read: projects PSC1 directly in Revit into private staging, and stages newly captured clean native link chunks for cross-session memory.</summary>
    public static SceneArtifact WritePicture(Document document, SceneRequest request, System.Threading.CancellationToken cancellationToken) {
        using var staging = SpaceStaging.Begin();
        using var vertices = new MemoryStream();
        var metadata = Write(document, request, vertices, cancellationToken, staging: staging, onRecorded: null);
        vertices.Position = 0;
        var staged = staging.Scene(output => SceneEncoder.Write(metadata, vertices, output));
        var artifact = SceneEncoder.Receipt(metadata, staged);
        return artifact with { Evidence = artifact.Evidence with { Staging = staging.Complete() } };
    }

    /// <summary>One bridge turn. Only a terminal read hands its private staging to the host.</summary>
    public static SceneArtifact ReadSlice(Document document, SceneRequest request, System.Threading.CancellationToken cancellationToken) {
        var (plan, staging) = request.Resume is { } token
            ? SpaceAcquisitionStore.Resume(token)
            : (new SceneAcquisition(), SpaceStaging.Begin());
        var suspended = false;
        try {
            cancellationToken.ThrowIfCancellationRequested();
            if ((request.YieldOnLimit || request.Resume is not null) && document.IsModifiable)
                throw new InvalidOperationException("A scene continuation cannot cross a transaction.");
            var result = Read(document, request, cancellationToken, staging, null, plan);
            if (result.Capture is not null) return result.Artifact;
            cancellationToken.ThrowIfCancellationRequested();
            var continuation = SpaceAcquisitionStore.Suspend(plan, staging);
            suspended = true;
            return result.Artifact with { Continuation = continuation };
        } finally {
            if (!suspended) staging.Dispose();
        }
    }

    private static (SceneArtifact Artifact, SceneCaptureResult? Capture, SceneMetadata? Metadata) Read(
        Document document, SceneRequest request, System.Threading.CancellationToken cancellationToken,
        SpaceStaging? staging, Action<ObservationKey>? onRecorded, SceneAcquisition plan, Stream? vertices = null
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

        var world = Timed("sources", () => SpaceWorld.SceneSources(document));
        if (!overview && (context != SceneContextRepresentation.None || request.LinkedFocus is { Count: > 0 }))
            foreach (var p in world.Partitions) if (p.Kind == SourceKind.IfcLink) IfcLinkSource.Prefetch(p);
        var host = world.Partitions[0];
        var oriented = new Oriented(budget);
        var focusReadings = plan.FocusReadings;
        var extraUnavailable = plan.Unavailable;
        var focusSubjects = plan.Focus;
        var focusCount = plan.FocusTriangles;
        var (extracted, extractedTriangles, sessionHits, rememberedHits, newCleanLinkCaptures) = (0, 0, 0, 0, 0);
        var reads = plan.Reads;
        var prefix = new SpaceAcquisitionStore.ReplayPrefix();
        var preloaded = request.Resume is null ? new Dictionary<(Placement, long), Element>() : null;
        using var writer = vertices is not null ? new BinaryWriter(vertices, System.Text.Encoding.UTF8, leaveOpen: true) : null;
        var sceneElements = writer is not null ? new List<SceneElement>() : null;
        var focusOutcomes = writer is not null ? new List<FocusOutcome>() : null;
        var writtenTris = 0;
        var writtenBounds = Aabb.Empty;
        var omitted = 0;
        IReadOnlyList<long> detached = [];
        void Cut(Partition partition) {
            var r = reads[partition.Placement];
            reads[partition.Placement] = r with { CutByBound = r.CutByBound + 1 };
        }

        SpaceAcquisitionStore.CapturedGeometry CaptureWhole(Partition partition, Element element, Aabb? elementBounds = null) {
            SpaceAcquisitionStore.CapturedGeometry captured;
            using var source = budget.Within(partition.Placement);
            var started = SceneBudget.Timestamp();
            try {
                captured = partition.CaptureScene(element, budget, oriented.Meshes, prefix, writer is not null, out var hit, out var cached, out var remembered, onRecorded, cancellationToken);
                if (remembered) rememberedHits++;
                if (hit) sessionHits++;
                else {
                    budget.RecordSliceMiss(started, cached);
                    if (captured.Acquisition is { Outcome: AcquisitionOutcome.Acquired, Reason: AcquisitionReason.None }
                        && captured.Rows.Length > 0 && SpaceGeometryMemory.CanRemember(partition, out _, out _))
                        newCleanLinkCaptures++;
                }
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

        void RecordFocusOutcome(Partition p, Element e, bool emittedAny, bool cropped) {
            var subject = new SubjectExclusion(p.DocumentKey, p.Placement, e.UniqueId);
            if (!emittedAny || cropped) {
                var reason = emittedAny
                    ? "Focus element was partially cropped by the requested bounds."
                    : "Focus element lay outside the requested bounds and was completely cropped.";
                focusOutcomes!.Add(new FocusOutcome(subject, FocusOutcomeKind.Cropped, reason));
                extraUnavailable.Add(new SceneUnavailableElement(e.Id.Value(), e.UniqueId, e.Category?.Name, reason));
                p.Outcomes.Add(new Acquisition(p.Placement, e.UniqueId, AcquisitionOutcome.Partial, AcquisitionReason.Unsupported));
            } else focusOutcomes!.Add(new FocusOutcome(subject, FocusOutcomeKind.Drawn));
        }

        void EmitPrimitive(Partition partition, Element element, Aabb bounds, SceneRun? run, SceneOrientedBox? box, bool isFocus) {
            if (plan.Crop is { } region && !bounds.Overlaps(region)) {
                if (isFocus) RecordFocusOutcome(partition, element, false, true);
                return;
            }
            if (run is null && box is null) box = SceneProjector.OverviewBox(bounds);
            if (run is null && box is { Frame: SceneBoxFrame.Bounds } && (!isFocus || overview))
                extraUnavailable.Add(new SceneUnavailableElement(element.Id.Value(), element.UniqueId, element.Category?.Name,
                    isFocus ? "Overview uses bounding box; native family geometry is not acquired." : "Overview uses bounding box; native geometry is not acquired."));
            var repBounds = run is not null ? run.Bounds() : box!.Bounds();
            if (isFocus) RecordFocusOutcome(partition, element, true, plan.Crop is { } clip && !SceneProjector.BoxContains(clip, repBounds));
            var catId = element.Category?.Id.Value();
            var row = new PrimRow(partition.Source, element.Id.Value(), element.UniqueId, element.Category?.Name ?? "<none>",
                PrimKind.Element, repBounds, 0, HeightRole: HeightRoles.Of(catId, element is ImportInstance));
            sceneElements!.Add(new SceneElement(partition.HandleFor(row), writtenTris * 3, 0, repBounds, isFocus,
                catId, run is null ? SceneRepresentation.OrientedBox : SceneRepresentation.Run, run, box));
            writtenBounds = writtenBounds.Union(repBounds);
        }

        void EmitMesh(Partition partition, Element element, SpaceAcquisitionStore.CapturedGeometry captured, bool isFocus) {
            var emittedAny = false;
            var cropped = false;
            var catId = element.Category?.Id.Value();
            var clip = isFocus ? request.Bounds is not null : plan.Proximity is null;
            var offset = 0;
            foreach (var row in captured.Rows) {
                var (count, rowBounds, rowCropped, budgetHit) = SceneProjector.EmitRow(row, captured.Triangles, offset,
                    row.Triangles, plan.Crop, plan.Proximity, plan.FocusIndex, plan.RunIndex, !plan.RunIndex.IsEmpty,
                    effectivePadding, isFocus, clip, Math.Max(0, request.MaxTriangles - writtenTris), writer, budget.Check);
                if (budgetHit) {
                    if (isFocus) throw new ArgumentException("Selected mesh exceeds maxTriangles; narrow focus or raise the budget.");
                    omitted++; plan.Limit ??= "output-budget"; Cut(partition);
                    partition.Outcomes.Add(new Acquisition(partition.Placement, element.UniqueId, AcquisitionOutcome.Deferred, AcquisitionReason.Budget));
                }
                if (rowCropped) cropped = true;
                if (count > 0) {
                    emittedAny = true;
                    sceneElements!.Add(new SceneElement(partition.HandleFor(row), writtenTris * 3, count * 3, rowBounds,
                        isFocus, catId, SceneRepresentation.Mesh, null));
                    writtenBounds = writtenBounds.Union(rowBounds);
                    writtenTris += count;
                }
                if (budgetHit) break;
                offset += row.Triangles;
            }
            if (isFocus) RecordFocusOutcome(partition, element, emittedAny, cropped);
        }

        var focusGeometryCalls = 0;
        void ResolveLinkIfc(Partition link) {
            if (overview || link.Kind != SourceKind.IfcLink || link.IfcResolved) return;
            using var source = budget.Within(link.Placement);
            Timed("ifcResolve", () => link.ResolveIfc(cancellationToken));
            budget.Observe();
        }
        void Warm(Partition link, IEnumerable<Element> elements) {
            ResolveLinkIfc(link);
            var targets = link.IfcDoc is { } ifcDoc
                ? elements.Where(e => !(IfcLinkSource.TryGetProduct(ifcDoc, e, out var prod) && ifcDoc.IsExactlyFaceted(prod)))
                : elements;
            using var source = budget.Within(link.Placement);
            Timed("remembered", () => SpaceGeometryMemory.WarmLink(link, targets, cancellationToken));
        }
        void Plan() {
            plan.Levels = Timed("levels", () => Levels.Read(document, cancellationToken));
            plan.ObservedAt = world.BuiltUtc;
            foreach (var p in world.Partitions)
                plan.Sources.Add(p.Placement, new(p.DocumentKey, p.LinkInstanceId, p.Data));
            // Resolve requested focus (UniqueIds joined with ElementIds); absent UniqueIds record ConfirmedAbsent.
            var resolvedFocusElements = new List<(Partition Source, Element Element)>();
            var resolvedFocusIds = new HashSet<(Placement, long)>();

            void AddFocusElement(Partition source, Element element) {
                if (resolvedFocusIds.Add((source.Placement, element.Id.Value())))
                    resolvedFocusElements.Add((source, element));
            }

            void ResolveFocus(Partition source, string uid) {
                var el = source.Doc.GetElement(uid);
                if (el is null) {
                    var subject = new SubjectExclusion(source.DocumentKey, source.Placement, uid);
                    focusReadings.Add(new FocusReading(subject, FocusReadingStatus.ConfirmedAbsent));
                    extraUnavailable.Add(new SceneUnavailableElement(0, uid, null, "Element is absent from this document."));
                    focusOutcomes?.Add(new FocusOutcome(subject, FocusOutcomeKind.ConfirmedAbsent, "Requested focus subject was confirmed absent at this model state."));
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
                // Snapshot captures plan axis-aligned boxes matching SpaceSearch; direct pictures keep oriented run reach.
                var reachCorners = request.Picture && run is not null
                    ? SceneProjector.RunReachCorners(run, effectivePadding).Select(v => new XYZ(v.X, v.Y, v.Z)).ToArray()
                    : searchBox.Corners();
                plannedMembers.Add((element.Id.Value(), box, searchBox, reachCorners));
            }
            detached = request.Bounds is null && writer is not null
                ? SceneProjector.FindDetached(plannedMembers.Select(m => (m.Id, m.Box)).ToList(), effectivePadding)
                : [];
            var plannedBound = request.Bounds ?? plannedMembers.Select(m => m.SearchBox).Aggregate(Aabb.Empty, SpatialBounds.Union);
            var plannedReach = request.Bounds is { } explicitPlan
                ? new List<XYZ[]> { explicitPlan.Corners() }
                : plannedMembers.Select(m => m.Corners).ToList();

            var plans = Timed("plan", () => world.Partitions.Select(p => context == SceneContextRepresentation.None || plannedReach.Count == 0
                ? ReachPlan.Empty(p) : p.Plan(plannedReach, plannedBound.Corners())).ToList());
            foreach (var group in resolvedFocusElements.GroupBy(e => e.Source)) {
                var index = plans.FindIndex(p => p.Source == group.Key);
                var reachPlan = plans[index];
                var keep = reachPlan.Keep.Concat(group.Select(e => e.Element.Id)).Distinct().ToArray();
                plans[index] = reachPlan with { Keep = keep, Counted = reachPlan.Counted + keep.Length - reachPlan.Keep.Count };
            }
            world.Acquisition = plan.Ledger = new GeometryLedger.Read(plans, overview);
            plan.PlannedBound = plannedBound;
            plan.Boxes = request.Bounds is { } boxForSearch ? [boxForSearch] : plannedMembers.Select(m => m.SearchBox).ToArray();
            plan.RequestedIds = ids.Concat(resolvedFocusElements.Where(e => e.Source == host)
                .Select(e => e.Element.Id.Value())).Distinct().ToList();
            var focusMeshTris = new List<Triangle3>();
            var focusBoxes = new List<Aabb>();
            var focusRunBoxes = new List<Aabb>();
            var focusEmits = writer is not null ? new List<(Partition Source, Element Element, Aabb Bounds, SceneRun? Run, SceneOrientedBox? Box, SpaceAcquisitionStore.CapturedGeometry? Mesh)>() : null;
            // 1. Acquire focus elements and record FocusReadings.
            if (writer is not null && !overview)
                foreach (var g in resolvedFocusElements.Where(e => e.Source.Kind != SourceKind.Host).GroupBy(e => e.Source))
                    Warm(g.Key, g.Select(e => e.Element));
            var drawnFocusCount = 0;
            foreach (var (source, element) in resolvedFocusElements) {
                budget.Check();
                var id = element.Id.Value();
                var subject = new SubjectExclusion(source.DocumentKey, source.Placement, element.UniqueId);
                if (!Ingest.Allowed(element)) {
                    focusReadings.Add(new FocusReading(subject, FocusReadingStatus.Present, source.SceneBounds(element)));
                    extraUnavailable.Add(new SceneUnavailableElement(id, element.UniqueId, element.Category?.Name,
                        "Element has no supported visible scene representation."));
                    focusOutcomes?.Add(new FocusOutcome(subject, FocusOutcomeKind.Failed, "Element has no supported visible scene representation."));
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
                    focusEmits?.Add((source, element, repBounds, run, null, null));
                    drawnFocusCount++;
                    continue;
                }
                if (bounds is { } frameBounds && request.ContextRepresentation != SceneContextRepresentation.Meshes) {
                    var frameScope = budget.Within(source.Placement);
                    var frame = overview ? SceneProjector.OverviewBox(frameBounds) : oriented.Family(element, source.Transform, source.DocumentKey);
                    frameScope.Dispose();
                    if (frame is not null) {
                        RecordPrimitive(source, element, frameBounds, null, frame);
                        focusReadings.Add(new FocusReading(subject, FocusReadingStatus.Present, frameBounds));
                        focusSubjects.Add(subject);
                        focusBoxes.Add(frameBounds);
                        focusEmits?.Add((source, element, frameBounds, null, frame, null));
                        drawnFocusCount++;
                        continue;
                    }
                }
                if (overview) {
                    focusReadings.Add(new FocusReading(subject, FocusReadingStatus.Present, null));
                    extraUnavailable.Add(new SceneUnavailableElement(id, element.UniqueId, element.Category?.Name, "Overview: no bounding box available."));
                    focusOutcomes?.Add(new FocusOutcome(subject, FocusOutcomeKind.Failed, "Overview: no bounding box available."));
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
                    focusOutcomes?.Add(new FocusOutcome(subject, FocusOutcomeKind.Failed, "No visible mesh was produced at Medium or Fine detail."));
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
                focusEmits?.Add((source, element, elBox.MinX <= elBox.MaxX ? elBox : bounds ?? Aabb.Empty, null, null, captured));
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
            phases["focus"] = clock.Elapsed.TotalMilliseconds - phases.GetValueOrDefault("levels")
                - phases.GetValueOrDefault("sources") - phases.GetValueOrDefault("plan");
            focusGeometryCalls = budget.GeometryCalls;
            plan.Crop = crop;
            plan.Reach = reach.Select(box => (IReadOnlyList<double>)box.SelectMany(p => new[] { p.X, p.Y, p.Z }).ToArray()).ToArray();
            plan.FocusIndex = new SceneFocusIndex(focusBoxes.ToArray());
            plan.RunIndex = new SceneFocusIndex(focusRunBoxes.ToArray());
            plan.Proximity = context == SceneContextRepresentation.Meshes && focusMeshTris.Count > 0
                ? Bvh<Triangle3>.Build(focusMeshTris.ToArray())
                : null;
            plan.ProjectedTriangles = plan.FocusTriangles = focusCount;
            if (focusEmits is not null) {
                foreach (var f in focusEmits) {
                    if (f.Mesh is not null) EmitMesh(f.Source, f.Element, f.Mesh, isFocus: true);
                    else EmitPrimitive(f.Source, f.Element, f.Bounds, f.Run, f.Box, isFocus: true);
                }
                plan.ProjectedTriangles = writtenTris;
            }

            // Inventory every loaded placement before spending context budget. Only ids and managed
            // values cross the yield, in collector order for overview and proximity order for meshes.
            var members = new List<SceneAcquisitionCursor.Member>();
            if (context != SceneContextRepresentation.None && plannedReach.Count > 0) {
                foreach (var planned in plans) {
                    var p = planned.Source;
                    budget.Check();
                    var read = Timed("reach", () => p.Load(planned));
                    ResolveLinkIfc(p);
                    if (writer is not null && !overview && p.Kind != SourceKind.Host)
                        Warm(p, read.Kept);
                    var kept = 0;
                    var failed = 0;
                    foreach (var element in read.Kept) {
                        budget.Check();
                        var id = element.Id.Value();
                        if (resolvedFocusIds.Contains((p.Placement, id))) continue;
                        var bounds = overview ? null : Timed("bounds", () => p.SceneBounds(element));
                        if (!overview && bounds is null) {
                            plan.Limit ??= "missing-bounds";
                            failed++;
                            p.Outcomes.Add(new Acquisition(p.Placement, element.UniqueId, AcquisitionOutcome.Failed, AcquisitionReason.Unsupported));
                            continue;
                        }
                        if (!overview) kept++;
                        preloaded![(p.Placement, id)] = element;
                        members.Add(new(p.Placement, p.Source, id, element.UniqueId, bounds));
                    }
                    reads.Add(p.Placement, new SceneSourceRead(read.Counted, kept, read.Excluded, read.RejectedAfterLoad,
                        failed, read.Milliseconds, read.QueryMilliseconds, read.ExcludeMilliseconds, read.IterateMilliseconds,
                        p.IfcMode, p.IfcFallbackReason));
                }
            }
            plan.Cursor = new SceneAcquisitionCursor(request, world.EvidenceBasis, members, plan.FocusIndex, crop);
        }

        try {
            if (request.Resume is null) Plan();
            else plan.Rebind(world, request);
            var cursor = plan.Cursor;
            var partitions = world.Partitions.ToDictionary(p => p.Placement);
            var visited = new Dictionary<Placement, int>();
            var crop = plan.Crop;
            var levels = plan.Levels;
            var yielding = false;
            while (cursor.Remaining > 0) {
                budget.Check();
                var stop = budget.EvaluateSliceStop(prefix);
                if (stop != SceneSliceStopKind.Continue) {
                    yielding = request.YieldOnLimit;
                    if (!yielding) plan.Limit ??= request.Resume is null
                        ? SceneSlicePolicy.LimitReason(stop) : SceneSlicePolicy.TerminalExhaustedReason;
                    break;
                }
                if (!overview && plan.ProjectedTriangles >= request.MaxTriangles) {
                    plan.Limit ??= "output-budget";
                    break;
                }
                var member = cursor.Next(cancellationToken);
                visited[member.Placement] = visited.GetValueOrDefault(member.Placement) + 1;
                var partition = partitions[member.Placement];
                var element = preloaded is not null && preloaded.TryGetValue((member.Placement, member.ElementId), out var cachedEl)
                    ? cachedEl
                    : partition.Doc.GetElement(member.ElementId.ToElementId());
                if (element is null || element.UniqueId != member.UniqueId)
                    throw new InvalidOperationException("Scene member changed. Start a new capture.");
                if (overview) {
                    var started = SceneBudget.Timestamp();
                    var ovScope = budget.Within(partition.Placement);
                    var ovRead = SpaceAcquisitionStore.TryCaptureOverview(partition, element, prefix,
                        () => Timed("runs", () => ReadRun(element, Transform.Identity)),
                        out var ovBox, out var ovRun, out var ovHit, out var ovCached);
                    ovScope.Dispose();
                    if (!ovRead) {
                        plan.Limit ??= "missing-bounds";
                        Cut(partition);
                        partition.Outcomes.Add(new Acquisition(partition.Placement, element.UniqueId, AcquisitionOutcome.Failed, AcquisitionReason.Unsupported));
                        continue;
                    }
                    var r = reads[partition.Placement];
                    reads[partition.Placement] = r with { Kept = r.Kept + 1 };
                    RecordPrimitive(partition, element, ovBox, ovRun, null);
                    if (writer is not null) EmitPrimitive(partition, element, ovBox, ovRun, null, isFocus: false);
                    if (ovHit) sessionHits++;
                    else budget.RecordSliceMiss(started, ovCached);
                    continue;
                }
                var bounds = member.Bounds!.Value;
                try {
                    var captured = CaptureWhole(partition, element, bounds);
                    if (captured.Acquisition.Outcome is AcquisitionOutcome.Partial or AcquisitionOutcome.Failed) {
                        plan.Limit ??= "missing-geometry";
                        Cut(partition);
                        omitted++;
                    } else if (writer is not null) {
                        EmitMesh(partition, element, captured, isFocus: false);
                        plan.ProjectedTriangles = writtenTris;
                    } else {
                        plan.ProjectedTriangles += SceneProjector.CountSurvivingTriangles(captured.Rows, captured.Triangles,
                            crop, plan.Proximity, plan.FocusIndex, plan.RunIndex, !plan.RunIndex.IsEmpty, effectivePadding);
                    }
                } catch (SceneLimitException ex) {
                    plan.Limited++;
                    plan.Limit = ex.Reason;
                    Cut(partition);
                    if (ex.Reason != "element-acquisition-limit") break;
                }
            }

            phases["uncachedContext"] = budget.Slice.UncachedWorkMilliseconds;
            var deferred = cursor.Remaining;
            var limit = yielding ? SceneSlicePolicy.ResumableLimitReason : plan.Limit;
            plan.GeometryRead |= budget.GeometryCalls > 0 || extracted > sessionHits;
            plan.SessionHit |= sessionHits > 0;
            plan.TotalTriangles += extractedTriangles;
            var broad = reads.Values.Sum(r => r.Counted);
            var detail = overview ? SpaceDetail.Outline : SpaceDetail.Mesh;
            world.QuestionScope = crop;
            world.Reach = plan.Reach;
            world.Detail = detail;
            world.AcquisitionRequested = !overview;
            world.Reused = plan.SessionHit && !plan.GeometryRead;

            // A terminal limit records every remaining member, even in a later placement.
            // A yield records none of them and never seals a partial observation.
            if (!yielding) {
                foreach (var member in cursor.Pending) {
                    budget.Check();
                    var partition = partitions[member.Placement];
                    Cut(partition);
                    partition.Outcomes.Add(new Acquisition(member.Placement, member.UniqueId, AcquisitionOutcome.Deferred, AcquisitionReason.Budget));
                    if (member.Bounds is { } box) partition.RecordKnownBounds(member.UniqueId, box);
                }
            }

            var searches = new List<SpaceSearch>();
            if (!yielding && context != SceneContextRepresentation.None && plan.Boxes.Count > 0) {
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
                    searches.Add(new SpaceSearch(plan.Boxes, detail, captureRules, omissions));
                }
            }

            if (writer is not null && sceneElements!.Count == 0)
                throw limit is not null
                    ? new InvalidOperationException($"Scene acquisition stopped ({limit}) before a representation could be published.")
                    : new ArgumentException("No representation fits this scope and triangle budget.");

            // The ledger snapshot is needed only for a sealed capture. Do not copy all prior
            // tessellation identities into every progress report.
            if (yielding) world.Acquisition = null;
            var evidence = Timed("evidence", () => world.EvidenceFor(world.Partitions, Filter.Default));
            SpaceSnapshot.Export? export = null;
            SpaceStagingReceipt? stagingReceipt = null;
            var priorBytes = staging?.ChunkBytes ?? 0;
            var stagingStart = clock.Elapsed.TotalMilliseconds;
            if (yielding) {
                plan.StageNew(world, staging!, cancellationToken);
                var remaining = world.Partitions.Where(p => cursor.RemainingAt(p.Placement) > 0)
                    .Select(p => new CoverageGap(p.Placement, null, CoverageReason.Deferred, cursor.RemainingAt(p.Placement)));
                evidence = evidence with { Coverage = SpaceCoverage.CollapseDeferrals(evidence.Coverage.Concat(remaining)) };
            } else if (writer is null || (staging is not null && !document.IsModifiable && newCleanLinkCaptures > 0)) {
                var linkOnly = writer is not null;
                export = Timed("snapshot", () => SpaceSnapshot.Build(world, evidence, linkOnly ? null : levels,
                    linkOnly ? [] : searches, linkOnly ? null : focusReadings, linkOnly));
                stagingStart = clock.Elapsed.TotalMilliseconds;
            }
            if (export is not null && staging is not null && !document.IsModifiable) {
                budget.Check();
                staging.Snapshot(export, cancellationToken);
                budget.Check();
                if (writer is null) stagingReceipt = staging.Complete();
            }

            phases["finishStaging"] = clock.Elapsed.TotalMilliseconds - stagingStart;

            // Close the API hold ONLY AFTER staging completes, measuring the full synchronous native callback exit.
            apiHold.Dispose();
            phases["ledger"] = world.Partitions.Sum(p => p.LedgerMilliseconds);
            var basisValidations = world.Partitions.Count(p => p.HasValidatedBasis);
            var ledgerTouches = world.Partitions.Sum(p => p.LedgerTouches);
            var work = new SceneWork(broad, extracted, extractedTriangles, clock.Elapsed.TotalMilliseconds,
                budget.PeakRetainedTriangles, budget.NativeCalls, budget.Diagnostics(), budget.NativeTriangles,
                budget.GeometryCalls - focusGeometryCalls, phases,
                budget.Slice.LongestHoldMilliseconds, budget.Slice.CumulativeHoldMilliseconds, budget.Slice.HoldCount,
                basisValidations, ledgerTouches, sessionHits, rememberedHits, budget.Sources.Records());

            var completeness = SceneCompleteness.From(evidence, deferred, plan.Limited, limit, focusOutcomes,
                exactDetail: detail != SpaceDetail.Outline);
            if (writer is not null) {
                var sceneSources = evidence.Sources.Select(src => {
                    var p = world.Partitions.FirstOrDefault(part => part.Placement == src.Placement);
                    var unread = world.Unread.FirstOrDefault(u => u.PlacementChainUniqueId == src.Placement.LinkUniqueId);
                    var srcRead = p is not null && reads.TryGetValue(p.Placement, out var r)
                        ? (p.IfcMode is { } m ? r with { IfcMode = m, IfcFallbackReason = p.IfcFallbackReason } : r)
                        : null;
                    return new SceneSource(src.Placement, src.DocumentKey ?? "", p?.LinkInstanceId ?? unread?.LinkInstanceId,
                        src.ToHost, src.Availability, p?.Doc.Title ?? unread?.Name ?? "", srcRead,
                        p is null ? null : PeDocumentIdentity.SourceOf(p.Doc).Value);
                }).ToList();
                return (null!, null, new SceneMetadata(SceneProjector.Format, evidence, crop ?? writtenBounds, writtenTris,
                    sceneElements!, plan.RequestedIds, omitted, sceneSources,
                    context == SceneContextRepresentation.None ? "focus" : "context",
                    extraUnavailable, work, completeness, detached, levels) {
                    RequestedContextPaddingFt = requestedPadding, EffectiveContextPaddingFt = effectivePadding
                });
            }
            var totalElements = export?.Snapshot.Sources.Sum(s => s.Elements.Count) ?? world.Partitions.Sum(p => p.Captured.Count);
            var levelReceipt = new SceneLevelReceipt(
                levels.Planes.Sum(p => p.Members.Count), levels.Planes.Count,
                levels.Planes.Count(p => p.Members.Count > 1), levels.Sources.Count(s => s.Status != "loaded"), levels.Work);
            var receipt = new SceneReceipt(
                SceneProjector.Format, SpatialEvidence.HostInternalFt,
                evidence.DocumentKey, evidence.Revision, evidence.ObservedAt,
                crop ?? plan.PlannedBound, plan.TotalTriangles, totalElements,
                focusSubjects.Count, Math.Max(0, totalElements - focusSubjects.Count),
                ids.Count + uniqueIds.Count + (request.LinkedFocus?.Count ?? 0), 0, extraUnavailable.Count,
                evidence.Sources.Count, evidence.Sources.Count(s => s.Availability != SceneSourceState.Loaded),
                0, context == SceneContextRepresentation.None ? "focus" : "context",
                work, completeness, levelReceipt);
            // Capture draws NO unused PSC1 picture; Artifact ref is empty until Pe.Space projects on demand.
            var sceneEvidence = SceneEvidence.From(evidence, new SceneArtifactReference("", "", 0)) with {
                Staging = stagingReceipt
            };
            var artifact = new SceneArtifact(receipt, sceneEvidence) {
                StagedChunkBytes = (staging?.ChunkBytes ?? 0) - priorBytes,
                Progress = world.Observations.Select(o => {
                    var p = world.Partitions.FirstOrDefault(part => part.Placement == o.Placement);
                    var readInfo = reads.GetValueOrDefault(o.Placement);
                    return new SceneReadProgress(o.Placement, o.Availability, readInfo?.Counted ?? 0,
                        visited.GetValueOrDefault(o.Placement), cursor.RemainingAt(o.Placement),
                        p?.IfcMode ?? readInfo?.IfcMode, p?.IfcMode is not null ? p.IfcFallbackReason : readInfo?.IfcFallbackReason);
                }).ToArray()
            };
            if (export is null) return (artifact, null, null);
            return (artifact, new SceneCaptureResult(artifact, export, work), null);
        } finally {
            apiHold.Dispose();
            oriented.Meshes.Entries.Clear();
        }
    }

    /// <summary>Single-pass direct picture write: captures native evidence and emits PSC1 vertices directly
    /// without staging snapshot/chunks or running a second projection pass (<see cref="WritePicture" /> and Revit tests).</summary>
    public static SceneMetadata Write(Document document, SceneRequest request, Stream vertices,
        System.Threading.CancellationToken cancellationToken = default, SpaceStaging? staging = null) =>
        Write(document, request, vertices, cancellationToken, staging, onRecorded: null);

    internal static SceneMetadata Write(Document document, SceneRequest request, Stream vertices,
        System.Threading.CancellationToken cancellationToken, SpaceStaging? staging, Action<ObservationKey>? onRecorded) {
        if (request.YieldOnLimit || request.Resume is not null)
            throw new ArgumentException("Only a staged scene read can yield.");
        return Read(document, request, cancellationToken, staging, onRecorded, new SceneAcquisition(), vertices).Metadata!;
    }

    internal static SceneRun? ReadRun(Element element, Transform transform) => Oriented.Run(element, transform);

    private static bool Finite(params double[] values) => values.All(v => !double.IsNaN(v) && !double.IsInfinity(v));
}
