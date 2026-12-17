using System.Numerics;
using System.Text;

namespace Pe.Space;

/// <summary>Optional live-read telemetry attached by the Revit adapter without changing geometry or membership.</summary>
public sealed record SceneLiveProjectionContext(
    IReadOnlyList<long>? RequestedElementIds = null,
    IReadOnlyDictionary<Placement, SceneSourceRead>? SourceReads = null,
    SceneWork? Work = null,
    int? DeferredCandidates = null,
    int AcquisitionLimitedElements = 0,
    string? AcquisitionLimitReason = null,
    GeometryCost? GeometryCost = null,
    bool Reused = false
);

/// <summary>The observation does not hold what the scene asks for (a focus it never inspected, a reach it never searched, a
/// representation it never read). Replay answers it as a gap; a live capture projecting its own snapshot never raises it.</summary>
public sealed class SceneCoverageException(SpaceReplayGapKind kind, RegionGap regionGap, string message, Aabb? neededBox = null)
    : Exception(message) {
    public SpaceReplayGapKind Kind { get; } = kind;
    public RegionGap RegionGap { get; } = regionGap;
    public Aabb? NeededBox { get; } = neededBox;
}

/// <summary>Result of projecting a <see cref="SpaceObservationSnapshot" /> into a PSC1 scene.</summary>
public sealed record SceneProjectionResult(
    SceneMetadata Metadata,
    IReadOnlyList<CoverageGap> Omissions,
    IReadOnlyList<SubjectExclusion> DrawnFocus,
    IReadOnlyList<SubjectExclusion> MissingFocus,
    bool AllFocusDrawn,
    bool Truncated,
    string? LimitReason
);

/// <summary>
///     The single portable PSC1 scene projector shared by offline replay (<see cref="SpaceReplay" />)
///     and live Revit scene export (<c>Pe.Revit.Space.Scene</c>). Given the same snapshot, decoded chunks,
///     and request, both paths execute this exact projection and emit byte-identical PSC1 streams.
/// </summary>
public static partial class SceneProjector {
    public const string Format = "space-scene-v6";

    public static SceneProjectionResult Project(
        SpaceObservationSnapshot snapshot,
        IReadOnlyDictionary<string, DecodedGeometryChunk> decodedChunks,
        SceneReplayRequest request,
        Stream vertices,
        CancellationToken cancellation = default,
        SceneLiveProjectionContext? live = null
    ) {
        if (request.Validate() is { } validationError)
            throw new ArgumentException(validationError, nameof(request));

        var overview = request.ContextRepresentation == SceneContextRepresentation.Overview;
        var requestedPadding = request.ContextPaddingFt;
        var effectivePadding = overview ? requestedPadding : Math.Max(5.0, requestedPadding);
        var contextMode = request.ContextRepresentation;

        // Build rigid source frames and element lookup maps once.
        var basis = snapshot.Basis;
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

        var requestedIds = new List<long>();
        var focusKeySet = new HashSet<(Placement Placement, string UniqueId)>();
        var drawnFocus = new List<SubjectExclusion>();
        var missingFocus = new List<SubjectExclusion>();
        var unavailable = new List<SceneUnavailableElement>();

        var focusMeshes = new List<(PlacedSourceSnapshot Source, PlacedElementRef Ref, PrimRow Row, Triangle3[] Tris)>();
        var focusRuns = new List<(PlacedSourceSnapshot Source, PlacedElementRef Ref, Aabb Bounds, SceneRun Run)>();
        var focusBoxes = new List<(PlacedSourceSnapshot Source, PlacedElementRef Ref, Aabb Bounds, SceneOrientedBox Box)>();
        var focusReachBoxes = new List<(long Id, Aabb Box, Aabb Reach)>();
        // A focus's context reach is its recorded host box grown by the padding: the same box the capture searched.
        Aabb ReachOf(PlacedElementRef el, Aabb drawn) => (el.HostBox ?? drawn).Expand(effectivePadding);
        var focusBounds = Aabb.Empty;
        var focusTriCount = 0;

        var omissions = new List<CoverageGap>();
        var omissionKeys = new HashSet<(Placement Placement, string? Subject, CoverageReason Reason)>();
        void AddOmission(Placement p, string? subject, CoverageReason reason, int count = 1) {
            if (count >= 1 && omissionKeys.Add((p, subject, reason)))
                omissions.Add(new CoverageGap(p, subject, reason, count));
        }

        foreach (var unread in SourceInventory.UnreadCoverageGaps(basis.Sources))
            AddOmission(unread.Placement, unread.SubjectUniqueId, unread.Reason, unread.Count);
        foreach (var cg in snapshot.Coverage)
            AddOmission(cg.Placement, cg.SubjectUniqueId, cg.Reason, cg.Count);

        // Focus the capture was asked for and could not draw (host document only). Each one this scene names is missing
        // focus, never complete or exact; the capture's own projection names them all, including ids with no UniqueId.
        var hostPlacement = new Placement(basis.HostDocumentKey, null);
        var focus = (request.Focus ?? []).Distinct().ToList();
        var named = new HashSet<string>(focus.Where(f => f.Placement == hostPlacement && f.DocumentKey == basis.HostDocumentKey)
            .Select(f => f.SubjectUniqueId), StringComparer.Ordinal);
        var undrawn = (snapshot.UnavailableFocus ?? []).Where(u => live is not null || u.UniqueId is { } id && named.Contains(id)).ToList();
        var undrawnIds = new HashSet<string>(undrawn.Select(u => u.UniqueId).OfType<string>(), StringComparer.Ordinal);
        foreach (var group in undrawn.GroupBy(u => u.UniqueId)) {
            unavailable.AddRange(group);
            AddOmission(hostPlacement, group.Key, CoverageReason.FailedGeometry, group.Count());
            if (group.Key is { } undrawnId)
                missingFocus.Add(new SubjectExclusion(basis.HostDocumentKey, hostPlacement, undrawnId));
        }

        PlacedGeometry PlaceElement(PlacedSourceSnapshot src, PlacedElementRef el) {
            if (el.ChunkSha256 is not { Length: > 0 } sha
                || !decodedChunks.TryGetValue(sha, out var decoded)
                || !frames.TryGetValue(src.Placement, out var frame))
                return new PlacedGeometry([], []);
            return frame.PlaceRows(decoded.Rows, decoded.Triangles, src.SourceIndex,
                PlacementPrecision.PackedFloat32, includeCurves: false);
        }

        Aabb? TryBoxFromChunk(PlacedSourceSnapshot src, PlacedElementRef el) {
            if (el.Outcome != AcquisitionOutcome.Acquired || el.ChunkSha256 is not { Length: > 0 })
                return null;
            var placed = PlaceElement(src, el);
            if (placed.Rows.Length == 0) return null;
            var b = Aabb.Empty;
            foreach (var row in placed.Rows) b = b.Union(row.Box);
            return b.MinX > b.MaxX ? null : b;
        }

        static Handle HandleFor(PlacedSourceSnapshot src, PrimRow row) =>
            SpatialEvidenceRules.BuildHandle(src.DocumentKey ?? "", src.Placement, src.LinkInstanceId, row);

        // 1. Resolve focus subjects, each placed subject once (naming one twice draws it once).
        foreach (var focusSub in focus) {
            cancellation.ThrowIfCancellationRequested();
            focusKeySet.Add((focusSub.Placement, focusSub.SubjectUniqueId));
            if (focusSub.Placement == hostPlacement && undrawnIds.Contains(focusSub.SubjectUniqueId)) continue;
            if (!elementLookup.TryGetValue((focusSub.Placement, focusSub.SubjectUniqueId), out var entry)
                || (!string.IsNullOrEmpty(entry.Source.DocumentKey) && entry.Source.DocumentKey != focusSub.DocumentKey))
                // The observation never inspected this focus: outside its reach, never a scene drawn around other evidence.
                throw new SceneCoverageException(SpaceReplayGapKind.OutsideReach, RegionGap.OutsideReach,
                    $"Focus subject '{focusSub.SubjectUniqueId}' is absent from this observation.");

            var (src, el) = entry;
            requestedIds.Add(el.ElementId);

            if (el.Run is { } run) {
                var runBounds = run.Bounds();
                focusRuns.Add((src, el, runBounds, run));
                focusBounds = focusBounds.Union(runBounds);
                focusReachBoxes.Add((el.ElementId, runBounds, ReachOf(el, runBounds)));
                drawnFocus.Add(focusSub);
                continue;
            }

            if (contextMode != SceneContextRepresentation.Meshes) {
                if (el.OrientedBox is { } symBox) {
                    var obBounds = symBox.Bounds();
                    focusBoxes.Add((src, el, obBounds, symBox));
                    focusBounds = focusBounds.Union(obBounds);
                    focusReachBoxes.Add((el.ElementId, obBounds, ReachOf(el, obBounds)));
                    if (overview && symBox.Frame == SceneBoxFrame.Bounds)
                        unavailable.Add(new SceneUnavailableElement(el.ElementId, el.SubjectUniqueId, el.Category,
                            "Overview uses bounding box; native family geometry is not acquired."));
                    drawnFocus.Add(focusSub);
                    continue;
                }
                if (overview && (el.HostBox ?? TryBoxFromChunk(src, el)) is { } hb) {
                    var ovBox = OverviewBox(hb);
                    focusBoxes.Add((src, el, hb, ovBox));
                    focusBounds = focusBounds.Union(hb);
                    focusReachBoxes.Add((el.ElementId, hb, ReachOf(el, hb)));
                    unavailable.Add(new SceneUnavailableElement(el.ElementId, el.SubjectUniqueId, el.Category,
                        "Overview uses bounding box; native family geometry is not acquired."));
                    drawnFocus.Add(focusSub);
                    continue;
                }
            }

            if (overview) {
                missingFocus.Add(focusSub);
                unavailable.Add(new SceneUnavailableElement(el.ElementId, el.SubjectUniqueId, el.Category,
                    "Overview: no bounding box available."));
                AddOmission(src.Placement, el.SubjectUniqueId, CoverageReason.FailedGeometry);
                continue;
            }

            if (el.Outcome == AcquisitionOutcome.Acquired && el.ChunkSha256 is not null) {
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
                        focusBounds = focusBounds.Union(row.Box);
                    }
                    focusReachBoxes.Add((el.ElementId, elBox, ReachOf(el, elBox)));
                    drawnFocus.Add(focusSub);
                    continue;
                }
            }

            missingFocus.Add(focusSub);
            unavailable.Add(new SceneUnavailableElement(el.ElementId, el.SubjectUniqueId, el.Category,
                el.Outcome == AcquisitionOutcome.Failed
                    ? "Element geometry acquisition failed."
                    : "No visible mesh was produced at Medium or Fine detail."));
            AddOmission(src.Placement, el.SubjectUniqueId,
                el.Outcome == AcquisitionOutcome.Partial ? CoverageReason.PartialGeometry : CoverageReason.FailedGeometry);
        }

        // 2. Coverage: the context this scene draws is each reach it names (its bounds, or each focus reach), and every
        //    one must lie inside what the observation searched in this representation (SearchedRegionExtensions.CoverageGap).
        //    Proven regions, their omissions and completeness come only from that one check.
        IReadOnlyList<Aabb> required = contextMode == SceneContextRepresentation.None ? []
            : request.Bounds is { } explicitBounds ? [explicitBounds] : focusReachBoxes.Select(m => m.Reach).ToArray();
        var proven = Cover(snapshot, required, SpaceRepresentations.For(contextMode), request.Bounds, strict: live is null);
        foreach (var o in proven.SelectMany(r => r.Omissions).Where(o => o.Box is not { } at || required.Any(at.Overlaps)))
            AddOmission(o.Placement, o.SubjectUniqueId, o.Reason);

        // 3. Compute crop, detached focus members, focus bounds index, and exact proximity BVH.
        Aabb? crop = request.Bounds;
        if (crop is null && required.Count > 0) {
            var c = Aabb.Empty;
            foreach (var box in required)
                foreach (var p in box.Corners())
                    c = c.Include(Triangle3.Pack(p));
            crop = c;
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

        // 4. Emit elements + packed float32 vertices.
        var elements = new List<SceneElement>();
        var triangles = 0;
        var writtenBounds = Aabb.Empty;
        var omitted = 0;
        var deferred = live?.DeferredCandidates ?? 0;
        var limited = live?.AcquisitionLimitedElements ?? 0;
        string? limit = live?.AcquisitionLimitReason;
        var extractedElements = 0;
        var extractedTriangles = 0;
        var acquisitions = new List<Acquisition>();

        using var writer = new BinaryWriter(vertices, Encoding.UTF8, leaveOpen: true);

        void EmitMesh(PlacedSourceSnapshot src, PlacedElementRef el, PrimRow row, Triangle3[] source, bool isFocus) {
            if (crop is { } region && !row.Box.Overlaps(region)) return;
            var contains = row.Kind == PrimKind.Solid && focusIndex.ContainedBy(row.Box);
            var kept = new List<Triangle3>(source.Length);
            var bounds = Aabb.Empty;
            var stopped = false;

            for (var i = 0; i < source.Length; i++) {
                if ((i & 255) == 0) cancellation.ThrowIfCancellationRequested();
                var t = source[i];
                var pa = Triangle3.Pack(t.A);
                var pb = Triangle3.Pack(t.B);
                var pc = Triangle3.Pack(t.C);
                if (!isFocus && !PassesContextProximity(pa, pb, pc, contains, proximity, runIndex, focusRuns.Count > 0, effectivePadding))
                    continue;

                if (proximity is null && crop is { } box) {
                    foreach (var clipped in ClipTriangle(pa, pb, pc, box)) {
                        if (!Take(clipped.A, clipped.B, clipped.C)) break;
                    }
                } else if (!Take(pa, pb, pc)) {
                    break;
                }
                if (stopped) break;
            }

            if (kept.Count == 0) return;
            elements.Add(new SceneElement(HandleFor(src, row), triangles * 3, kept.Count * 3, bounds, isFocus,
                el.CategoryId, SceneRepresentation.Mesh, null));
            foreach (var t in kept) {
                writer.Write((float)t.A.X); writer.Write((float)t.A.Y); writer.Write((float)t.A.Z);
                writer.Write((float)t.B.X); writer.Write((float)t.B.Y); writer.Write((float)t.B.Z);
                writer.Write((float)t.C.X); writer.Write((float)t.C.Y); writer.Write((float)t.C.Z);
            }
            writtenBounds = writtenBounds.Union(bounds);
            triangles += kept.Count;
            extractedElements++;
            extractedTriangles += kept.Count;
            acquisitions.Add(new Acquisition(src.Placement, el.SubjectUniqueId, AcquisitionOutcome.Acquired, AcquisitionReason.None));

            bool Take(Vector3 a, Vector3 b, Vector3 c) {
                if (triangles + kept.Count >= request.MaxTriangles) {
                    if (isFocus) throw new ArgumentException("Selected mesh exceeds maxTriangles; narrow focus or raise the budget.");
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
            if (crop is { } region && !bounds.Overlaps(region)) return;
            if (run is null && box is null) {
                box = OverviewBox(bounds);
                unavailable.Add(new SceneUnavailableElement(el.ElementId, el.SubjectUniqueId, el.Category,
                    "Overview uses bounding box; native geometry is not acquired."));
            }
            bounds = run is not null ? run.Bounds() : box!.Bounds();
            var row = new PrimRow(src.SourceIndex, el.ElementId, el.SubjectUniqueId, el.Category ?? "<none>",
                PrimKind.Element, bounds, 0, HeightRole: el.HeightRole ?? HeightRole.None);
            elements.Add(new SceneElement(HandleFor(src, row), triangles * 3, 0, bounds, isFocus,
                el.CategoryId, run is null ? SceneRepresentation.OrientedBox : SceneRepresentation.Run, run, box));
            acquisitions.Add(new Acquisition(src.Placement, el.SubjectUniqueId, AcquisitionOutcome.Approximate, AcquisitionReason.Unsupported));
            AddOmission(src.Placement, el.SubjectUniqueId, CoverageReason.Approximate);
            writtenBounds = writtenBounds.Union(bounds);
        }

        // Focus first: meshes, oriented boxes, then runs (same deterministic order as Scene.cs).
        foreach (var m in focusMeshes) EmitMesh(m.Source, m.Ref, m.Row, m.Tris, isFocus: true);
        foreach (var b in focusBoxes) EmitPrimitive(b.Source, b.Ref, b.Bounds, null, b.Box, isFocus: true);
        foreach (var r in focusRuns) EmitPrimitive(r.Source, r.Ref, r.Bounds, r.Run, null, isFocus: true);

        // 5. Context elements.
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
                    if (!overview && el.Outcome == AcquisitionOutcome.Acquired && el.ChunkSha256 is not null) {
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
                                if (live?.DeferredCandidates is null) deferred++;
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

            for (var i = 0; i < candidates.Count; i++) {
                cancellation.ThrowIfCancellationRequested();
                var c = candidates[i];
                if (overview) {
                    EmitPrimitive(c.Source, c.Ref, c.Bounds, c.Ref.Run, c.Ref.OrientedBox, isFocus: false);
                    continue;
                }
                if (triangles >= request.MaxTriangles) {
                    limit ??= "output-budget";
                    for (var j = i; j < candidates.Count; j++) {
                        var rest = candidates[j];
                        if (rest.Ref.Outcome != AcquisitionOutcome.Deferred || live?.DeferredCandidates is null)
                            deferred++;
                        AddOmission(rest.Source.Placement, rest.Ref.SubjectUniqueId, CoverageReason.Deferred);
                        acquisitions.Add(new Acquisition(rest.Source.Placement, rest.Ref.SubjectUniqueId,
                            AcquisitionOutcome.Deferred, AcquisitionReason.Budget));
                    }
                    break;
                }
                if (c.Ref.Outcome == AcquisitionOutcome.Acquired && c.Placed is { } placed) {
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
                    if (live?.DeferredCandidates is null) deferred++;
                    limit ??= "acquisition-budget";
                    AddOmission(c.Source.Placement, c.Ref.SubjectUniqueId, CoverageReason.Deferred);
                    acquisitions.Add(new Acquisition(c.Source.Placement, c.Ref.SubjectUniqueId, c.Ref.Outcome, c.Ref.Reason));
                } else if (c.Ref.Outcome == AcquisitionOutcome.Approximate) {
                    EmitPrimitive(c.Source, c.Ref, c.Bounds, c.Ref.Run, c.Ref.OrientedBox, isFocus: false);
                }
            }
        }

        if (elements.Count == 0) {
            if (limit is not null)
                throw new InvalidOperationException($"Scene acquisition stopped ({limit}) before a representation could be published.");
            throw new ArgumentException("No representation fits this scope and triangle budget.");
        }

        // 6. Assemble canonical SpatialEvidence + SceneMetadata.
        var finalRequestedIds = live?.RequestedElementIds ?? requestedIds;
        IReadOnlyList<IReadOnlyList<double>> resolvedReach = required.Select(box => (IReadOnlyList<double>)BoxCoverage.BoxCorners(box)).ToArray();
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
            SpaceRepresentations.For(contextMode),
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
            GeometryCost = live?.GeometryCost,
            // One proven native search only: several are never summarized as one region (no hull).
            SearchedRegion = contextMode == SceneContextRepresentation.Meshes && proven.Count == 1 ? proven[0] : null,
            Reused = live?.Reused ?? false,
            ObservationId = string.IsNullOrWhiteSpace(snapshot.ObservationId) ? null : snapshot.ObservationId
        };

        var sceneSources = basis.Sources.Select(srcObs => {
            sourceByPlacement.TryGetValue(srcObs.Placement, out var placedSrc);
            SceneSourceRead? read = null;
            live?.SourceReads?.TryGetValue(srcObs.Placement, out read);
            return new SceneSource(
                srcObs.Placement, srcObs.DocumentKey ?? "", placedSrc?.LinkInstanceId,
                srcObs.ToHost, srcObs.Availability, placedSrc?.Name ?? "", read, placedSrc?.SdkSource);
        }).ToList();

        var work = live?.Work ?? new SceneWork(broadCandidates, extractedElements, extractedTriangles, 0);
        var completeness = SceneCompleteness.From(evidence, deferred, limited, limit);
        var levels = snapshot.Levels ?? new SceneLevels([], [], new SceneLevelWork(0, 0, 0));

        var metadata = new SceneMetadata(
            Format, evidence, crop ?? writtenBounds, triangles, elements, finalRequestedIds, omitted,
            sceneSources, contextMode == SceneContextRepresentation.None ? "focus" : "context",
            unavailable, work, completeness, detached, levels) {
            RequestedContextPaddingFt = requestedPadding,
            EffectiveContextPaddingFt = effectivePadding
        };

        var focusCountRequested = focus.Count;
        var allFocusDrawn = missingFocus.Count == 0 && undrawn.Count == 0
            && (focusCountRequested == 0 || drawnFocus.Count == focusCountRequested);
        var truncated = omitted > 0 || deferred > 0
            || limit is "output-budget" or "acquisition-budget" or SceneSlicePolicy.ResumableLimitReason or SceneSlicePolicy.TerminalExhaustedReason;

        return new SceneProjectionResult(
            metadata, omissions, drawnFocus, missingFocus, allFocusDrawn, truncated, completeness.LimitReason);
    }

    /// <summary>The searched regions that prove each required box in this representation, or the gap that says why not.</summary>
    /// <param name="bounds">An explicit scene box: the reach a live capture should search when this one lies outside.</param>
    /// <param name="strict">False only for a live capture projecting its own snapshot: its picture is what it just read,
    ///     and only a proven region is ever claimed as searched; replay of that capture still meets every gap.</param>
    private static IReadOnlyList<SearchedRegion> Cover(SpaceObservationSnapshot snapshot, IReadOnlyList<Aabb> required,
        string representation, Aabb? bounds, bool strict) {
        var basis = snapshot.Basis;
        SearchedRegion Asked(Aabb box) {
            // A box that is the searched one recomputed (centre and half-size round trips) may differ in its last bit.
            var reach = box.Expand(-1e-6);
            return new SearchedRegion(basis.HostDocumentKey, basis.Fence, basis.Revision, reach,
                new Resolved([], [], [], [], [], reach, [BoxCoverage.BoxCorners(reach)], representation), [], basis.Sources);
        }
        foreach (var box in required) {
            if (snapshot.SearchedRegions.CoverageGap(Asked(box), picture: true) is not { } gap || !strict) continue;
            var (kind, reason) = gap switch {
                RegionGap.BroaderRules => (SpaceReplayGapKind.BroaderRules, $"The observation never read {representation} context here."),
                RegionGap.OtherOpening => (SpaceReplayGapKind.OtherOpening, "The observation's searched regions belong to another opening."),
                RegionGap.OtherDocument => (SpaceReplayGapKind.OtherDocument, "The observation's searched regions belong to another document."),
                RegionGap.IncompleteInterval => (SpaceReplayGapKind.IncompatibleRevision, "The observation's searched regions lack its own basis."),
                _ => (SpaceReplayGapKind.OutsideReach, "The scene's context reach crosses outside what the observation searched.")
            };
            throw new SceneCoverageException(kind, gap, reason, gap == RegionGap.OutsideReach ? bounds : null);
        }
        return snapshot.SearchedRegions
            .Where(r => r.Rules.Representation == representation && required.Any(box => box.Overlaps(r.Reach)))
            .ToArray();
    }
}
