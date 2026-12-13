namespace Pe.Revit.Space;

public static partial class Scene {
    private sealed partial class SceneCapture {
        private readonly record struct PlannedFocus(long Id, Element? Element, Aabb? Bounds, SceneRun? Run, long? CategoryId);

        private (List<PlannedFocus> Planned, List<XYZ[]> Reach, IReadOnlyList<long> Detached, List<ReachPlan> Plans)
            PlanFocus(Document document, Aabb? declared, World world, Partition host) {
            var planned = new List<PlannedFocus>(ids.Count);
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
                planned.Add(new PlannedFocus(id, element, bounds, run, element?.Category?.Id.Value()));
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
            return (planned, reach, detached, plans);
        }

        private Aabb? ReadFocus(Partition host, List<PlannedFocus> planned, List<XYZ[]> reach) {
            var crop = request.Bounds;
            foreach (var (id, element, bounds, run, categoryId) in planned) {
                budget.Check();
                if (element is null || !Ingest.Allowed(element)) {
                    this._unavailable.Add(new SceneUnavailableElement(id, element?.UniqueId, element?.Category?.Name,
                        element is null ? "Element is absent from this document." : "Element has no supported visible scene representation."));
                    continue;
                }
                if (run is not null && bounds is { } runBounds) {
                    this._runs.Add((element, runBounds, run, categoryId));
                    continue;
                }
                if (bounds is { } frameBounds && (overview || request.ContextRepresentation != SceneContextRepresentation.Meshes)) {
                    var frame = overview ? OverviewBox(frameBounds) : this._oriented.Family(element, host.Transform);
                    if (frame is not null) {
                        this._frames.Add((element, frameBounds, frame, categoryId));
                        if (overview) this._unavailable.Add(new SceneUnavailableElement(id, element.UniqueId, element.Category?.Name,
                            "Overview uses bounding box; native family geometry is not acquired."));
                        continue;
                    }
                }
                if (overview) {
                    this._unavailable.Add(new SceneUnavailableElement(id, element.UniqueId, element.Category?.Name, "Overview: no bounding box available."));
                    continue;
                }
                LinkedGeometryStore.Geometry captured;
                try { captured = this.Capture(host, element, null, bounds); }
                catch (SceneLimitException ex) {
                    throw new InvalidOperationException($"Exact focus acquisition stopped ({ex.Reason}); no partial focus artifact was published. Narrow the selected scope.", ex);
                }
                if (captured.Rows.Length == 0) {
                    this._unavailable.Add(new SceneUnavailableElement(id, element.UniqueId, element.Category?.Name, "No visible mesh was produced at Medium or Fine detail."));
                    continue;
                }
                if (this._focusCount + captured.Triangles.Length > request.MaxTriangles)
                    throw new ArgumentException("Selected mesh exceeds maxTriangles; narrow elementIds or raise the budget.");
                this._focusCount += captured.Triangles.Length;
                foreach (var row in captured.Rows) this._focus.Add((row, captured.Triangles, categoryId));
            }
            if (ids.Count > 0 && this._focus.Count + this._runs.Count + this._frames.Count == 0 && crop is null)
                throw new ArgumentException("None of the requested elementIds produced a visible host representation.");
            // A diagonal run can reach beyond its expanded host box. Crop to the full reach.
            if (crop is null && reach.Count > 0) crop = reach.SelectMany(corners => corners)
                .Aggregate(Aabb.Empty, (box, p) => box.Include(new Vector3((float)p.X, (float)p.Y, (float)p.Z)));
            return crop;
        }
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
}
