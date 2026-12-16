using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;
using Pe.Revit.Compat;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Loader.Documents;
using ArchitecturalRoom = Autodesk.Revit.DB.Architecture.Room;
using SpaceVerbs = Pe.Revit.Space.Verbs;

namespace Pe.Revit.Partition;

/// <summary>
///     The Revit adapter: resolves the level and the Zoning Region loop, calls
///     <c>Space.Verbs.Slice</c> for the two bands and <c>Space.Verbs.Probe</c> per face, and hands
///     the result to <see cref="Solve" />. Stages 1, 2 and 6 live here; the algorithm never does.
///     Read only — the solver never writes to the document.
/// </summary>
public static class Verbs {
    // FOOTGUN: band offsets from ProjectElevation. The same cuts every line of the takeoff-geom
    // fan-out used, SHAPE.md stage 1. Constants, not knobs.
    private const double KneeLoFt = 3.5;
    private const double KneeHiFt = 4.5;
    private const double HeaderLoFt = 8.0;
    private const double HeaderHiFt = 9.0;

    // FOOTGUN: xy clip margin around the zone loop, SHAPE.md stage 2.
    private const double ClipMarginFt = 2.0;

    // FOOTGUN: exact-plane checks on link transforms and level elevations.
    private const double LoopTolFt = 1e-9;

    // FOOTGUN: boundary endpoints within this distance join. Basis: Revit's Application.VertexTolerance ("two points
    // within this distance are considered coincident"), commonly 0.0005233 ft; a live Room boundary has shown a
    // 3.9e-4 ft gap between consecutive segments, and 1e-9 refused it. Far under the 1/8 in shortest real segment.
    internal const double JoinTolFt = 0.0005233;

    public static PartitionAnswer Partition(Document document, PartitionRequest request, World? world = null) {
        var sw = System.Diagnostics.Stopwatch.StartNew();
        world ??= PrepareSpace(document, request);
        var result = Run(document, Capture(document, request, world), world);
        return result with { Ms = Math.Round(sw.Elapsed.TotalMilliseconds, 3) };
    }

    /// <summary>Solve an already captured input; callers that need the captured slices capture first.</summary>
    public static PartitionAnswer Run(Document document, PartitionInput input, World world, Action<double>? heightProbeTiming = null,
        Solve.BufferedBands? bufferedBands = null) {
        var sw = System.Diagnostics.Stopwatch.StartNew();
        ProbeAnswer Probe(double x, double y) {
            var started = System.Diagnostics.Stopwatch.GetTimestamp();
            try {
                var answer = SpaceVerbs.Probe(world, new XYZ(x, y, input.LevelZ + KneeLoFt), purpose: ProbePurpose.RoomHeights);
                RequireStamp(answer.Evidence, input.Knee.Evidence, PeDocumentIdentity.KeyOf(document).Value, "probe");
                return answer;
            } finally {
                heightProbeTiming?.Invoke((System.Diagnostics.Stopwatch.GetTimestamp() - started)
                    * (1000.0 / System.Diagnostics.Stopwatch.Frequency));
            }
        }

        var result = Solve.RunRails(input, Probe, bufferedBands);
        RequireCurrent(document, input.Knee.Evidence);
        sw.Stop();
        return result with { Ms = Math.Round(sw.Elapsed.TotalMilliseconds, 3) };
    }

    /// <summary>
    ///     The Space a partition reads, and nothing more: the zone's plan grown by the clip margin, from the lowest to the
    ///     highest point a knee-height probe reaches. Callers that measure the zone's rooms afterwards share it.
    /// </summary>
    public static World PrepareSpace(Document document, PartitionRequest request) {
        var (_, _, level, clip) = Scope(document, request);
        return SpaceWorld.Prepare(document, SpaceVerbs.ProbeScope(clip, level.ProjectElevation + KneeLoFt), curves: true);
    }

    /// <summary>Read actual Space slices and native Room proposals without running or materializing a solve.</summary>
    public static PartitionInput Capture(Document document, PartitionRequest request, World? world = null) {
        var knobs = request.Knobs ?? Knobs.Default;
        if (new[] { knobs.InkHalfWidthFt, knobs.CloseFt, knobs.FloorTolFt, knobs.MinHeadroomFt,
                knobs.MinRoomSqft, knobs.MinFeatureWidthFt, knobs.InkBackedAcceptMin }
            .Any(v => !Finite(v) || v < 0)
            || knobs.InkHalfWidthFt == 0 || knobs.InkBackedAcceptMin > 1)
            throw new PartitionException("malformed capture: invalid partition knobs");

        var (loops, view, level, clip) = Scope(document, request);
        var levelZ = level.ProjectElevation;
        world ??= SpaceWorld.Prepare(document, SpaceVerbs.ProbeScope(clip, levelZ + KneeLoFt), curves: true);
        var phaseId = PhaseId(view, BuiltInParameter.VIEW_PHASE);

        // Enclosure is declared per document, never inferred. The reason travels into the answer.
        var (declared, source) = request.Enclosure is null
            ? EnclosureDeclaration.Read(document)
            : (request.Enclosure, "request: caller supplied the enclosure");

        // Stage 2, slice. Two calls per band, because Filter.Wants is a conjunction and
        // (sources AND categories AND Solid|Mesh) OR (Curve2D AND layers) is not one filter.
        var knee = Band(world, levelZ + KneeLoFt, levelZ + KneeHiFt, declared, clip);
        var header = Band(world, levelZ + HeaderLoFt, levelZ + HeaderHiFt, declared, clip);
        RequireStamp(header.Solids.Evidence, knee.Solids.Evidence, PeDocumentIdentity.KeyOf(document).Value, "header");
        var gates = new[] { knee.Solids.Evidence.Resolved, knee.Ribbons.Evidence.Resolved,
            header.Solids.Evidence.Resolved, header.Ribbons.Evidence.Resolved };
        var originalKnee = SpaceVerbs.OriginalCurves(world, levelZ + KneeLoFt, levelZ + KneeHiFt, clip, declared.Ribbons);
        var originalHeader = SpaceVerbs.OriginalCurves(world, levelZ + HeaderLoFt, levelZ + HeaderHiFt, clip, declared.Ribbons);
        RequireStamp(originalKnee.Evidence, knee.Solids.Evidence, PeDocumentIdentity.KeyOf(document).Value, "original knee curves");
        RequireStamp(originalHeader.Evidence, knee.Solids.Evidence, PeDocumentIdentity.KeyOf(document).Value, "original header curves");
        var (proposals, dropped) = Proposals(document, level, phaseId, knee.Solids.Evidence, clip);
        RequireCurrent(document, knee.Solids.Evidence);
        return new PartitionInput(knee.Merged, header.Merged, loops, levelZ, knobs, gates, source, proposals,
            new OriginalCurveEvidence(originalKnee, originalHeader), Dropped: dropped);
    }

    // ---------------------------------------------------------------- stage 1

    private static (double[][] Loops, View View, Level Level, Aabb Clip) Scope(Document document, PartitionRequest request) {
        // Stage 1, scope. The Zoning Region is a FilledRegion; its loop is the domain and the
        // accounting denominator, and its level comes from the view it is drawn on.
        double[][] loops;
        View view;
        Level level;
        if (request.Loops is { } given) {
            // Level scope: the caller's loops are the domain; the plan view gives level and phase.
            if (request.View is not { } viewId || document.GetElement(viewId.ToElementId()) is not ViewPlan plan
                || plan.IsTemplate || plan.GenLevel is null)
                throw new PartitionException($"view {request.View} is not a non-template ViewPlan with a level");
            if (given.Length == 0 || given.Any(l => l is null || l.Length < 6 || l.Length % 2 != 0 || l.Any(v => !Finite(v))))
                throw new PartitionException("malformed capture: domain loops must be finite x,y rings of three or more points");
            loops = given;
            view = plan;
            level = plan.GenLevel;
        } else {
            if (document.GetElement(request.ZoneRegion.ToElementId()) is not FilledRegion region)
                throw new PartitionException($"element {request.ZoneRegion} is not a FilledRegion");

            // The zone is the user's fill: a bad zone loop stays fatal.
            loops = region.GetBoundaries().Select(cl => Loop(cl, Transform.Identity) switch {
                ({ } ring, _) => ring,
                (_, var fault) => throw new PartitionException($"malformed capture: {fault} boundary for zone {region.Id}")
            }).ToArray();
            if (loops.Length == 0) throw new PartitionException($"malformed capture: zone {region.Id} has no boundaries");
            view = document.GetElement(region.OwnerViewId) as View
                ?? throw new PartitionException($"malformed capture: zone {region.Id} has no owner view");
            level = view.GenLevel ?? document.GetElement(region.LevelId) as Level
                ?? throw new PartitionException($"malformed capture: zone {region.Id} resolves to no level");
        }
        var levelZ = level.ProjectElevation;
        if (!Finite(levelZ)) throw new PartitionException("malformed capture: nonfinite level elevation");

        double minx = double.MaxValue, miny = double.MaxValue, maxx = double.MinValue, maxy = double.MinValue;
        foreach (var loop in loops)
            for (var i = 0; i < loop.Length; i += 2) {
                minx = Math.Min(minx, loop[i]); maxx = Math.Max(maxx, loop[i]);
                miny = Math.Min(miny, loop[i + 1]); maxy = Math.Max(maxy, loop[i + 1]);
            }

        return (loops, view, level, new Aabb(minx - ClipMarginFt, miny - ClipMarginFt, 0, maxx + ClipMarginFt, maxy + ClipMarginFt, 0));
    }

    private static (double[]? Ring, string? Fault) Loop(IEnumerable<Curve> curves, Transform transform) =>
        Ring(curves.Select(c => c.Tessellate().Select(transform.OfPoint).Select(p => (p.X, p.Y, p.Z)).ToList()));

    /// <summary>
    ///     Joins boundary segments, each a tessellated polyline in boundary order, into one flat x,y ring, or names
    ///     the fault: <c>disconnected</c>, <c>nonfinite</c>, or <c>open or empty</c>. Never repairs geometry.
    /// </summary>
    internal static (double[]? Ring, string? Fault) Ring(IEnumerable<IReadOnlyList<(double X, double Y, double Z)>> segments) {
        var points = new List<double>();
        (double X, double Y, double Z)? first = null, last = null;
        foreach (var vertices in segments) {
            if (vertices.Count < 2 || (last is { } l && Distance(l, vertices[0]) > JoinTolFt)) return (null, "disconnected");
            foreach (var p in vertices) {
                if (!Finite(p.X) || !Finite(p.Y) || !Finite(p.Z)) return (null, "nonfinite");
                first ??= p;
                last = p;
                if (points.Count >= 2 && Math.Abs(points[^2] - p.X) < JoinTolFt
                    && Math.Abs(points[^1] - p.Y) < JoinTolFt) continue;
                points.Add(p.X);
                points.Add(p.Y);
            }
        }
        if (first is null || last is null || Distance(first.Value, last.Value) > JoinTolFt || points.Count < 8)
            return (null, "open or empty");
        points.RemoveRange(points.Count - 2, 2);
        return (points.ToArray(), null);
    }

    private static double Distance((double X, double Y, double Z) a, (double X, double Y, double Z) b) =>
        Math.Sqrt((a.X - b.X) * (a.X - b.X) + (a.Y - b.Y) * (a.Y - b.Y) + (a.Z - b.Z) * (a.Z - b.Z));

    private static ElementId PhaseId(Element element, BuiltInParameter parameter) {
        var p = element.get_Parameter(parameter);
        if (p is null || p.StorageType != StorageType.ElementId
            || element.Document.GetElement(p.AsElementId()) is not Phase phase)
            throw new PartitionException($"malformed capture: {element.Id} has no valid {parameter}");
        return phase.Id;
    }

    private static (IReadOnlyList<RoomProposal>, IReadOnlyList<string>) Proposals(Document host, Level level, ElementId phase, SpatialEvidence stamp, Aabb clip) {
        var result = new List<RoomProposal>();
        var dropped = new List<string>();
        Collect(host, null, Transform.Identity);
        var sources = 1;
        foreach (var link in new FilteredElementCollector(host).OfClass(typeof(RevitLinkInstance))
                     .Cast<RevitLinkInstance>().OrderBy(l => l.UniqueId, StringComparer.Ordinal)) {
            var doc = link.GetLinkDocument();
            if (doc is null) continue; // Scope is loaded direct links; no nested-link traversal.
            sources++;
            Collect(doc, link, link.GetTotalTransform());
        }
        if (stamp.Sources.Count(s => s.Availability == SceneSourceState.Loaded) != sources)
            throw new PartitionException("stale capture: loaded source inventory differs from Space build");
        return (result, dropped);

        void Collect(Document doc, RevitLinkInstance? link, Transform transform) {
            var documentKey = PeDocumentIdentity.KeyOf(doc).Value;
            var linkId = link?.Id.Value();
            if (!stamp.Sources.Any(s => s.DocumentKey == documentKey && s.Placement.LinkUniqueId == link?.UniqueId && s.Availability == SceneSourceState.Loaded))
                throw new PartitionException($"stale capture: source {documentKey}, link {linkId} is absent or dirty");
            var rooms = new FilteredElementCollector(doc).WherePasses(new Autodesk.Revit.DB.Architecture.RoomFilter())
                .Cast<ArchitecturalRoom>().Where(r => r.Location is not null && InScope(r, transform))
                .OrderBy(r => r.UniqueId, StringComparer.Ordinal).ToList();
            if (rooms.Count == 0) return; // Unplaced Rooms have no spatial proposal or phase-mapping requirement.
            var sourcePhase = phase;
            if (link is not null) {
                if (host.GetElement(link.GetTypeId()) is not RevitLinkType type)
                    throw new PartitionException($"malformed capture: link {link.Id} has no RevitLinkType");
                var map = type.GetPhaseMap();
                if (!map.TryGetValue(phase, out sourcePhase) || doc.GetElement(sourcePhase) is not Phase)
                    throw new PartitionException($"ineligible capture: link {link.Id} has no mapping for host phase {phase}");
            }
            if (Math.Abs(transform.BasisX.Z) > LoopTolFt || Math.Abs(transform.BasisY.Z) > LoopTolFt)
                throw new PartitionException($"ineligible capture: link {linkId} does not preserve horizontal level planes");
            using var options = new SpatialElementBoundaryOptions {
                SpatialElementBoundaryLocation = SpatialElementBoundaryLocation.Center
            };
            foreach (var room in rooms) {
                if (PhaseId(room, BuiltInParameter.ROOM_PHASE_ID) != sourcePhase) continue;
                if (room.Level is not { } roomLevel)
                    throw new PartitionException($"malformed capture: Room {room.UniqueId} has no level");
                var hostZ = transform.OfPoint(new XYZ(0, 0, roomLevel.ProjectElevation)).Z;
                if (!Finite(hostZ))
                    throw new PartitionException($"malformed capture: Room {room.UniqueId} has nonfinite transformed level");
                if (link is null ? roomLevel.Id != level.Id : Math.Abs(hostZ - level.ProjectElevation) > LoopTolFt)
                    continue;
                // The host plus link instance resolves the source even when Revit gives a loaded link no path.
                var key = $"{Uri.EscapeDataString(stamp.DocumentKey)}|{Uri.EscapeDataString(link?.UniqueId ?? "host")}|{Uri.EscapeDataString(room.UniqueId)}";
                var boundaries = room.GetBoundarySegments(options);
                var loops = boundaries?.Select(b => Loop(b.Select(s => s.GetCurve()), transform)).ToArray() ?? [];
                // A proposal is advice: a loop that does not close drops that proposal, named, and the run goes on.
                // Empty, self-intersecting, or conflicting proposal topology belongs to Solve; do not repair it here.
                if (loops.FirstOrDefault(l => l.Ring is null).Fault is { } fault) {
                    dropped.Add($"{key}: {fault} boundary");
                    continue;
                }
                var rings = loops.Select(l => l.Ring!).ToArray();
                // Solve builds this same even-odd area per proposal (Solve.cs:76); a Room whose rings cancel or
                // self-intersect (Manuella Level 1 and 2, 2026-09-26) would throw there and kill the level.
                try { Solve.GeometryOf(rings); }
                catch (PartitionException ex) {
                    dropped.Add($"{key}: {ex.Message}");
                    continue;
                }
                result.Add(new RoomProposal(key, room.Name, room.Number, rings));
            }
        }

        bool InScope(ArchitecturalRoom room, Transform transform) {
            if (room.get_BoundingBox(null) is not { } box) return true;
            var corners = (from x in new[] { box.Min.X, box.Max.X }
                           from y in new[] { box.Min.Y, box.Max.Y }
                           from z in new[] { box.Min.Z, box.Max.Z }
                           select transform.OfPoint(box.Transform.OfPoint(new XYZ(x, y, z)))).ToArray();
            return corners.Min(p => p.X) <= clip.MaxX && corners.Max(p => p.X) >= clip.MinX
                && corners.Min(p => p.Y) <= clip.MaxY && corners.Max(p => p.Y) >= clip.MinY;
        }
    }

    private static bool Finite(double value) => !double.IsNaN(value) && !double.IsInfinity(value);

    private static void RequireStamp(SpatialEvidence stamp, SpatialEvidence expected, string hostKey, string stage) {
        try {
            var opening = expected.Sources.SingleOrDefault(s => s.Placement.LinkUniqueId is null)?.Revision.Opening;
            stamp.RequireBasis(hostKey, expected.Revision ?? throw new InvalidOperationException("Missing revision"),
                opening ?? throw new InvalidOperationException("Missing opening"));
        }
        catch (InvalidOperationException) {
            throw new PartitionException($"stale capture: {stage} Space evidence is unbuilt or dirty");
        }
        if (stamp.DocumentKey != hostKey || stamp.Frame != SpatialEvidence.HostInternalFt)
            throw new PartitionException($"malformed capture: {stage} document or coordinate frame mismatch");
        if (stamp.Revision != expected.Revision || stamp.ObservedAt != expected.ObservedAt
            || !SourceObservations.SameSources(stamp.Sources, expected.Sources))
            throw new PartitionException($"stale capture: {stage} Space evidence changed during capture");
    }

    private static void RequireCurrent(Document document, SpatialEvidence stamp) {
        var basis = PeDocumentIdentity.Observe(document);
        var fence = basis.Fence;
        try { stamp.RequireBasis(basis.Key.Value, basis.Revision, new(fence.IncarnationId, fence.OpenId, fence.KeyEpoch)); }
        catch (InvalidOperationException) {
            throw new PartitionException("stale capture: Space changed during capture or solve");
        }
    }

    // ---------------------------------------------------------------- stage 2

    private sealed record BandSlices(SliceAnswer Solids, SliceAnswer Ribbons, SliceAnswer Merged);

    private static BandSlices Band(World world, double z0, double z1, Enclosure e, Aabb clip) {
        var s = SpaceVerbs.Slice(world, z0, z1, e.Solids, clip);
        var r = SpaceVerbs.Slice(world, z0, z1, e.Ribbons, clip);
        RequireStamp(s.Evidence, s.Evidence, world.HostDocumentKey, "solids");
        RequireStamp(r.Evidence, s.Evidence, world.HostDocumentKey, "ribbons");
        var merged = new SliceAnswer(
            s.Evidence,
            new Searched(
                Math.Max(s.Searched.Docs, r.Searched.Docs),
                s.Searched.Categories + r.Searched.Categories,
                s.Searched.Candidates + r.Searched.Candidates,
                s.Searched.Examined + r.Searched.Examined,
                s.Searched.Skipped + r.Searched.Skipped),
            [.. s.Elements, .. r.Elements],
            s.Pieces + r.Pieces,
            Math.Round(s.Ms + r.Ms, 3));
        return new BandSlices(s, r, merged);
    }
}
