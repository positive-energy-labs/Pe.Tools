using System.Numerics;
using System.Text;

namespace Pe.Space;

/// <summary>Result of projecting a <see cref="SpaceObservationSnapshot" /> into a PSC1 scene.
/// <see cref="FocusOutcomes" /> are stamped strictly AFTER clipping and budgeting.</summary>
public sealed record SceneProjectionResult(
    SceneMetadata Metadata,
    IReadOnlyList<CoverageGap> Omissions,
    IReadOnlyList<FocusOutcome> FocusOutcomes,
    bool Truncated,
    string? LimitReason
);

/// <summary>
///     The single portable PSC1 scene projector. Consumes proven <see cref="Coverage" /> from
///     <see cref="SpaceCoverage.Cover" />, emits clipped/budgeted geometry, records post-emission
///     <see cref="FocusOutcome" /> per requested focus subject, and constructs <see cref="SceneCompleteness" />
///     ONLY in its final step, from <c>(Coverage, FocusOutcome[])</c> after clipping and budgeting.
/// </summary>
public static partial class SceneProjector {
    public const string Format = "space-scene-v6";

    private sealed class FocusTracker(SubjectExclusion subject, long elementId, string? category) {
        public SubjectExclusion Subject { get; } = subject;
        public long ElementId { get; } = elementId;
        public string? Category { get; } = category;
        public bool ConfirmedAbsent { get; set; }
        public string? RemovedByProposal { get; set; }
        public string? PreFailure { get; set; }
        public bool EmittedAny { get; set; }
        public bool Cropped { get; set; }
    }

    public static SceneProjectionResult Project(
        SpaceObservationSnapshot snapshot,
        IReadOnlyDictionary<string, DecodedGeometryChunk> decodedChunks,
        SceneReplayRequest request,
        Coverage coverage,
        Stream vertices,
        CancellationToken cancellation = default
    ) {
        if (request.Validate() is { } validationError)
            throw new ArgumentException(validationError, nameof(request));
        if (coverage is null) throw new ArgumentNullException(nameof(coverage));

        var dedupFocus = SpaceReplay.DeduplicateFocus(request.Focus);
        var overview = request.ContextRepresentation == SceneContextRepresentation.Overview;
        var requestedPadding = request.ContextPaddingFt;
        var effectivePadding = overview ? requestedPadding : Math.Max(5.0, requestedPadding);
        var contextMode = request.ContextRepresentation;

        // Build rigid source frames and element lookup maps once.
        var basis = snapshot.Basis;
        var hostPlacement = new Placement(basis.HostDocumentKey, null);
        var obsByPlacement = basis.Sources.ToDictionary(s => s.Placement);
        var frames = new Dictionary<Placement, Frame3>(basis.Sources.Count);
        foreach (var srcObs in basis.Sources) {
            if (Frame3.TryFromMatrix(srcObs.ToHost, out var f) && f.IsRigid)
                frames[srcObs.Placement] = f;
        }

        var sourceByPlacement = new Dictionary<Placement, PlacedSourceSnapshot>(snapshot.Sources.Count);
        var elementLookup = new Dictionary<(Placement Placement, string UniqueId), (PlacedSourceSnapshot Source, PlacedElementRef Element)>();
        foreach (var src in snapshot.Sources) {
            sourceByPlacement[src.Placement] = src;
            foreach (var el in src.Elements)
                elementLookup[(src.Placement, el.SubjectUniqueId)] = (src, el);
        }
        var focusReadingLookup = new Dictionary<(Placement Placement, string UniqueId), FocusReading>();
        foreach (var fr in snapshot.FocusReadings ?? []) {
            if (fr?.Subject is not null) focusReadingLookup[(fr.Subject.Placement, fr.Subject.SubjectUniqueId)] = fr;
        }

        var requestedIds = new List<long>();
        var focusKeySet = new HashSet<(Placement Placement, string UniqueId)>();
        var focusTrackers = new List<FocusTracker>(dedupFocus.Count);
        var trackerByKey = new Dictionary<(Placement Placement, string UniqueId), FocusTracker>(dedupFocus.Count);
        var unavailable = new List<SceneUnavailableElement>();

        var focusMeshes = new List<(PlacedSourceSnapshot Source, PlacedElementRef Ref, PrimRow Row, Triangle3[] Tris)>();
        var focusRuns = new List<(PlacedSourceSnapshot Source, PlacedElementRef Ref, Aabb Bounds, SceneRun Run)>();
        var focusBoxes = new List<(PlacedSourceSnapshot Source, PlacedElementRef Ref, Aabb Bounds, SceneOrientedBox Box)>();
        var focusReachBoxes = new List<(long Id, Aabb Box, Vec3[] Corners)>();
        var focusTriCount = 0;

        var omissions = new List<CoverageGap>();
        var omissionAt = new Dictionary<(Placement Placement, string? Subject, CoverageReason Reason), int>();
        // One gap per key. Two producers naming one key describe the same missing things, so the larger count stands: a
        // disclosed placement-wide deferral (count 1) never hides the capture's counted gap for it.
        void AddOmission(Placement p, string? subject, CoverageReason reason, int count = 1, Aabb? box = null) {
            if (count < 1) return;
            if (!omissionAt.TryGetValue((p, subject, reason), out var at)) {
                omissionAt[(p, subject, reason)] = omissions.Count;
                omissions.Add(new CoverageGap(p, subject, reason, count, box));
            } else if (count > omissions[at].Count) {
                omissions[at] = new CoverageGap(p, subject, reason, count, box);
            }
        }

        foreach (var unread in SourceInventory.UnreadCoverageGaps(basis.Sources))
            AddOmission(unread.Placement, unread.SubjectUniqueId, unread.Reason, unread.Count);
        var approxPlacementsWithSubjects = new HashSet<Placement>(
            snapshot.Coverage
                .Where(cg => cg.Reason == CoverageReason.Approximate && cg.SubjectUniqueId is not null)
                .Select(cg => cg.Placement));
        foreach (var o in coverage.DisclosedOmissions) {
            if (o.Reason == CoverageReason.Approximate && o.SubjectUniqueId is null
                && approxPlacementsWithSubjects.Contains(o.Placement))
                continue;
            AddOmission(o.Placement, o.SubjectUniqueId, o.Reason);
        }
        foreach (var cg in snapshot.Coverage)
            AddOmission(cg.Placement, cg.SubjectUniqueId, cg.Reason, cg.Count, cg.Box);

        PlacedGeometry PlaceElement(PlacedSourceSnapshot src, PlacedElementRef el) {
            if (el.ChunkSha256 is not { Length: > 0 } sha
                || !decodedChunks.TryGetValue(sha, out var decoded)
                || !frames.TryGetValue(src.Placement, out var frame))
                return new PlacedGeometry([], []);
            return frame.PlaceRows(decoded.Rows, decoded.Triangles, src.SourceIndex,
                PlacementPrecision.PackedFloat32, includeCurves: false);
        }

        var chunkRefBySha = new Dictionary<string, GeometryChunkRef>(StringComparer.OrdinalIgnoreCase);
        foreach (var cr in snapshot.Chunks) chunkRefBySha[cr.Sha256] = cr;
        bool HasRenderableMesh(PlacedElementRef el) =>
            el.ChunkSha256 is { Length: > 0 } sha
            && (el.Outcome == AcquisitionOutcome.Acquired
                || (el.Outcome == AcquisitionOutcome.Approximate
                    && chunkRefBySha.TryGetValue(sha, out var cr)
                    && cr.Key.Representation == RepresentationKind.IfcDirectMesh));

        Aabb? TryBoxFromChunk(PlacedSourceSnapshot src, PlacedElementRef el) {
            if (!HasRenderableMesh(el))
                return null;
            var placed = PlaceElement(src, el);
            if (placed.Rows.Length == 0) return null;
            var b = Aabb.Empty;
            foreach (var row in placed.Rows) b = b.Union(row.Box);
            return b.MinX > b.MaxX ? null : b;
        }

        static Handle HandleFor(PlacedSourceSnapshot src, PrimRow row) =>
            SpatialEvidenceRules.BuildHandle(src.DocumentKey ?? "", src.Placement, src.LinkInstanceId, row);

        // 1. Collect focus candidates (outcomes are NOT stamped until after clipping and budgeting!).
        foreach (var focusSub in dedupFocus) {
            cancellation.ThrowIfCancellationRequested();
            var fKey = (focusSub.Placement, focusSub.SubjectUniqueId);
            focusKeySet.Add(fKey);

            var hasReading = focusReadingLookup.TryGetValue(fKey, out var reading)
                && reading.Subject.DocumentKey == focusSub.DocumentKey;
            if (hasReading && reading!.Status == FocusReadingStatus.ConfirmedAbsent) {
                var absentTracker = new FocusTracker(focusSub, 0, null) { ConfirmedAbsent = true, RemovedByProposal = reading.RemovedByProposal };
                focusTrackers.Add(absentTracker);
                trackerByKey[fKey] = absentTracker;
                continue;
            }

            if (!elementLookup.TryGetValue(fKey, out var entry)
                || (!string.IsNullOrEmpty(entry.Source.DocumentKey) && entry.Source.DocumentKey != focusSub.DocumentKey)) {
                var absentTracker = new FocusTracker(focusSub, 0, null) {
                    PreFailure = "Requested focus subject is absent from the observation snapshot."
                };
                focusTrackers.Add(absentTracker);
                trackerByKey[fKey] = absentTracker;
                continue;
            }

            var (src, el) = entry;
            var tracker = new FocusTracker(focusSub, el.ElementId, el.Category);
            focusTrackers.Add(tracker);
            trackerByKey[fKey] = tracker;
            requestedIds.Add(el.ElementId);

            if (el.Run is { } run) {
                var runBounds = run.Bounds();
                focusRuns.Add((src, el, runBounds, run));
                focusReachBoxes.Add((el.ElementId, runBounds, RunReachCorners(run, effectivePadding)));
                continue;
            }

            if (contextMode != SceneContextRepresentation.Meshes) {
                if (el.OrientedBox is { } symBox) {
                    var obBounds = symBox.Bounds();
                    focusBoxes.Add((src, el, obBounds, symBox));
                    focusReachBoxes.Add((el.ElementId, obBounds, obBounds.Expand(effectivePadding).Corners()));
                    if (overview && symBox.Frame == SceneBoxFrame.Bounds)
                        unavailable.Add(new SceneUnavailableElement(el.ElementId, el.SubjectUniqueId, el.Category,
                            "Overview uses bounding box; native family geometry is not acquired."));
                    continue;
                }
                if (overview && (el.HostBox ?? TryBoxFromChunk(src, el)) is { } hb) {
                    var ovBox = OverviewBox(hb);
                    focusBoxes.Add((src, el, hb, ovBox));
                    focusReachBoxes.Add((el.ElementId, hb, hb.Expand(effectivePadding).Corners()));
                    unavailable.Add(new SceneUnavailableElement(el.ElementId, el.SubjectUniqueId, el.Category,
                        "Overview uses bounding box; native family geometry is not acquired."));
                    continue;
                }
            }

            if (overview) {
                tracker.PreFailure = "Overview: no bounding box available.";
                continue;
            }

            if (HasRenderableMesh(el)) {
                var placed = PlaceElement(src, el);
                if (placed.Rows.Length > 0) {
                    if (focusTriCount + placed.Triangles.Length > request.MaxTriangles)
                        throw new ArgumentException("Selected mesh exceeds maxTriangles; narrow focus or raise the budget.");
                    focusTriCount += placed.Triangles.Length;
                    var offset = 0;
                    var elBox = Aabb.Empty;
                    foreach (var row in placed.Rows) {
                        var slice = new Triangle3[row.Triangles];
                        Array.Copy(placed.Triangles, offset, slice, 0, row.Triangles);
                        offset += row.Triangles;
                        focusMeshes.Add((src, el, row, slice));
                        elBox = elBox.Union(row.Box);
                    }
                    focusReachBoxes.Add((el.ElementId, elBox, elBox.Expand(effectivePadding).Corners()));
                    continue;
                }
            }

            tracker.PreFailure = el.Outcome == AcquisitionOutcome.Failed
                ? "Element geometry acquisition failed."
                : "No visible mesh was produced at Medium or Fine detail.";
        }

        // 2. Compute crop, detached focus members, focus bounds index, and exact proximity BVH.
        Aabb? crop = request.Bounds;
        var reachCorners = new List<Vec3[]>();
        if (contextMode != SceneContextRepresentation.None) {
            if (request.Bounds is { } explicitBounds) {
                reachCorners.Add(explicitBounds.Corners());
            } else {
                foreach (var m in focusReachBoxes) reachCorners.Add(m.Corners);
            }
            if (crop is null && reachCorners.Count > 0) {
                var c = Aabb.Empty;
                foreach (var poly in reachCorners)
                    foreach (var p in poly)
                        c = c.Include(Triangle3.Pack(p));
                crop = c;
            }
        }

        IReadOnlyList<long> detached = request.Bounds is null
            ? FindDetached(focusReachBoxes.Select(m => (m.Id, m.Box)).ToList(), effectivePadding)
            : [];

        var focusIndex = new SceneFocusIndex(
            focusMeshes.Select(m => m.Row.Box)
                .Concat(focusRuns.Select(r => r.Bounds))
                .Concat(focusBoxes.Select(b => b.Bounds))
                .ToArray());
        var runIndex = new SceneFocusIndex(focusRuns.Select(r => r.Bounds).ToArray());
        var proximity = contextMode == SceneContextRepresentation.Meshes && focusMeshes.Count > 0
            ? Bvh<Triangle3>.Build(focusMeshes.SelectMany(m => m.Tris).ToArray())
            : null;

        // 3. Emit elements + packed float32 vertices, updating post-emission focus trackers.
        var elements = new List<SceneElement>();
        var triangles = 0;
        var writtenBounds = Aabb.Empty;
        var omitted = 0;
        var deferred = 0;
        var limited = 0;
        string? limit = null;
        var extractedElements = 0;
        var extractedTriangles = 0;
        var acquisitions = new List<Acquisition>();
        // A capture's deferred context elements are one counted gap per placement, not rows: each is a deferred candidate,
        // known before drawing, so a later output budget never hides that the capture itself stopped (the host continues it).
        var placementDeferred = contextMode == SceneContextRepresentation.None ? 0
            : snapshot.Coverage.Where(g => g is { Reason: CoverageReason.Deferred, SubjectUniqueId: null }).Sum(g => g.Count);
        if (placementDeferred > 0) (deferred, limit) = (placementDeferred, "acquisition-budget");

        using var writer = new BinaryWriter(vertices, Encoding.UTF8, leaveOpen: true);

        void EmitMesh(PlacedSourceSnapshot src, PlacedElementRef el, PrimRow row, Triangle3[] source, bool isFocus) {
            FocusTracker? tracker = isFocus && trackerByKey.TryGetValue((src.Placement, el.SubjectUniqueId), out var t) ? t : null;
            var added = ProposalWorld.IsAddedShape(el);
            if (crop is { } region && !row.Box.Overlaps(region)) {
                if (tracker is not null) tracker.Cropped = true;
                return;
            }
            if (tracker is not null && crop is { } clipBox && !BoxContains(clipBox, row.Box))
                tracker.Cropped = true;

            var containsMask = !isFocus && proximity is not null
                ? ContainingBodyMask(row, source, 0, source.Length, focusIndex)
                : null;
            var kept = new List<Triangle3>(source.Length);
            var bounds = Aabb.Empty;
            var stopped = false;

            for (var i = 0; i < source.Length; i++) {
                if ((i & 255) == 0) cancellation.ThrowIfCancellationRequested();
                var tri = source[i];
                var pa = Triangle3.Pack(tri.A);
                var pb = Triangle3.Pack(tri.B);
                var pc = Triangle3.Pack(tri.C);
                var contains = containsMask is not null && containsMask[i];
                if (!isFocus && !PassesContextProximity(pa, pb, pc, contains, proximity, runIndex, focusRuns.Count > 0, effectivePadding))
                    continue;

                if ((isFocus || proximity is null) && crop is { } box) {
                    var triBox = TriBox(pa, pb, pc);
                    if (tracker is not null && !BoxContains(box, triBox)) tracker.Cropped = true;
                    foreach (var clipped in ClipTriangle(pa, pb, pc, box)) {
                        if (!Take(clipped.A, clipped.B, clipped.C)) break;
                    }
                } else if (!Take(pa, pb, pc)) {
                    break;
                }
                if (stopped) break;
            }

            if (kept.Count == 0) {
                if (tracker is not null) tracker.Cropped = true;
                return;
            }
            if (tracker is not null) tracker.EmittedAny = true;
            elements.Add(new SceneElement(HandleFor(src, row), triangles * 3, kept.Count * 3, bounds, isFocus,
                el.CategoryId, SceneRepresentation.Mesh, null));
            foreach (var tri in kept) {
                writer.Write((float)tri.A.X); writer.Write((float)tri.A.Y); writer.Write((float)tri.A.Z);
                writer.Write((float)tri.B.X); writer.Write((float)tri.B.Y); writer.Write((float)tri.B.Z);
                writer.Write((float)tri.C.X); writer.Write((float)tri.C.Y); writer.Write((float)tri.C.Z);
            }
            writtenBounds = writtenBounds.Union(bounds);
            triangles += kept.Count;
            extractedElements++;
            extractedTriangles += kept.Count;
            if (!added) {
                var isDirectMesh = el.Outcome == AcquisitionOutcome.Approximate
                    && el.ChunkSha256 is { Length: > 0 } sha
                    && chunkRefBySha.TryGetValue(sha, out var cr)
                    && cr.Key.Representation == RepresentationKind.IfcDirectMesh;
                acquisitions.Add(new Acquisition(src.Placement, el.SubjectUniqueId,
                    isDirectMesh ? AcquisitionOutcome.Approximate : AcquisitionOutcome.Acquired, AcquisitionReason.None));
            }

            bool Take(Vector3 a, Vector3 b, Vector3 c) {
                if (triangles + kept.Count >= request.MaxTriangles) {
                    if (isFocus) throw new ArgumentException("Selected mesh exceeds maxTriangles; narrow focus or raise the budget.");
                    // Proposed geometry is what an alternative's picture is about: draw it whole or refuse by edit id.
                    if (el.Proposal is { } proposal) throw new ProposalBudgetException([proposal]);
                    omitted++;
                    limit ??= "output-budget";
                    AddOmission(src.Placement, el.SubjectUniqueId, CoverageReason.Deferred);
                    acquisitions.Add(new Acquisition(src.Placement, el.SubjectUniqueId, AcquisitionOutcome.Deferred, AcquisitionReason.Budget));
                    stopped = true;
                    return false;
                }
                kept.Add(Triangle3.FromPacked(a, b, c, row.Source));
                bounds = bounds.Union(TriBox(a, b, c));
                return true;
            }
        }

        void EmitPrimitive(PlacedSourceSnapshot src, PlacedElementRef el, Aabb bounds, SceneRun? run, SceneOrientedBox? box, bool isFocus) {
            FocusTracker? tracker = isFocus && trackerByKey.TryGetValue((src.Placement, el.SubjectUniqueId), out var t) ? t : null;
            if (crop is { } region && !bounds.Overlaps(region)) {
                if (tracker is not null) tracker.Cropped = true;
                return;
            }
            var added = ProposalWorld.IsAddedShape(el);
            if (run is null && box is null) {
                box = OverviewBox(bounds);
                if (!added)
                    unavailable.Add(new SceneUnavailableElement(el.ElementId, el.SubjectUniqueId, el.Category,
                        "Overview uses bounding box; native geometry is not acquired."));
            }
            bounds = run is not null ? run.Bounds() : box!.Bounds();
            if (tracker is not null) {
                if (crop is { } clipBox && !BoxContains(clipBox, bounds)) tracker.Cropped = true;
                tracker.EmittedAny = true;
            }
            var row = new PrimRow(src.SourceIndex, el.ElementId, el.SubjectUniqueId, el.Category ?? "<none>",
                PrimKind.Element, bounds, 0, HeightRole: el.HeightRole ?? HeightRole.None) { Proposal = el.Proposal };
            elements.Add(new SceneElement(HandleFor(src, row), triangles * 3, 0, bounds, isFocus,
                el.CategoryId, run is null ? SceneRepresentation.OrientedBox : SceneRepresentation.Run, run, box));
            if (!added) {
                acquisitions.Add(new Acquisition(src.Placement, el.SubjectUniqueId, AcquisitionOutcome.Approximate, AcquisitionReason.Unsupported));
                AddOmission(src.Placement, el.SubjectUniqueId, CoverageReason.Approximate);
            }
            writtenBounds = writtenBounds.Union(bounds);
        }

        // Focus first: meshes, oriented boxes, then runs (deterministic order).
        foreach (var m in focusMeshes) EmitMesh(m.Source, m.Ref, m.Row, m.Tris, isFocus: true);
        foreach (var b in focusBoxes) EmitPrimitive(b.Source, b.Ref, b.Bounds, null, b.Box, isFocus: true);
        foreach (var r in focusRuns) EmitPrimitive(r.Source, r.Ref, r.Bounds, r.Run, null, isFocus: true);

        // 4. Context elements.
        var broadCandidates = 0;
        if (contextMode != SceneContextRepresentation.None) {
            var candidates = new List<(PlacedSourceSnapshot Source, PlacedElementRef Ref, Aabb Bounds, PlacedGeometry? Placed)>();
            foreach (var src in snapshot.Sources) {
                if (!obsByPlacement.TryGetValue(src.Placement, out var obs) || obs.Availability != SceneSourceState.Loaded)
                    continue;
                foreach (var el in src.Elements) {
                    cancellation.ThrowIfCancellationRequested();
                    if (focusKeySet.Contains((src.Placement, el.SubjectUniqueId))) continue;
                    broadCandidates++;

                    Aabb? elBox = el.HostBox;
                    PlacedGeometry? placed = null;
                    if (!overview && HasRenderableMesh(el)) {
                        placed = PlaceElement(src, el);
                        if (elBox is null && placed.Value.Rows.Length > 0) {
                            var b = Aabb.Empty;
                            foreach (var row in placed.Value.Rows) b = b.Union(row.Box);
                            elBox = b;
                        }
                    } else if (elBox is null && el.Run is { } r) {
                        elBox = r.Bounds();
                    } else if (elBox is null && el.OrientedBox is { } ob) {
                        elBox = ob.Bounds();
                    } else if (elBox is null) {
                        elBox = TryBoxFromChunk(src, el);
                    }

                    if (elBox is not { } knownBox) {
                        if (SpatialEvidenceRules.ToCoverageReason(el.Outcome) is { } missingReason
                            && el.Outcome is AcquisitionOutcome.Partial or AcquisitionOutcome.Failed or AcquisitionOutcome.Deferred) {
                            if (el.Outcome == AcquisitionOutcome.Deferred) {
                                deferred++;
                                limit ??= "acquisition-budget";
                            } else {
                                omitted++;
                                limit ??= "missing-geometry";
                            }
                            AddOmission(src.Placement, el.SubjectUniqueId, missingReason);
                            acquisitions.Add(new Acquisition(src.Placement, el.SubjectUniqueId, el.Outcome, el.Reason));
                        }
                        continue;
                    }
                    if (crop is { } region && !knownBox.Overlaps(region)) continue;
                    candidates.Add((src, el, knownBox, placed));
                }
            }

            candidates = IncrementalAcquisitionPlanner.OrderCandidates(
                candidates,
                focusIndex,
                request.Bounds ?? crop,
                static c => c.Bounds,
                static _ => false,
                static c => c.Source.SourceIndex,
                static c => c.Ref.ElementId);
            // Proposed geometry is what an alternative's picture is about: it draws before any observed context can spend the budget.
            candidates = candidates.Where(c => c.Ref.Proposal is not null).Concat(candidates.Where(c => c.Ref.Proposal is null)).ToList();

            for (var i = 0; i < candidates.Count; i++) {
                cancellation.ThrowIfCancellationRequested();
                var c = candidates[i];
                if (overview) {
                    if (c.Ref.Outcome == AcquisitionOutcome.Deferred) {
                        deferred++;
                        limit ??= "acquisition-budget";
                        AddOmission(c.Source.Placement, c.Ref.SubjectUniqueId, CoverageReason.Deferred);
                        acquisitions.Add(new Acquisition(c.Source.Placement, c.Ref.SubjectUniqueId, c.Ref.Outcome, c.Ref.Reason));
                        continue;
                    }
                    EmitPrimitive(c.Source, c.Ref, c.Bounds, c.Ref.Run, c.Ref.OrientedBox, isFocus: false);
                    continue;
                }
                if (triangles >= request.MaxTriangles) {
                    var dropped = candidates.Skip(i).Select(r => r.Ref.Proposal).OfType<string>().Distinct().ToArray();
                    if (dropped.Length > 0) throw new ProposalBudgetException(dropped);
                    limit ??= "output-budget";
                    for (var j = i; j < candidates.Count; j++) {
                        var rest = candidates[j];
                        deferred++;
                        AddOmission(rest.Source.Placement, rest.Ref.SubjectUniqueId, CoverageReason.Deferred);
                        acquisitions.Add(new Acquisition(rest.Source.Placement, rest.Ref.SubjectUniqueId,
                            AcquisitionOutcome.Deferred, AcquisitionReason.Budget));
                    }
                    break;
                }
                if (HasRenderableMesh(c.Ref) && c.Placed is { } placed) {
                    var offset = 0;
                    foreach (var row in placed.Rows) {
                        var slice = new Triangle3[row.Triangles];
                        Array.Copy(placed.Triangles, offset, slice, 0, row.Triangles);
                        offset += row.Triangles;
                        EmitMesh(c.Source, c.Ref, row, slice, isFocus: false);
                    }
                } else if (c.Ref.Outcome is AcquisitionOutcome.Partial or AcquisitionOutcome.Failed) {
                    omitted++;
                    limit ??= "missing-geometry";
                    AddOmission(c.Source.Placement, c.Ref.SubjectUniqueId, SpatialEvidenceRules.ToCoverageReason(c.Ref.Outcome)!.Value);
                    acquisitions.Add(new Acquisition(c.Source.Placement, c.Ref.SubjectUniqueId, c.Ref.Outcome, c.Ref.Reason));
                } else if (c.Ref.Outcome == AcquisitionOutcome.Deferred) {
                    deferred++;
                    limit ??= "acquisition-budget";
                    AddOmission(c.Source.Placement, c.Ref.SubjectUniqueId, CoverageReason.Deferred);
                    acquisitions.Add(new Acquisition(c.Source.Placement, c.Ref.SubjectUniqueId, c.Ref.Outcome, c.Ref.Reason));
                } else if (c.Ref.Outcome == AcquisitionOutcome.Approximate) {
                    EmitPrimitive(c.Source, c.Ref, c.Bounds, c.Ref.Run, c.Ref.OrientedBox, isFocus: false);
                }
            }
        }

        // 5. Stamp post-emission FocusOutcomes AFTER clipping and budgeting.
        var focusOutcomes = new List<FocusOutcome>(focusTrackers.Count + (request.UnresolvedElementIds?.Count ?? 0));
        foreach (var tracker in focusTrackers) {
            if (tracker.RemovedByProposal is { } removedBy) {
                // Not an omission: the alternative has no such element, so nothing was left undrawn. The edit id is the disclosure.
                var reason = $"Requested focus subject was removed by proposed edit '{removedBy}'.";
                focusOutcomes.Add(new FocusOutcome(tracker.Subject, FocusOutcomeKind.RemovedByProposal, reason, removedBy));
                unavailable.Add(new SceneUnavailableElement(tracker.ElementId, tracker.Subject.SubjectUniqueId, tracker.Category, reason));
            } else if (tracker.ConfirmedAbsent) {
                var reason = "Requested focus subject was confirmed absent at this model state.";
                focusOutcomes.Add(new FocusOutcome(tracker.Subject, FocusOutcomeKind.ConfirmedAbsent, reason));
                unavailable.Add(new SceneUnavailableElement(tracker.ElementId, tracker.Subject.SubjectUniqueId, tracker.Category, reason));
                AddOmission(tracker.Subject.Placement, tracker.Subject.SubjectUniqueId, CoverageReason.FailedGeometry);
            } else if (tracker.PreFailure is { } failReason) {
                focusOutcomes.Add(new FocusOutcome(tracker.Subject, FocusOutcomeKind.Failed, failReason));
                unavailable.Add(new SceneUnavailableElement(tracker.ElementId, tracker.Subject.SubjectUniqueId, tracker.Category, failReason));
                AddOmission(tracker.Subject.Placement, tracker.Subject.SubjectUniqueId, CoverageReason.FailedGeometry);
            } else if (!tracker.EmittedAny || tracker.Cropped) {
                var reason = tracker.EmittedAny
                    ? "Focus element was partially cropped by the requested bounds."
                    : "Focus element lay outside the requested bounds and was completely cropped.";
                focusOutcomes.Add(new FocusOutcome(tracker.Subject, FocusOutcomeKind.Cropped, reason));
                unavailable.Add(new SceneUnavailableElement(tracker.ElementId, tracker.Subject.SubjectUniqueId, tracker.Category, reason));
                AddOmission(tracker.Subject.Placement, tracker.Subject.SubjectUniqueId, CoverageReason.PartialGeometry);
            } else {
                focusOutcomes.Add(new FocusOutcome(tracker.Subject, FocusOutcomeKind.Drawn));
            }
        }
        foreach (var unresolvedId in (request.UnresolvedElementIds ?? []).Distinct()) {
            requestedIds.Add(unresolvedId);
            var subKey = $"element-id:{unresolvedId}";
            var reason = $"Requested focus element id {unresolvedId} was not resolved to a UniqueId.";
            focusOutcomes.Add(new FocusOutcome(new SubjectExclusion(basis.HostDocumentKey, hostPlacement, subKey), FocusOutcomeKind.Failed, reason));
            unavailable.Add(new SceneUnavailableElement(unresolvedId, null, null, reason));
            AddOmission(hostPlacement, subKey, CoverageReason.FailedGeometry);
        }

        if (elements.Count == 0) {
            if (limit is not null)
                throw new InvalidOperationException($"Scene acquisition stopped ({limit}) before a representation could be published.");
            throw new ArgumentException("No representation fits this scope and triangle budget.");
        }

        // 6. Finalize SceneCompleteness ONLY from (Coverage, FocusOutcome[]) after clipping/budgeting.
        var resolvedReach = reachCorners.Count > 0
            ? (IReadOnlyList<IReadOnlyList<double>>)reachCorners.Select(poly => (IReadOnlyList<double>)poly.SelectMany(v => v.ToArray()).ToArray()).ToArray()
            : null;
        var resolvedCategories = elements.Select(e => e.Handle.Category)
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .OrderBy(c => c, StringComparer.OrdinalIgnoreCase)
            .ToArray();
        var resolved = new Resolved(
            snapshot.Sources.Select(s => s.Kind).Distinct().ToArray(),
            resolvedCategories,
            [PrimKind.Solid, PrimKind.Mesh],
            [], [],
            crop ?? writtenBounds,
            resolvedReach,
            overview ? SpaceDetail.Outline : SpaceDetail.Mesh,
            AcquisitionRequested: !overview);

        var evidence = new SpatialEvidence(
            basis.HostDocumentKey,
            basis.Revision,
            snapshot.ObservedAt,
            SpatialEvidence.HostInternalFt,
            resolved,
            basis.Sources,
            SpatialEvidenceRules.DeduplicateAcquisitions(acquisitions),
            omissions) {
            ObservationId = string.IsNullOrWhiteSpace(snapshot.ObservationId) ? null : snapshot.ObservationId
        };

        var sceneSources = basis.Sources.Select(srcObs => {
            sourceByPlacement.TryGetValue(srcObs.Placement, out var placedSrc);
            return new SceneSource(
                srcObs.Placement, srcObs.DocumentKey ?? "", placedSrc?.LinkInstanceId,
                srcObs.ToHost, srcObs.Availability, placedSrc?.Name ?? "", null, placedSrc?.SdkSource);
        }).ToList();

        var work = new SceneWork(broadCandidates, extractedElements, extractedTriangles, 0);
        var directIfc = IsDirectIfcSnapshot(snapshot, evidence);
        var nativeVerified = !directIfc && IsNativeVerifiedSnapshot(snapshot, evidence);
        var completeness = SceneCompleteness.From(evidence, deferred, limited, limit, focusOutcomes,
            coverage.ExactDetail && contextMode != SceneContextRepresentation.Overview,
            nativeVerified: nativeVerified,
            isDirectIfc: directIfc);
        var levels = snapshot.Levels ?? new SceneLevels([], [], new SceneLevelWork(0, 0, 0));

        var metadata = new SceneMetadata(
            Format, evidence, crop ?? writtenBounds, triangles, elements, requestedIds, omitted,
            sceneSources, contextMode == SceneContextRepresentation.None ? "focus" : "context",
            unavailable, work, completeness, detached, levels) {
            RequestedContextPaddingFt = requestedPadding,
            EffectiveContextPaddingFt = effectivePadding
        };

        var truncated = omitted > 0 || deferred > 0
            || completeness.LimitReason is "output-budget" or "acquisition-budget" or SceneSlicePolicy.ResumableLimitReason or SceneSlicePolicy.TerminalExhaustedReason;

        return new SceneProjectionResult(metadata, omissions, focusOutcomes, truncated, completeness.LimitReason);
    }

    private static bool IsDirectIfcSnapshot(SpaceObservationSnapshot snapshot, SpatialEvidence evidence) =>
        (!string.IsNullOrEmpty(snapshot.RuleVersion)
            && snapshot.RuleVersion.StartsWith("ifc-direct-unverified/", StringComparison.OrdinalIgnoreCase))
        || SceneCompleteness.HasDirectIfcMarker(evidence)
        || snapshot.Sources.Any(s => s.Elements.Any(e =>
            e.SubjectUniqueId.StartsWith(SceneCompleteness.DirectIfcSubjectPrefix, StringComparison.OrdinalIgnoreCase)))
        || snapshot.Chunks.Any(c =>
            c.Key.Representation == RepresentationKind.IfcDirectMesh
            || c.Key.UniqueId.StartsWith(SceneCompleteness.DirectIfcSubjectPrefix, StringComparison.OrdinalIgnoreCase)
            || c.Key.VersionGuid.StartsWith("ifc-sha256:", StringComparison.OrdinalIgnoreCase));

    private static bool IsNativeVerifiedSnapshot(SpaceObservationSnapshot snapshot, SpatialEvidence evidence) =>
        string.Equals(snapshot.RuleVersion, SpaceReplayProtocol.DefaultRuleVersion, StringComparison.Ordinal)
        && SceneCompleteness.HasCompleteNativeProvenance(evidence);

    private static bool BoxContains(Aabb outer, Aabb inner) {
        const double eps = 1e-4;
        return inner.MinX >= outer.MinX - eps && inner.MaxX <= outer.MaxX + eps
            && inner.MinY >= outer.MinY - eps && inner.MaxY <= outer.MaxY + eps
            && inner.MinZ >= outer.MinZ - eps && inner.MaxZ <= outer.MaxZ + eps;
    }
}
