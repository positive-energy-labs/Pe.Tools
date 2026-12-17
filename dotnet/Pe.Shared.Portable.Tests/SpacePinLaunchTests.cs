using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Space;
using Pe.Space;

namespace Pe.Shared.Portable.Tests;

/// <summary>
///     Portable engine proofs for the sweep start-cap launch-element rule (w2-pin-self-blocked / r-host-derive-filter-launders):
///     1) Clean outward exit from <c>duct-a</c> (perpendicular, oblique live j5w.log geometry, float32 pick jitter, short run) -&gt; FullClear.
///     2) Path through pinned <c>beam-b</c> starting outside -&gt; FullBlocked.
///     3) Path starting inside <c>beam-b</c> (or on entry face going inward) through body / opposite face -&gt; FullBlocked.
///     4) Path leaving <c>duct-a</c> and re-entering <c>duct-a</c> (multi-segment, non-convex single-segment, grazing, zero-len seg0) -&gt; FullBlocked.
///     5) Missing geometry or non-closed/open launch mesh -&gt; honest Gap (Omitted), never FullClear; malformed launch -&gt; UnsupportedQuestion.
///     6) Reflected link launch element, <c>SweepRequest</c> parity, and filter independence.
/// </summary>
[TestFixture]
public sealed class SpacePinLaunchTests {
    private static readonly Placement HostPlacement = new("host-doc", null);
    private static readonly DocumentOpenFence OpenFence = new("inc-launch", "open-launch", 1);
    private static readonly DateTime FixedObservedAt = new(2026, 12, 17, 9, 0, 0, DateTimeKind.Utc);
    private static readonly double[] Identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    // Reflection across X translated to x = 16, det = -1: local x in [0, 1] maps to host x in [15, 16].
    private static readonly double[] ReflectedLink = [-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 16, 0, 0, 1];

    private static readonly Aabb WorldReach = new(-4, -8, -4, 24, 12, 12);
    private static readonly Aabb DuctABox = new(0, 0, 0, 12, 1, 1);
    private static readonly Aabb BeamBBox = new(5, -3, 2, 6, 4, 3);

    private static readonly SubjectExclusion DuctASubject = new("host-doc", HostPlacement, "duct-a");
    private static readonly SubjectExclusion BeamBSubject = new("host-doc", HostPlacement, "beam-b");

    private static SourceObservation HostObs() => new(
        HostPlacement, "host-doc",
        new(RevisionKind.Observed, 3, "v1", null, OpenFence, new("host-doc", "local", OpenFence, 3)),
        Identity, SceneSourceState.Loaded, "");

    private static SourceObservation ReflectedLinkObs() => new(
        new Placement("host-doc", "inst-reflected"), "link-doc",
        new(RevisionKind.Observed, 5, "lv1", null, OpenFence, new("link-doc", "link", OpenFence, 5)),
        ReflectedLink, SceneSourceState.Loaded, "");

    private static Triangle3[] BoxTris(Aabb b, int prim = 0) {
        var p000 = new Vec3(b.MinX, b.MinY, b.MinZ);
        var p100 = new Vec3(b.MaxX, b.MinY, b.MinZ);
        var p010 = new Vec3(b.MinX, b.MaxY, b.MinZ);
        var p110 = new Vec3(b.MaxX, b.MaxY, b.MinZ);
        var p001 = new Vec3(b.MinX, b.MinY, b.MaxZ);
        var p101 = new Vec3(b.MaxX, b.MinY, b.MaxZ);
        var p011 = new Vec3(b.MinX, b.MaxY, b.MaxZ);
        var p111 = new Vec3(b.MaxX, b.MaxY, b.MaxZ);
        return [
            new Triangle3(p000, p010, p110, prim), new Triangle3(p000, p110, p100, prim),
            new Triangle3(p001, p101, p111, prim), new Triangle3(p001, p111, p011, prim),
            new Triangle3(p000, p100, p101, prim), new Triangle3(p000, p101, p001, prim),
            new Triangle3(p010, p011, p111, prim), new Triangle3(p010, p111, p110, prim),
            new Triangle3(p000, p001, p011, prim), new Triangle3(p000, p011, p010, prim),
            new Triangle3(p100, p110, p111, prim), new Triangle3(p100, p111, p101, prim)
        ];
    }

    private static (GeometryChunkRef Ref, byte[] Bytes) EncodeElement(
        string docKey,
        long elementId,
        string uniqueId,
        string category,
        PrimKind kind,
        params (Aabb Box, Triangle3[] Tris)[] parts
    ) {
        var rows = new List<PrimRow>(parts.Length);
        var tris = new List<Triangle3>();
        for (var i = 0; i < parts.Length; i++) {
            var (box, partTris) = parts[i];
            rows.Add(new PrimRow(0, elementId, uniqueId, category, kind, box, partTris.Length));
            foreach (var t in partTris) tris.Add(t with { Prim = i });
        }
        var key = new ObservationKey(docKey, uniqueId, $"ver-{uniqueId}", RepresentationKind.NativeMesh);
        var encoded = SpaceGeometryChunkCodec.Encode(key, category, rows, tris, GeometryCoordinatePrecision.Float64);
        return (encoded.Ref, encoded.Bytes);
    }

    private static (SpaceObservationSnapshot Snap, Dictionary<string, byte[]> Chunks) BuildWorld(
        bool includeBeam = true,
        bool includeOpenDuct = false,
        bool includeEmpty = false,
        bool includeTwoArmDuct = false,
        bool includeReflectedLink = false
    ) {
        var hostElements = new List<PlacedElementRef>();
        var chunkRefs = new List<GeometryChunkRef>();
        var chunkMap = new Dictionary<string, byte[]>(StringComparer.OrdinalIgnoreCase);

        void AddChunk((GeometryChunkRef Ref, byte[] Bytes) c) {
            chunkRefs.Add(c.Ref);
            chunkMap[c.Ref.Sha256] = c.Bytes;
        }

        var duct = EncodeElement("host-doc", 100, "duct-a", "Ducts", PrimKind.Solid, (DuctABox, BoxTris(DuctABox)));
        AddChunk(duct);
        hostElements.Add(new PlacedElementRef(100, "duct-a", duct.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None, DuctABox, "Ducts"));

        if (includeBeam) {
            var beam = EncodeElement("host-doc", 101, "beam-b", "Structural Framing", PrimKind.Solid, (BeamBBox, BoxTris(BeamBBox)));
            AddChunk(beam);
            hostElements.Add(new PlacedElementRef(101, "beam-b", beam.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None, BeamBBox, "Structural Framing"));
        }

        if (includeOpenDuct) {
            // 5-sided open shell (missing +Z top face) -> not a verified closed solid.
            var openBox = new Aabb(0, 4, 0, 4, 5, 1);
            var openTris = BoxTris(openBox).Where((_, idx) => idx is not (2 or 3)).ToArray();
            var openChunk = EncodeElement("host-doc", 102, "duct-open", "Ducts", PrimKind.Solid, (openBox, openTris));
            AddChunk(openChunk);
            hostElements.Add(new PlacedElementRef(102, "duct-open", openChunk.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None, openBox, "Ducts"));
        }

        if (includeEmpty) {
            hostElements.Add(new PlacedElementRef(103, "empty-el", null, AcquisitionOutcome.Empty, AcquisitionReason.None));
        }

        if (includeTwoArmDuct) {
            // Single SubjectExclusion with two parallel arms separated by a 2 ft gap along Z.
            var arm1 = new Aabb(0, -6, 0, 4, -5, 1);
            var arm2 = new Aabb(0, -6, 3, 4, -5, 4);
            var uDuct = EncodeElement("host-doc", 104, "duct-u", "Ducts", PrimKind.Solid,
                (arm1, BoxTris(arm1, 0)), (arm2, BoxTris(arm2, 1)));
            AddChunk(uDuct);
            hostElements.Add(new PlacedElementRef(104, "duct-u", uDuct.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None,
                arm1.Union(arm2), "Ducts"));
        }

        var sources = new List<SourceObservation> { HostObs() };
        var placedSources = new List<PlacedSourceSnapshot> {
            new(0, SourceKind.Host, HostPlacement, "host-doc", hostElements)
        };

        if (includeReflectedLink) {
            var linkObs = ReflectedLinkObs();
            var localBeam = new Aabb(0, 0, 2, 1, 4, 3); // maps under ReflectedLink to host x in [15, 16], y in [0, 4], z in [2, 3]
            var linkBeam = EncodeElement("link-doc", 501, "beam-link", "Structural Framing", PrimKind.Solid,
                (localBeam, BoxTris(localBeam)));
            AddChunk(linkBeam);
            sources.Add(linkObs);
            placedSources.Add(new PlacedSourceSnapshot(1, SourceKind.RevitLink, linkObs.Placement, "link-doc", [
                new PlacedElementRef(501, "beam-link", linkBeam.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None)
            ]));
        }

        var sourceKinds = sources.Select(s => s.Placement.LinkUniqueId is null ? SourceKind.Host : SourceKind.RevitLink).Distinct().ToArray();
        var region = new SearchedRegion("host-doc", OpenFence, 3, WorldReach,
            new Resolved(sourceKinds, [], [PrimKind.Solid, PrimKind.Mesh], [], [], WorldReach, [BoxCoverage.BoxCorners(WorldReach)], "native-mesh", true),
            [], sources);
        var snap = new SpaceObservationSnapshot(1, "obs-launch", FixedObservedAt, "space-replay/1", SpatialEvidence.HostInternalFt,
            region, [], placedSources, chunkRefs);
        return (snap, chunkMap);
    }

    private static SpaceReplayResponse RunClearance(
        (SpaceObservationSnapshot Snap, Dictionary<string, byte[]> Chunks) world,
        double[][] polyline,
        double widthFt,
        double heightFt,
        double clearanceFt,
        SubjectExclusion? launchElement = null
    ) => SpaceReplay.Execute(
        new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, world.Snap,
            new SpaceReplayQuestion(SpaceReplayQuestionKind.Clearance,
                Clearance: new SweepClearanceRequest(polyline, widthFt, heightFt, clearanceFt, LaunchElement: launchElement))),
        world.Chunks);

    [Test]
    public void CleanExitFromDuctA_Clears_WhileWithoutLaunchItSelfBlocks() {
        var world = BuildWorld(includeBeam: true);

        // Baseline without launchElement: self-blocks on duct-a.
        var withoutLaunch = RunClearance(world, [[2, 0.5, 1], [2, 0.5, 4]], 1, 1, 0.1, launchElement: null);
        Assert.That(withoutLaunch.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(withoutLaunch.Clearance!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullBlocked));
        Assert.That(withoutLaunch.Clearance.Obstructions!.Select(o => o.Handle.UniqueId), Contains.Item("duct-a"));

        // 1a. Perpendicular clean exit with clearanceFt > 0 -> FullClear.
        var cleanUp = RunClearance(world, [[2, 0.5, 1], [2, 0.5, 4]], 1, 1, 0.1, DuctASubject);
        Assert.That(cleanUp.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(cleanUp.Clearance!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullClear));
        Assert.That(cleanUp.Clearance.Obstructions, Is.Empty);
        Assert.That(cleanUp.Clearance.MinClearanceFt, Is.Null);

        // 1b. Oblique edge-adjacent exit matching live j5w.log geometry away from beam-b -> FullClear.
        var cleanOblique = RunClearance(world,
            [[2.5, -2.6645352591003757e-15, 0.9503864579567542], [2.0, -0.026600973027195884, 2.8369166351296524]],
            1, 1, 0, DuctASubject);
        Assert.That(cleanOblique.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(cleanOblique.Clearance!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullClear));
        Assert.That(cleanOblique.Clearance.Obstructions, Is.Empty);

        // 1c. Live j5w.log crossing from duct-a into beam-b -> FullBlocked naming ONLY beam-b, never duct-a.
        var crossing = RunClearance(world,
            [[5.500000000000005, -2.6645352591003757e-15, 0.9503864579567542], [4.999999999999999, -0.026600973027195884, 2.8369166351296524]],
            1, 1, 0, DuctASubject);
        Assert.That(crossing.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(crossing.Clearance!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullBlocked));
        Assert.That(crossing.Clearance.Obstructions!.Select(o => o.Handle.UniqueId).ToArray(), Is.EqualTo(new[] { "beam-b" }));

        // 1d. Float32 pick rounding (1e-4 ft inside exit face) leaving cleanly -> FullClear.
        var jittered = RunClearance(world, [[2, 0.5, 0.9999], [2, 0.5, 4]], 1, 1, 0.1, DuctASubject);
        Assert.That(jittered.Clearance!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullClear));

        // 1e. Short legitimate perpendicular exit (L < startCapDepth, end cap clear) -> FullClear.
        var shortClean = RunClearance(world, [[2, 0.5, 1], [2, 0.5, 1.6]], 1, 1, 0.25, DuctASubject);
        Assert.That(shortClean.Clearance!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullClear));

        // 1f. Far path not touching duct-a with LaunchElement = duct-a -> FullClear.
        var farClear = RunClearance(world, [[0, -6, 0.5], [10, -6, 0.5]], 1, 1, 0, DuctASubject);
        Assert.That(farClear.Clearance!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullClear));
    }

    [Test]
    public void PathThroughPinnedBeamStartingOutside_RemainsFullBlocked() {
        var world = BuildWorld(includeBeam: true);

        var resp = RunClearance(world, [[2, 0.5, 2.5], [9, 0.5, 2.5]], 1, 1, 0.1, BeamBSubject);
        Assert.That(resp.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(resp.Clearance!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullBlocked));
        Assert.That(resp.Clearance.Obstructions!.Select(o => o.Handle.UniqueId), Contains.Item("beam-b"));
        Assert.That(resp.Clearance.MinClearanceFt, Is.LessThan(0));
    }

    [Test]
    public void PathStartingInsideBeamB_OrPenetratingThroughBodyAndOppositeFace_RemainsFullBlocked() {
        var world = BuildWorld(includeBeam: true);

        // 3a. Starts strictly inside beam-b and exits opposite face x=6.
        var insideOut = RunClearance(world, [[5.5, 0.5, 2.5], [9, 0.5, 2.5]], 0.25, 0.25, 0, BeamBSubject);
        Assert.That(insideOut.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(insideOut.Clearance!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullBlocked));
        Assert.That(insideOut.Clearance.Obstructions!.Select(o => o.Handle.UniqueId), Contains.Item("beam-b"));

        // 3b. Starts strictly inside beam-b and stays wholly inside (tiny needle profile -> enclosed-in-solid).
        var whollyInside = RunClearance(world, [[5.2, 0.5, 2.5], [5.8, 0.5, 2.5]], 0.01, 0.01, 0, BeamBSubject);
        Assert.That(whollyInside.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(whollyInside.Clearance!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullBlocked));
        Assert.That(whollyInside.Clearance.Obstructions!.Select(o => o.Handle.UniqueId), Contains.Item("beam-b"));

        // 3c. Starts ON entry face x=5 and passes inward through the body and opposite face x=6.
        var entryThrough = RunClearance(world, [[5.0, 0.5, 2.5], [9, 0.5, 2.5]], 0.25, 0.25, 0, BeamBSubject);
        Assert.That(entryThrough.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(entryThrough.Clearance!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullBlocked));
        Assert.That(entryThrough.Clearance.Obstructions!.Select(o => o.Handle.UniqueId), Contains.Item("beam-b"));

        // 3d. Starts 0.05 ft inside exit face x=6 (past SurfaceToleranceFt) moving outward -> still blocked.
        var interiorNearExit = RunClearance(world, [[5.95, 0.5, 2.5], [9, 0.5, 2.5]], 0.25, 0.25, 0, BeamBSubject);
        Assert.That(interiorNearExit.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(interiorNearExit.Clearance!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullBlocked));
        Assert.That(interiorNearExit.Clearance.Obstructions!.Select(o => o.Handle.UniqueId), Contains.Item("beam-b"));
    }

    [Test]
    public void PathLeavingAndReenteringLaunchElement_OrGrazingAlongBody_RemainsFullBlocked() {
        var world = BuildWorld(includeBeam: false, includeTwoArmDuct: true);

        // 4a. Multi-segment path leaves duct-a cleanly on seg 0, turns, and re-enters duct-a on seg 2.
        var multiSegReentry = RunClearance(world,
            [[2, 0.5, 1], [2, 0.5, 3], [9, 0.5, 3], [9, 0.5, 0.5]],
            1, 1, 0, DuctASubject);
        Assert.That(multiSegReentry.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(multiSegReentry.Clearance!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullBlocked));
        Assert.That(multiSegReentry.Clearance.Obstructions!.Select(o => o.Handle.UniqueId), Contains.Item("duct-a"));
        Assert.That(multiSegReentry.Clearance.Segments[0].Verdict, Is.EqualTo("CLEAR"));
        Assert.That(multiSegReentry.Clearance.Segments[2].Verdict, Is.EqualTo("HIT"));

        // 4b. Single-segment re-entry into a second arm of the SAME element (non-convex / multi-row duct-u).
        var ductU = new SubjectExclusion("host-doc", HostPlacement, "duct-u");
        var sameSegReentry = RunClearance(world, [[2, -5.5, 1], [2, -5.5, 5]], 1, 1, 0, ductU);
        Assert.That(sameSegReentry.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(sameSegReentry.Clearance!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullBlocked));
        Assert.That(sameSegReentry.Clearance.Obstructions!.Select(o => o.Handle.UniqueId), Contains.Item("duct-u"));

        // 4c. Grazing nearly parallel along duct-a's top face (profile stays buried past start cap).
        var grazing = RunClearance(world, [[1, 0.5, 1], [11, 0.5, 1.1]], 1, 1, 0, DuctASubject);
        Assert.That(grazing.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(grazing.Clearance!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullBlocked));
        Assert.That(grazing.Clearance.Obstructions!.Select(o => o.Handle.UniqueId), Contains.Item("duct-a"));

        // 4d. Zero-length segment 0 followed by penetration into duct-a -> blocked.
        var zeroFirst = RunClearance(world, [[2, 0.5, 1], [2, 0.5, 1], [2, 0.5, 0.2]], 0.5, 0.5, 0, DuctASubject);
        Assert.That(zeroFirst.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(zeroFirst.Clearance!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullBlocked));
        Assert.That(zeroFirst.Clearance.Obstructions!.Select(o => o.Handle.UniqueId), Contains.Item("duct-a"));
    }

    [Test]
    public void UndecidableLaunchGeometry_ReturnsHonestGap_NeverFullClear() {
        var world = BuildWorld(includeBeam: false, includeOpenDuct: true, includeEmpty: true);

        // 5a. Launch element has Outcome.Empty (no triangles) -> Gap(Omitted), never FullClear.
        var emptySubject = new SubjectExclusion("host-doc", HostPlacement, "empty-el");
        var emptyResp = RunClearance(world, [[2, 0.5, 4], [2, 0.5, 6]], 1, 1, 0, emptySubject);
        Assert.That(emptyResp.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(emptyResp.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.Omitted));
        Assert.That(emptyResp.Gap.SubjectUniqueId, Is.EqualTo("empty-el"));

        // 5b. Launch element absent from snapshot -> Gap(Omitted), never FullClear.
        var missingSubject = new SubjectExclusion("host-doc", HostPlacement, "ghost-el");
        var missingResp = RunClearance(world, [[2, 0.5, 4], [2, 0.5, 6]], 1, 1, 0, missingSubject);
        Assert.That(missingResp.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(missingResp.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.Omitted));

        // 5c. Open (non-closed) shell launch element starting on its face -> Gap(Omitted), never FullClear.
        var openSubject = new SubjectExclusion("host-doc", HostPlacement, "duct-open");
        var openResp = RunClearance(world, [[2, 4, 0.5], [2, 2, 0.5]], 0.5, 0.5, 0, openSubject);
        Assert.That(openResp.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(openResp.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.Omitted));
        Assert.That(openResp.Gap.SubjectUniqueId, Is.EqualTo("duct-open"));

        // 5d. Malformed launch element -> UnsupportedQuestion.
        var badLaunch = new SubjectExclusion("host-doc", HostPlacement, "");
        var badResp = RunClearance(world, [[2, 0.5, 4], [2, 0.5, 6]], 1, 1, 0, badLaunch);
        Assert.That(badResp.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(badResp.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.UnsupportedQuestion));
    }

    [Test]
    public void ReflectedLinkLaunchElement_AndSweepRequestKind_HonorSameStartCapRule() {
        var world = BuildWorld(includeBeam: false, includeReflectedLink: true);
        var linkBeam = new SubjectExclusion("link-doc", new Placement("host-doc", "inst-reflected"), "beam-link");

        // Reflected beam occupies host x in [15, 16], y in [0, 4], z in [2, 3].
        // Clean outward exit from x=16 going +X -> FullClear.
        var cleanExit = RunClearance(world, [[16, 2, 2.5], [20, 2, 2.5]], 0.5, 0.5, 0.1, linkBeam);
        Assert.That(cleanExit.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(cleanExit.Clearance!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullClear));

        // Passing inward from x=15 through reflected beam to x=20 -> FullBlocked.
        var inwardBlocked = RunClearance(world, [[15, 2, 2.5], [20, 2, 2.5]], 0.5, 0.5, 0.1, linkBeam);
        Assert.That(inwardBlocked.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(inwardBlocked.Clearance!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullBlocked));
        Assert.That(inwardBlocked.Clearance.Obstructions!.Select(o => o.Subject), Contains.Item(linkBeam));

        // SweepRequest (kind: "sweep") uses the same rule.
        var regionBox = new Region("box", Box: [-4, -8, -4, 24, 12, 12]);
        var sweepResp = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, world.Snap,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Sweep,
                    Sweep: new SweepRequest(regionBox, [[16, 2, 2.5], [20, 2, 2.5]], 0.5, 0.5, 0.1, LaunchElement: linkBeam))),
            world.Chunks);
        Assert.That(sweepResp.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(sweepResp.Sweep!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullClear));
    }
}
