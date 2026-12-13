using Pe.Shared.RevitData;
using Pe.Revit.Loader.Documents;
using System.Buffers;
using System.IO;
using System.Runtime.InteropServices;
using System.Numerics;

namespace Pe.Revit.Space;

/// <summary>Bounded native meshes and explicit scene primitives in host internal feet.</summary>
public static class Scene {
    public static SceneMetadata Write(Document document, SceneRequest request, Stream vertices, System.Threading.CancellationToken cancellationToken = default) {
        var clock = System.Diagnostics.Stopwatch.StartNew();
        if (request.MaxTriangles is < 1 or > 3000000)
            throw new ArgumentException("maxTriangles must be between 1 and 3000000.");
        if (!Enum.IsDefined(typeof(SceneContextRepresentation), request.ContextRepresentation))
            throw new ArgumentException("contextRepresentation must be none, oriented, triangle-boxes, link-boxes or meshes.");
        if (!Finite(request.ContextPaddingFt) || request.ContextPaddingFt is < 0 or > 1000)
            throw new ArgumentException("contextPaddingFt must be between 0 and 1000.");
        // A region is admission, not capture bounds (spatial ledger, 2026-11-02): focus elements keep their own context reach
        // and FocusOnly follows the caller. With no focus the region is the question, so its box is the bounds and the
        // geometry cost is reported like any other read.
        var declared = request.Region?.Resolve(document);
        if (declared is { } admitted) {
            if (request.Bounds is { } given && !admitted.Contains(given))
                throw new ArgumentException("bounds must lie inside the region.");
            if (request.ElementIds is not { Count: > 0 }) request = request with { Bounds = request.Bounds ?? admitted };
        }
        if (request.Bounds is { } b && (!Finite(b.MinX, b.MinY, b.MinZ, b.MaxX, b.MaxY, b.MaxZ)
            || b.MinX >= b.MaxX || b.MinY >= b.MaxY || b.MinZ >= b.MaxZ))
            throw new ArgumentException("bounds must be finite ordered host-internal-ft bounds.");
        var ids = new HashSet<long>(request.ElementIds ?? []);
        if (request.FocusOnly && (ids.Count == 0 || request.Bounds is not null))
            throw new ArgumentException("focusOnly requires elementIds and cannot specify bounds.");
        var overview = request.ContextRepresentation == SceneContextRepresentation.Overview;
        var requestedPadding = request.ContextPaddingFt;
        if (!overview) request = request with { ContextPaddingFt = Math.Max(5, request.ContextPaddingFt) };
        var context = request.FocusOnly ? SceneContextRepresentation.None : request.ContextRepresentation;
        if (context == SceneContextRepresentation.Meshes && ids.Count == 0 && request.Bounds is null)
            throw new ArgumentException("meshes context requires elementIds or explicit bounds.");
        var budget = new SceneBudget(request.MaxTriangles, cancellationToken);
        // Where native time goes, per phase (MAP step 3 cost split): levels, focus, reach, bounds, runs, family-frames,
        // link-boxes, meshes. Stopwatch reads only; no behaviour depends on them.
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
        var planned = new List<(long Id, Element? Element, Aabb? Bounds, SceneRun? Run, long? CategoryId)>(ids.Count);
        var plannedMembers = new List<(long Id, Aabb Expanded)>(ids.Count);
        var reach = new List<XYZ[]>();
        var hostIds = new HashSet<ElementId>();
        var plannedBound = Aabb.Empty;
        foreach (var id in ids) {
            budget.Check();
            var element = document.GetElement(id.ToElementId());
            var bounds = element is null ? null : host.SceneBounds(element)?.Host;
            if (declared is { } inside && bounds is { } native && !inside.Contains(native))
                throw new ArgumentException($"Element {id} lies outside the region; a scene's focus elements must lie inside it.");
            var run = element is not null && bounds is not null ? ReadRun(element, host.Transform) : null;
            if (run is not null) bounds = Oriented.Bounds(run);
            planned.Add((id, element, bounds, run, element?.Category?.Id.Value()));
            if (element is not null) hostIds.Add(element.Id);
            if (bounds is not { } box || request.Bounds is not null) continue;
            var expanded = box.Expand(request.ContextPaddingFt);
            plannedMembers.Add((id, expanded));
            if (context == SceneContextRepresentation.None) continue;
            plannedBound = plannedBound.Union(expanded);
            reach.Add(run is null ? Corners(expanded) : Corners(run, request.ContextPaddingFt));
        }
        var detached = Reach(plannedMembers);
        if (context != SceneContextRepresentation.None && request.Bounds is { } explicitPlan) {
            plannedBound = explicitPlan;
            reach.Add(Corners(explicitPlan));
        }
        var limitCorners = reach.Count == 0 ? [] : request.Bounds is not null ? reach[0] : Corners(plannedBound);
        var plans = world.Partitions.Select(p => reach.Count == 0 ? ReachPlan.Empty(p) : p.Plan(reach, limitCorners)).ToList();
        var hostPlan = plans[0];
        hostIds.UnionWith(hostPlan.Keep);
        plans[0] = hostPlan with { Keep = hostIds, Counted = hostPlan.Counted + hostIds.Count - hostPlan.Keep.Count };
        world.Acquisition = new GeometryLedger.Read(plans, overview);
        static SceneOrientedBox OverviewBox(Aabb b) => new(
            [(b.MinX + b.MaxX) / 2, (b.MinY + b.MaxY) / 2, (b.MinZ + b.MaxZ) / 2],
            [1, 0, 0], [0, 1, 0], [0, 0, 1],
            [(b.MaxX - b.MinX) / 2, (b.MaxY - b.MinY) / 2, (b.MaxZ - b.MinZ) / 2], SceneBoxFrame.Bounds);
        var frames = new List<(Element Element, Aabb Bounds, SceneOrientedBox Box, long? CategoryId)>();
        var oriented = new Oriented(budget);
        var symbols = new Ingest.SymbolMeshes();
        var focus = new List<(PrimRow Row, Tri[] Triangles, long? CategoryId)>();
        var runs = new List<(Element Element, Aabb Bounds, SceneRun Run, long? CategoryId)>();
        var focusCount = 0;
        var unavailable = new List<SceneUnavailableElement>();
        var extracted = 0;
        var extractedTriangles = 0;
        var broad = 0;
        var deferred = 0;
        var limited = 0;
        var omitted = 0;
        string? limit = null;
        var reads = new Dictionary<Partition, (SceneReach Reach, int Kept, int Cut)>();
        void Cut(Partition partition) { if (reads.TryGetValue(partition, out var r)) reads[partition] = r with { Cut = r.Cut + 1 }; }
        // Post-read classes: elements read whole that are honestly absent from the picture, never a completeness failure.
        var classified = new Dictionary<Partition, Dictionary<string, int>>();
        void Classify(Partition partition, string kind) {
            if (!classified.TryGetValue(partition, out var classes)) classified[partition] = classes = new Dictionary<string, int>();
            classes[kind] = classes.TryGetValue(kind, out var n) ? n + 1 : 1;
        }
        var elements = new List<SceneElement>();
        var triangles = 0;
        var writtenBounds = Aabb.Empty;
        var crop = request.Bounds;
        using var writer = new SceneVertexWriter(vertices);
        LinkedGeometryStore.Geometry Capture(Partition partition, Element element, Aabb? region, Aabb? bounds, Aabb? sourceBounds = null) =>
            Retain(partition, partition.Acquire(element, false, region, bounds, budget, symbols, sourceBounds));
        LinkedGeometryStore.Geometry Retain(Partition partition, LinkedGeometryStore.Geometry captured) {
            extracted++;
            extractedTriangles += captured.Triangles.Length;
            partition.RecordScene(captured);
            budget.Retained(focusCount + captured.Triangles.Length + symbols.TriangleCount);
            return captured;
        }
        try {
            foreach (var (id, element, bounds, run, categoryId) in planned) {
                budget.Check();
                if (element is null || !Ingest.Allowed(element)) {
                    unavailable.Add(new SceneUnavailableElement(id, element?.UniqueId, element?.Category?.Name,
                        element is null ? "Element is absent from this document." : "Element has no supported visible scene representation."));
                    continue;
                }
                if (run is not null && bounds is { } runBounds) {
                    runs.Add((element, runBounds, run, categoryId));
                    continue;
                }
                if (bounds is { } frameBounds && (overview || request.ContextRepresentation != SceneContextRepresentation.Meshes)) {
                    var frame = overview ? OverviewBox(frameBounds) : oriented.Family(element, host.Transform);
                    if (frame is not null) {
                        frames.Add((element, frameBounds, frame, categoryId));
                        if (overview) unavailable.Add(new SceneUnavailableElement(id, element.UniqueId, element.Category?.Name,
                            "Overview uses bounding box; native family geometry is not acquired."));
                        continue;
                    }
                }
                if (overview) {
                    unavailable.Add(new SceneUnavailableElement(id, element.UniqueId, element.Category?.Name, "Overview: no bounding box available."));
                    continue;
                }
                LinkedGeometryStore.Geometry captured;
                try { captured = Capture(host, element, null, bounds); }
                catch (SceneLimitException ex) {
                    throw new InvalidOperationException($"Exact focus acquisition stopped ({ex.Reason}); no partial focus artifact was published. Narrow the selected scope.", ex);
                }
                if (captured.Rows.Length == 0) {
                    unavailable.Add(new SceneUnavailableElement(id, element.UniqueId, element.Category?.Name, "No visible mesh was produced at Medium or Fine detail."));
                    continue;
                }
                if (focusCount + captured.Triangles.Length > request.MaxTriangles)
                    throw new ArgumentException("Selected mesh exceeds maxTriangles; narrow elementIds or raise the budget.");
                focusCount += captured.Triangles.Length;
                foreach (var row in captured.Rows) focus.Add((row, captured.Triangles, categoryId));
            }
            if (ids.Count > 0 && focus.Count + runs.Count + frames.Count == 0 && crop is null)
                throw new ArgumentException("None of the requested elementIds produced a visible host representation.");
            // A diagonal run can reach beyond its expanded host box. Crop to the full reach.
            if (crop is null && reach.Count > 0) crop = reach.SelectMany(corners => corners)
                .Aggregate(Aabb.Empty, (box, p) => box.Include(new Vector3((float)p.X, (float)p.Y, (float)p.Z)));
            phases["focus"] = clock.Elapsed.TotalMilliseconds - phases.GetValueOrDefault("levels");
            var focusGeometryCalls = budget.GeometryCalls;
            var index = new SceneFocusIndex(focus.Select(row => row.Row.Box).Concat(runs.Select(row => row.Bounds)).Concat(frames.Select(row => row.Bounds)).ToArray());
            var runIndex = new SceneFocusIndex(runs.Select(row => row.Bounds).ToArray());
            var proximity = context == SceneContextRepresentation.Meshes && focus.Count > 0
                ? Bvh.Build(focus.SelectMany(row => row.Triangles).ToArray()) : null;
            bool Write(Partition partition, PrimRow row, Tri[] source, bool isFocus, long? category) {
                if (crop is { } region && !row.Box.Overlaps(region)) return false;
                var contains = row.Kind == PrimKind.Solid && index.ContainedBy(row.Box);
                var kept = 0;
                Span<Vector3> polygon = stackalloc Vector3[16];
                var bounds = Aabb.Empty;
                var visited = 0;
                var stopped = false;
                foreach (var t in source) {
                    if ((visited++ & 255) == 0) budget.Check();
                    // Run bounds conservatively retain context around focus that owns no triangles.
                    if (!isFocus && !contains && proximity is not null && !proximity.Within(t, request.ContextPaddingFt)
                        && !(runs.Count > 0 && runIndex.Overlaps(Box(t), request.ContextPaddingFt))) continue;
                    if (proximity is null && crop is { } box) {
                        var count = Clip(t, box, polygon);
                        for (var i = 1; i + 1 < count; i++) {
                            var clipped = new Tri { A = polygon[0], B = polygon[i], C = polygon[i + 1], Prim = t.Prim };
                            if (!clipped.IsDegenerate && !Take(clipped)) break;
                        }
                    } else if (!Take(t)) break;
                    if (stopped) break;
                }
                if (kept == 0) return false;
                elements.Add(new SceneElement(partition.HandleFor(row), triangles * 3, kept * 3, bounds, isFocus, category,
                    SceneRepresentation.Mesh, null));
                writtenBounds = writtenBounds.Union(bounds);
                triangles += kept;
                return true;
                bool Take(Tri triangle) {
                    if (triangles + kept >= request.MaxTriangles) {
                        if (isFocus) throw new ArgumentException("Selected mesh exceeds maxTriangles; narrow elementIds or raise the budget.");
                        omitted++; limit ??= "output-budget"; Cut(partition);
                        partition.Outcomes.Add(new Acquisition(partition.Placement, row.UniqueId, AcquisitionOutcome.Deferred, AcquisitionReason.Budget));
                        stopped = true;
                        return false;
                    }
                    writer.Write(triangle);
                    kept++;
                    bounds = bounds.Union(Box(triangle));
                    return true;
                }
            }
            void Primitive(Partition partition, Element element, Aabb bounds, SceneRun? run, bool isFocus,
                long? categoryId, SceneOrientedBox? knownBox = null, Aabb? sourceBounds = null) {
                if (crop is { } region && !bounds.Overlaps(region)) return;
                if (!isFocus && limit == "acquisition-budget") {
                    deferred++; Cut(partition);
                    partition.Outcomes.Add(new Acquisition(partition.Placement, element.UniqueId, AcquisitionOutcome.Deferred, AcquisitionReason.Budget));
                    return;
                }
                try {
                    var box = knownBox ?? (run is null ? overview ? OverviewBox(bounds) : Timed("family-frames", () => oriented.Family(element, partition.Transform)) : null);
                    if (overview && run is null && knownBox is null) unavailable.Add(new SceneUnavailableElement(element.Id.Value(), element.UniqueId, element.Category?.Name, "Overview uses bounding box; native geometry is not acquired."));
                    if (run is null && box is null) {
                        if (!isFocus && triangles >= request.MaxTriangles) {
                            deferred++; limit ??= "output-budget"; Cut(partition);
                            partition.Outcomes.Add(new Acquisition(partition.Placement, element.UniqueId, AcquisitionOutcome.Deferred, AcquisitionReason.Budget)); return;
                        }
                        var envelope = !isFocus && context == SceneContextRepresentation.TriangleBoxes && element is DirectShape;
                        // An element's envelope needs its whole geometry, before the scene crop clips any triangles.
                        var captured = Timed("meshes", () => Capture(partition, element, envelope ? null : crop, bounds, sourceBounds));
                        box = envelope ? Timed("meshes", () => TriangleBox.Fit(captured.Triangles, budget.Check)) : null;
                        if (box is null) {
                            var wrote = Timed("meshes", () => {
                                var any = false;
                                foreach (var meshRow in captured.Rows) any |= Write(partition, meshRow, captured.Triangles, isFocus, categoryId);
                                return any;
                            });
                            // Only a native read that threw is missing geometry. Nothing to draw, or nothing inside the
                            // crop, is disclosed per source and leaves the picture complete (Cleremont 204, MAP step 3).
                            if (captured.Acquisition.Outcome is AcquisitionOutcome.Failed or AcquisitionOutcome.Partial) {
                                omitted++; limit ??= "missing-geometry"; Cut(partition);
                            } else if (!wrote && !isFocus) Classify(partition, captured.Acquisition.Outcome == AcquisitionOutcome.Empty ? "no-geometry" : "outside-crop");
                            return;
                        }
                    }
                    if (run is null) bounds = Oriented.Bounds(box!);
                    else if (!isFocus) bounds = Oriented.Bounds(run);
                    var row = new PrimRow(partition.Source, element.Id.Value(), element.UniqueId, element.Category?.Name ?? "<none>",
                        PrimKind.Element, bounds, 0, HeightRole: HeightRoles.Of(categoryId, element is ImportInstance));
                    elements.Add(new SceneElement(partition.HandleFor(row), triangles * 3, 0, bounds, isFocus,
                        categoryId, run is null ? SceneRepresentation.OrientedBox : SceneRepresentation.Run, run, box));
                    var approximation = new Acquisition(partition.Placement, element.UniqueId, AcquisitionOutcome.Approximate, AcquisitionReason.Unsupported);
                    partition.Outcomes.Add(approximation);
                    partition.RecordScene(new LinkedGeometryStore.Geometry([row], [], approximation));
                    writtenBounds = writtenBounds.Union(bounds);
                } catch (SceneLimitException ex) {
                    if (isFocus) throw;
                    limited++; omitted++; limit = ex.Reason; Cut(partition);
                }
            }
            foreach (var row in focus) Write(host, row.Row, row.Triangles, true, row.CategoryId);
            foreach (var row in frames) Primitive(host, row.Element, row.Bounds, null, true, row.CategoryId, row.Box);
            foreach (var row in runs) Primitive(host, row.Element, row.Bounds, row.Run, true, row.CategoryId);
            if (context != SceneContextRepresentation.None) {
                var candidates = new List<(Partition Source, Partition.Candidate Item, double Distance, int Order)>();
                foreach (var plan in plans) {
                    var partition = plan.Source;
                    budget.Check();
                    var read = Timed("reach", () => context == SceneContextRepresentation.Meshes
                        ? partition.ResolveWarm(plan, false, crop, budget)
                        : partition.Load(plan, absorbRunInsulation: context is SceneContextRepresentation.Oriented
                            or SceneContextRepresentation.TriangleBoxes or SceneContextRepresentation.LinkBoxes, excludeDemolished: true));
                    reads[partition] = (read, 0, 0);
                    broad += read.Counted;
                    foreach (var item in read.Kept) {
                        budget.Check();
                        if (partition.Kind == SourceKind.Host && ids.Contains(item.Id)) continue;
                        var element = item.Live;
                        var linkBox = context == SceneContextRepresentation.LinkBoxes && partition.Kind != SourceKind.Host && element is DirectShape;
                        if ((item.Bounds ?? Timed(linkBox ? "link-boxes" : "bounds", () => partition.SceneBounds(element!, linkBox))) is not { } box) {
                            omitted++; limit ??= "missing-bounds"; Cut(partition);
                            partition.Outcomes.Add(new Acquisition(partition.Placement, item.UniqueId, AcquisitionOutcome.Failed, AcquisitionReason.Unsupported));
                            continue;
                        }
                        reads[partition] = reads[partition] with { Kept = reads[partition].Kept + 1 };
                        // ETW showed Revit retains native tessellation allocations; bound what we ask it to tessellate.
                        // Runs and proven family frames avoid tessellation. Unknown frames retain native meshes.
                        if (overview || context is SceneContextRepresentation.Oriented or SceneContextRepresentation.TriangleBoxes or SceneContextRepresentation.LinkBoxes) {
                            Primitive(partition, element!, box.Host, Timed("runs", () => ReadRun(element!, partition.Transform)), false,
                                item.CategoryId, box.Link, box.Source);
                            continue;
                        }
                        candidates.Add((partition, item.Bounds is null ? item with { Bounds = box } : item, index.DistanceSquared(box.Host), candidates.Count));
                    }
                }
                // Preserve collector order for equal distances without copying every candidate into a second list.
                candidates.Sort(static (a, b) => {
                    var distance = a.Distance.CompareTo(b.Distance);
                    return distance != 0 ? distance : a.Order.CompareTo(b.Order);
                });
                void DeferRemaining(int start) {
                    deferred += candidates.Count - start;
                    for (var j = start; j < candidates.Count; j++) {
                        var rest = candidates[j];
                        Cut(rest.Source);
                        rest.Source.Outcomes.Add(new Acquisition(rest.Source.Placement, rest.Item.UniqueId, AcquisitionOutcome.Deferred, AcquisitionReason.Budget));
                    }
                }
                for (var i = 0; i < candidates.Count; i++) {
                    if (triangles >= request.MaxTriangles) {
                        limit ??= "output-budget";
                        DeferRemaining(i);
                        break;
                    }
                    var candidate = candidates[i];
                    try {
                        budget.Check();
                        var captured = Retain(candidate.Source, candidate.Source.Acquire(candidate.Item, false, crop, budget, symbols));
                        var categoryId = candidate.Item.CategoryId;
                        foreach (var row in captured.Rows) Write(candidate.Source, row, captured.Triangles, false, categoryId);
                        if (captured.Acquisition.Outcome is AcquisitionOutcome.Partial or AcquisitionOutcome.Failed) {
                            omitted++; limit ??= "missing-geometry"; Cut(candidate.Source);
                        }
                    } catch (SceneLimitException ex) {
                        limited++; limit = ex.Reason; Cut(candidate.Source);
                        if (ex.Reason != "element-acquisition-limit") {
                            DeferRemaining(i + 1);
                            break;
                        }
                    }
                }
            }
            if (elements.Count == 0) {
                if (limit is not null) throw new InvalidOperationException($"Scene acquisition stopped ({limit}) before a representation could be published.");
                throw new ArgumentException("No representation fits this scope and triangle budget.");
            }
            writer.Flush();
            world.QuestionScope = crop;
            world.Reach = reach.Select(box => (IReadOnlyList<double>)box.SelectMany(p => new[] { p.X, p.Y, p.Z }).ToArray()).ToArray();
            world.Representation = context.ToString();
            world.AcquisitionRequested = !overview;
            var evidence = world.EvidenceFor(world.Partitions, Filter.Default);
            return new SceneMetadata("space-scene-v6", evidence, crop ?? writtenBounds,
                triangles, elements, ids.OrderBy(id => id).ToList(), omitted, evidence.Sources.Select(source => {
                    var p = world.Partitions.SingleOrDefault(p => p.Placement == source.Placement);
                    var unread = world.Unread.FirstOrDefault(u => u.UniqueId == source.Placement.LinkUniqueId);
                    return new SceneSource(source.Placement, source.DocumentKey ?? "", p is not null ? p.LinkInstanceId : unread.LinkInstanceId,
                        source.ToHost, source.Availability, p?.Doc.Title ?? unread.Name,
                        p is not null && reads.TryGetValue(p, out var r)
                            ? new SceneSourceRead(r.Reach.Counted, r.Kept, Merge(r.Reach.Excluded, classified.GetValueOrDefault(p)),
                                r.Reach.RejectedAfterLoad, r.Cut, r.Reach.Milliseconds, r.Reach.QueryMilliseconds,
                                r.Reach.ExcludeMilliseconds, r.Reach.IterateMilliseconds) : null,
                        p is null ? null : PeDocumentIdentity.SourceOf(p.Doc).Value);
                }).ToList(), context == SceneContextRepresentation.None ? "focus" : "context", unavailable,
                new SceneWork(broad, extracted, extractedTriangles, clock.Elapsed.TotalMilliseconds,
                    budget.PeakRetainedTriangles, budget.NativeCalls, budget.Diagnostics(), budget.NativeTriangles,
                    budget.GeometryCalls - focusGeometryCalls, phases),
                new SceneCompleteness(limit is null && !evidence.Coverage.Any(g => g.Reason != CoverageReason.Approximate), deferred, limited, limit), detached, levels) { RequestedContextPaddingFt = requestedPadding, EffectiveContextPaddingFt = request.ContextPaddingFt };
        } finally {
            foreach (var partition in world.Partitions) partition.CloseScene();
        }
    }

    private static IReadOnlyDictionary<string, int> Merge(IReadOnlyDictionary<string, int> excluded, Dictionary<string, int>? classified) {
        if (classified is null) return excluded;
        var merged = excluded.ToDictionary(pair => pair.Key, pair => pair.Value);
        foreach (var (kind, count) in classified) merged[kind] = merged.TryGetValue(kind, out var n) ? n + count : count;
        return merged;
    }

    /// <summary>
    ///     Return the focus members detached from the largest group, even for a focus-only scene.
    ///     Their padded boxes are computed once during planning. All members are still read.
    /// </summary>
    private static IReadOnlyList<long> Reach(List<(long Id, Aabb Expanded)> members) {
        if (members.Count < 2) return [];
        // ponytail: O(n²) single linkage over the grown host boxes. n is one system's members (501 on Chadds SA 7);
        // sort-and-sweep when a request names thousands.
        var root = Enumerable.Range(0, members.Count).ToArray();
        int Find(int i) => root[i] == i ? i : root[i] = Find(root[i]);
        for (var i = 0; i < members.Count; i++)
        for (var j = i + 1; j < members.Count; j++)
            if (members[i].Expanded.Overlaps(members[j].Expanded)) root[Find(i)] = Find(j);
        var main = Enumerable.Range(0, members.Count).GroupBy(Find).OrderByDescending(g => g.Count()).FirstOrDefault()?.Key;
        return Enumerable.Range(0, members.Count).Where(i => Find(i) != main).Select(i => members[i].Id).ToList();
    }

    private static XYZ[] Corners(Aabb box) => [
        new(box.MinX, box.MinY, box.MinZ), new(box.MaxX, box.MinY, box.MinZ), new(box.MinX, box.MaxY, box.MinZ), new(box.MaxX, box.MaxY, box.MinZ),
        new(box.MinX, box.MinY, box.MaxZ), new(box.MaxX, box.MinY, box.MaxZ), new(box.MinX, box.MaxY, box.MaxZ), new(box.MaxX, box.MaxY, box.MaxZ)
    ];

    // A run's reach follows its location line: on a diagonal duct the host-axis box is up to twice the volume.
    private static XYZ[] Corners(SceneRun run, double reachFt) {
        var start = new XYZ(run.Start[0], run.Start[1], run.Start[2]);
        var end = new XYZ(run.End[0], run.End[1], run.End[2]);
        var along = (end - start).Normalize();
        var x = new XYZ(run.CrossSectionXAxis[0], run.CrossSectionXAxis[1], run.CrossSectionXAxis[2]);
        var y = along.CrossProduct(x);
        var halfX = (run.DiameterFt ?? run.WidthFt ?? 0) / 2 + reachFt;
        var halfY = (run.DiameterFt ?? run.HeightFt ?? 0) / 2 + reachFt;
        var a = start - along * reachFt;
        var b = end + along * reachFt;
        return [.. from p in new[] { a, b } from sx in new[] { -1, 1 } from sy in new[] { -1, 1 } select p + x * (sx * halfX) + y * (sy * halfY)];
    }

    /// <summary>
    ///     A duct or pipe's insulation thickness, read from the host. Sized runs absorb their insulation;
    ///     fitting/accessory insulation retains its own native geometry. The
    ///     host's value equals the insulation's own Thickness on 4,294 Chadds duct and 3,267/3,267 pipe insulations
    ///     with a readable parameter (probe-o, clone copy, 2026-10-28). Four duct hosts have no parameter. Null when none.
    /// </summary>
    public static double? InsulationThicknessFt(Element host) {
        using var p = host.get_Parameter(BuiltInParameter.RBS_REFERENCE_INSULATION_THICKNESS);
        return p is { HasValue: true } && p.AsDouble() is var t and > 0 ? t : null;
    }

    internal static SceneRun? ReadRun(Element element, Transform transform) => Oriented.Run(element, transform);

    private static Aabb Box(Tri t) => new(
        Math.Min(t.A.X, Math.Min(t.B.X, t.C.X)), Math.Min(t.A.Y, Math.Min(t.B.Y, t.C.Y)), Math.Min(t.A.Z, Math.Min(t.B.Z, t.C.Z)),
        Math.Max(t.A.X, Math.Max(t.B.X, t.C.X)), Math.Max(t.A.Y, Math.Max(t.B.Y, t.C.Y)), Math.Max(t.A.Z, Math.Max(t.B.Z, t.C.Z)));

    // Clip once at capture. Every consumer sees the same geometry and picking needs no scope exception.
    internal static int Clip(Tri triangle, Aabb bounds, Span<Vector3> polygon) {
        var box = Box(triangle);
        if (!box.Overlaps(bounds)) return 0;
        polygon[0] = triangle.A;
        polygon[1] = triangle.B;
        polygon[2] = triangle.C;
        if (bounds.Contains(box)) return 3;

        // A convex triangle gains at most one vertex per plane, so nine slots suffice.
        Span<Vector3> scratch = stackalloc Vector3[16];
        var count = 3;
        for (var axis = 0; axis < 3 && count >= 3; axis++) {
            var min = axis == 0 ? bounds.MinX : axis == 1 ? bounds.MinY : bounds.MinZ;
            var max = axis == 0 ? bounds.MaxX : axis == 1 ? bounds.MaxY : bounds.MaxZ;
            count = Half(polygon.Slice(0, count), scratch, axis, min, true);
            if (count < 3) return 0;
            count = Half(scratch.Slice(0, count), polygon, axis, max, false);
        }
        return count >= 3 ? count : 0;
    }

    private static int Half(ReadOnlySpan<Vector3> input, Span<Vector3> output, int axis, double value, bool keepAbove) {
        float Component(Vector3 p) => axis == 0 ? p.X : axis == 1 ? p.Y : p.Z;
        var previous = input[input.Length - 1];
        var previousDistance = Component(previous) - value;
        var count = 0;
        foreach (var current in input) {
            var distance = Component(current) - value;
            // An endpoint on the plane is already emitted once as an inside vertex.
            if (distance > 0 && previousDistance < 0 || distance < 0 && previousDistance > 0)
                output[count++] = Vector3.Lerp(previous, current, (float)(previousDistance / (previousDistance - distance)));
            if (keepAbove ? distance >= 0 : distance <= 0) output[count++] = current;
            previous = current;
            previousDistance = distance;
        }
        return count;
    }

    private static bool Finite(params double[] values) => values.All(v => !double.IsNaN(v) && !double.IsInfinity(v));
}

/// <summary>Scene vertices are nine little-endian floats per triangle on both Windows targets.</summary>
internal sealed class SceneVertexWriter(Stream output) : IDisposable {
    private const int TriangleBytes = 9 * sizeof(float);
    private readonly byte[] _buffer = ArrayPool<byte>.Shared.Rent(64 * 1024);
    private int _used;

    internal void Write(in Tri triangle) {
        if (this._used + TriangleBytes > this._buffer.Length) this.Drain();
        var values = MemoryMarshal.Cast<byte, float>(this._buffer.AsSpan(this._used, TriangleBytes));
        values[0] = triangle.A.X; values[1] = triangle.A.Y; values[2] = triangle.A.Z;
        values[3] = triangle.B.X; values[4] = triangle.B.Y; values[5] = triangle.B.Z;
        values[6] = triangle.C.X; values[7] = triangle.C.Y; values[8] = triangle.C.Z;
        this._used += TriangleBytes;
    }

    private void Drain() {
        if (this._used == 0) return;
        output.Write(this._buffer, 0, this._used);
        this._used = 0;
    }

    internal void Flush() {
        this.Drain();
        output.Flush();
    }

    public void Dispose() => ArrayPool<byte>.Shared.Return(this._buffer);
}
