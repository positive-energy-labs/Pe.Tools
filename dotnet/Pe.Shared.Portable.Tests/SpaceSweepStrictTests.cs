using Newtonsoft.Json;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Space;
using Pe.Space;

namespace Pe.Shared.Portable.Tests;

/// <summary>
///     Portable engine proofs for strict unexempted sweeps (r-pin-launch-thin-smuggle) and honest
///     negative burial depth on enclosed runs (r-sweep-enclosed-zero-distance):
///     1) Free-air path clear of <c>duct-a</c> -&gt; FullClear.
///     2) Path starting on or inside <c>duct-a</c> -&gt; FullBlocked naming <c>duct-a</c>.
///     3) Root's thin-beam smuggle cases (c2-c6) -&gt; FullBlocked.
///     4) Unknown members (e.g. <c>launchElement</c>) on clearance/sweep/filter/question JSON -&gt; Gap(UnsupportedQuestion).
///     5) Fully enclosed runs report honest strictly-negative burial depth (never 0).
/// </summary>
[TestFixture]
public sealed class SpaceSweepStrictTests {
    private static readonly Placement HostPlacement = new("host-doc", null);
    private static readonly DocumentOpenFence OpenFence = new("inc-strict", "open-strict", 1);
    private static readonly DateTime FixedObservedAt = new(2026, 12, 17, 9, 0, 0, DateTimeKind.Utc);
    private static readonly double[] Identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    private static readonly Aabb WorldReach = new(-4, -8, -4, 16, 12, 12);
    private static readonly Aabb DuctABox = new(0, 0, 0, 12, 1, 1);
    private static readonly Aabb BeamBBox = new(5, -3, 2, 6, 4, 3);

    private static Triangle3[] BoxTris(Aabb b) {
        var p000 = new Vec3(b.MinX, b.MinY, b.MinZ);
        var p100 = new Vec3(b.MaxX, b.MinY, b.MinZ);
        var p010 = new Vec3(b.MinX, b.MaxY, b.MinZ);
        var p110 = new Vec3(b.MaxX, b.MaxY, b.MinZ);
        var p001 = new Vec3(b.MinX, b.MinY, b.MaxZ);
        var p101 = new Vec3(b.MaxX, b.MinY, b.MaxZ);
        var p011 = new Vec3(b.MinX, b.MaxY, b.MaxZ);
        var p111 = new Vec3(b.MaxX, b.MaxY, b.MaxZ);
        return [
            new Triangle3(p000, p010, p110, 0), new Triangle3(p000, p110, p100, 0),
            new Triangle3(p001, p101, p111, 0), new Triangle3(p001, p111, p011, 0),
            new Triangle3(p000, p100, p101, 0), new Triangle3(p000, p101, p001, 0),
            new Triangle3(p010, p011, p111, 0), new Triangle3(p010, p111, p110, 0),
            new Triangle3(p000, p001, p011, 0), new Triangle3(p000, p011, p010, 0),
            new Triangle3(p100, p110, p111, 0), new Triangle3(p100, p111, p101, 0)
        ];
    }

    private static (GeometryChunkRef Ref, byte[] Bytes) EncodeBox(long id, string uid, string category, Aabb box) {
        var tris = BoxTris(box);
        var row = new PrimRow(0, id, uid, category, PrimKind.Solid, box, tris.Length);
        var key = new ObservationKey("host-doc", uid, $"ver-{uid}", RepresentationKind.NativeMesh);
        var encoded = SpaceGeometryChunkCodec.Encode(key, category, [row], tris, GeometryCoordinatePrecision.Float64);
        return (encoded.Ref, encoded.Bytes);
    }

    private static (SpaceObservationSnapshot Snap, Dictionary<string, byte[]> Chunks) BuildWorld() {
        var duct = EncodeBox(100, "duct-a", "Ducts", DuctABox);
        var beam = EncodeBox(101, "beam-b", "Structural Framing", BeamBBox);
        var hostObs = new SourceObservation(
            HostPlacement, "host-doc",
            new(RevisionKind.Observed, 3, "v1", null, OpenFence, new("host-doc", "local", OpenFence, 3)),
            Identity, SceneSourceState.Loaded, "");
        var basis = new EvidenceBasis("host-doc", OpenFence, 3, [hostObs]);
        var searched = new SpaceSearch([WorldReach], SpaceDetail.Mesh,
            new SpaceCaptureRules([SourceKind.Host], [], [PrimKind.Solid, PrimKind.Mesh], [], [], true), []);
        var snap = new SpaceObservationSnapshot(1, "obs-strict", FixedObservedAt, "space-replay/1",
            SpatialEvidence.HostInternalFt, basis, [searched], [],
            [
                new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "host-doc", [
                    new PlacedElementRef(100, "duct-a", duct.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None, DuctABox, "Ducts"),
                    new PlacedElementRef(101, "beam-b", beam.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None, BeamBBox, "Structural Framing")
                ])
            ],
            [duct.Ref, beam.Ref]);
        var chunks = new Dictionary<string, byte[]>(StringComparer.OrdinalIgnoreCase) {
            [duct.Ref.Sha256] = duct.Bytes,
            [beam.Ref.Sha256] = beam.Bytes
        };
        return (snap, chunks);
    }

    private static SpaceReplayResponse RunClearance(
        (SpaceObservationSnapshot Snap, Dictionary<string, byte[]> Chunks) world,
        double[][] polyline,
        double widthFt,
        double heightFt,
        double clearanceFt
    ) => SpaceReplay.Execute(
        new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, world.Snap,
            new SpaceReplayQuestion(SpaceReplayQuestionKind.Clearance,
                Clearance: new SweepClearanceRequest(polyline, widthFt, heightFt, clearanceFt))),
        world.Chunks);

    [Test]
    public void FreeAirClearOfDuctA_Clears_WhileStartingOnOrInsideDuctA_Blocks() {
        var world = BuildWorld();

        // Free air clear of duct-a (z >= 1.2 with 0.1 clearance -> start at z=1.7 running +Z).
        var clear = RunClearance(world, [[2, 0.5, 1.7], [2, 0.5, 4]], 1, 1, 0.1);
        Assert.That(clear.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(clear.Clearance!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullClear));
        Assert.That(clear.Clearance.MinClearanceFt, Is.Null);
        Assert.That(clear.Clearance.Obstructions, Is.Empty);

        // Starting ON duct-a top face -> blocked naming duct-a.
        var onFace = RunClearance(world, [[2, 0.5, 1], [2, 0.5, 4]], 1, 1, 0.1);
        Assert.That(onFace.Clearance!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullBlocked));
        Assert.That(onFace.Clearance.Obstructions!.Select(o => o.Handle.UniqueId), Contains.Item("duct-a"));

        // Starting INSIDE duct-a -> blocked naming duct-a.
        var inside = RunClearance(world, [[2, 0.5, 0.5], [2, 0.5, 4]], 1, 1, 0);
        Assert.That(inside.Clearance!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullBlocked));
        Assert.That(inside.Clearance.Obstructions!.Select(o => o.Handle.UniqueId), Contains.Item("duct-a"));
    }

    [Test]
    public void ThinBeamSmuggleCases_AllRemainFullBlocked() {
        var world = BuildWorld();
        var cases = new (string Name, double[][] Poly, double W, double H, double C, string Blocker)[] {
            ("c2 beam-b top shallow 2x2", [[5.5, 0.5, 3], [9, 0.5, 3.5]], 2, 2, 0, "beam-b"),
            ("c3 beam-b top shallow c=0.1", [[5.5, 0.5, 3], [9, 0.5, 3.6]], 2, 2, 0.1, "beam-b"),
            ("c4 thin-beam 3x3 through 1ft thickness", [[5.05, 0.5, 3], [10, 0.5, 3.8]], 3, 3, 0, "beam-b"),
            ("c5 duct-a sideways shallow 2x2", [[2, 0.5, 1], [2, 4, 1.5]], 2, 2, 0, "duct-a"),
            ("c6 short seg0 then up", [[5.5, 0.5, 3], [6.3, 0.5, 3.1], [6.3, 0.5, 6]], 2, 2, 0, "beam-b")
        };

        foreach (var (name, poly, w, h, c, blocker) in cases) {
            var resp = RunClearance(world, poly, w, h, c);
            Assert.That(resp.Status, Is.EqualTo(SpaceReplayStatus.Answered), name);
            Assert.That(resp.Clearance!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullBlocked), name);
            Assert.That(resp.Clearance.Obstructions!.Select(o => o.Handle.UniqueId), Contains.Item(blocker), name);
            Assert.That(resp.Clearance.MinClearanceFt, Is.LessThan(0), name);
        }
    }

    [Test]
    public void UnknownJsonMembers_AcrossEveryRequestAndQuestionType_AreRefusedByRunnerWideSetting() {
        var world = BuildWorld();
        var settings = SpaceReplayProtocol.CreateJsonSettings();
        var snapJson = JsonConvert.SerializeObject(world.Snap, settings);
        var payloads = new (string Label, string QuestionJson, string BadMember)[] {
            ("clearance launchElement", """{"kind":"clearance","clearance":{"polyline":[[2,0.5,1.7],[2,0.5,4]],"widthFt":1,"heightFt":1,"clearanceFt":0,"launchElement":{"documentKey":"host-doc","placement":{"hostDocumentKey":"host-doc"},"subjectUniqueId":"duct-a"}}}""", "launchElement"),
            ("sweep launchElement", """{"kind":"sweep","sweep":{"region":{"kind":"box","box":[-4,-8,-4,16,12,12]},"polyline":[[2,0.5,1.7],[2,0.5,4]],"widthFt":1,"heightFt":1,"clearanceFt":0,"launchElement":{"documentKey":"host-doc","placement":{"hostDocumentKey":"host-doc"},"subjectUniqueId":"duct-a"}}}""", "launchElement"),
            ("filter unknown", """{"kind":"clearance","clearance":{"polyline":[[2,0.5,1.7],[2,0.5,4]],"widthFt":1,"heightFt":1,"clearanceFt":0,"filter":{"launchElement":"duct-a"}}}""", "launchElement"),
            ("question unknown", """{"kind":"clearance","launchElement":"duct-a","clearance":{"polyline":[[2,0.5,1.7],[2,0.5,4]],"widthFt":1,"heightFt":1,"clearanceFt":0}}""", "launchElement"),
            ("route unknown", """{"kind":"route","route":{"corridor":[-4,-8,-4,16,12,12],"from":{"point":[0,0,5],"direction":[1,0,0],"leadFt":1},"to":{"point":[10,0,5],"direction":[-1,0,0],"leadFt":1},"widthFt":1,"heightFt":1,"clearanceFt":0,"cellFt":0.5,"maxOptions":1,"smuggled":true}}""", "smuggled"),
            ("containment unknown", """{"kind":"containment","containment":{"point":[2,0.5,2],"extraFlag":1}}""", "extraFlag"),
            ("corridor unknown", """{"kind":"corridor","corridor":{"box":[0,0,0,2,2,2],"extraFlag":1}}""", "extraFlag"),
            ("census unknown", """{"kind":"census","census":{"box":[0,0,0,2,2,2],"extraFlag":1}}""", "extraFlag"),
            ("slice unknown", """{"kind":"slice","slice":{"region":{"kind":"box","box":[-4,-8,-4,16,12,12]},"z0":0,"z1":2,"extraFlag":1}}""", "extraFlag"),
            ("probe unknown", """{"kind":"probe","probe":{"region":{"kind":"box","box":[-4,-8,-4,16,12,12]},"at":[2,0.5,2],"extraFlag":1}}""", "extraFlag"),
            ("scene unknown", """{"kind":"scene","scene":{"focus":[],"contextPaddingFt":5,"contextRepresentation":"meshes","bounds":{"minX":0,"minY":0,"minZ":0,"maxX":2,"maxY":2,"maxZ":2},"extraFlag":1}}""", "extraFlag"),
        };

        foreach (var (label, qJson, badMember) in payloads) {
            // Direct deserialization with SpaceReplayProtocol settings refuses unknown members via MissingMemberHandling.Error.
            var ex = Assert.Throws<JsonSerializationException>(() =>
                JsonConvert.DeserializeObject<SpaceReplayQuestion>(qJson, settings), label);
            Assert.That(ex!.Message, Does.Contain(badMember), label);

            // Runner entrance (SpaceReplay.ExecuteJson) turns unknown members into a typed UnsupportedQuestion gap.
            var reqJson = $$"""{"schemaVersion":1,"snapshot":{{snapJson}},"question":{{qJson}}}""";
            var resp = SpaceReplay.ExecuteJson(reqJson, world.Chunks);
            Assert.That(resp.Status, Is.EqualTo(SpaceReplayStatus.Gap), label);
            Assert.That(resp.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.UnsupportedQuestion), label);
            Assert.That(resp.Gap.Reason, Does.Contain(badMember), label);
            Assert.That(resp.Provenance.ObservationId, Is.EqualTo(world.Snap.ObservationId), label);

            // Zero-evidence path also refuses unknown members instead of returning OutsideReach.
            var noEvJson = $$"""{"schemaVersion":1,"snapshot":null,"question":{{qJson}}}""";
            var noEv = SpaceReplay.ExecuteJson(noEvJson, new Dictionary<string, byte[]>());
            Assert.That(noEv.Status, Is.EqualTo(SpaceReplayStatus.Gap), $"{label} (no evidence)");
            Assert.That(noEv.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.UnsupportedQuestion), $"{label} (no evidence)");
            Assert.That(noEv.Gap.Reason, Does.Contain(badMember), $"{label} (no evidence)");
        }

        // Top-level unknown field on SpaceReplayRequest is also refused cleanly.
        var topLevelJson = "{\"schemaVersion\":1,\"snapshot\":" + snapJson + ",\"rogueTopLevel\":123,\"question\":{\"kind\":\"census\",\"census\":{\"box\":[0,0,0,2,2,2]}}}";
        var topLevelResp = SpaceReplay.ExecuteJson(topLevelJson, world.Chunks);
        Assert.That(topLevelResp.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(topLevelResp.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.UnsupportedQuestion));
        Assert.That(topLevelResp.Gap.Reason, Does.Contain("rogueTopLevel"));
    }

    [Test]
    public void EnclosedInSolid_ReportsHonestNegativeBurialDepth_NeverZero() {
        var world = BuildWorld();

        // Centered tiny needle inside beam-b [5..6, -3..4, 2..3]: centre (5.5, 0.5, 2.5) is 0.5 ft from nearest face.
        var centered = RunClearance(world, [[5.2, 0.5, 2.5], [5.8, 0.5, 2.5]], 0.01, 0.01, 0);
        Assert.That(centered.Clearance!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullBlocked));
        Assert.That(centered.Clearance.Segments.Single().SurfaceObservation, Is.EqualTo("enclosed-in-solid"));
        Assert.That(centered.Clearance.Segments.Single().MinGapFt, Is.EqualTo(-0.5).Within(1e-6));
        Assert.That(centered.Clearance.MinClearanceFt, Is.EqualTo(-0.5).Within(1e-6));
        Assert.That(centered.Clearance.Obstructions!.Single().DistanceFt, Is.EqualTo(-0.5).Within(1e-6));

        // Off-center needle inside beam-b: centre (5.2, 0.5, 2.5) is 0.2 ft from x=5 face.
        var offCenter = RunClearance(world, [[5.2, 0.0, 2.5], [5.2, 1.0, 2.5]], 0.01, 0.01, 0);
        Assert.That(offCenter.Clearance!.Segments.Single().SurfaceObservation, Is.EqualTo("enclosed-in-solid"));
        Assert.That(offCenter.Clearance.MinClearanceFt, Is.EqualTo(-0.2).Within(1e-6));

        // Enclosed box flush with beam-b's x=5 face (width 0.5, centre at x=5.25 -> 0.25 ft buried, never 0).
        var flushInside = RunClearance(world, [[5.25, 0.0, 2.5], [5.25, 1.0, 2.5]], 0.5, 0.5, 0);
        Assert.That(flushInside.Clearance!.Segments.Single().SurfaceObservation, Is.EqualTo("enclosed-in-solid"));
        Assert.That(flushInside.Clearance.MinClearanceFt, Is.EqualTo(-0.25).Within(1e-6));
        Assert.That(flushInside.Clearance.Obstructions!.Single().DistanceFt, Is.LessThan(0));
    }

    [Test]
    public void BuriedProfileWithClearanceReachingEnclosingFace_ReportsNegativeBurialDepth_NeverPositiveNear() {
        var world = BuildWorld();

        // r-sweep-buried-near-positive: 0.9x0.9 profile buried inside beam-b [5..6, -3..4, 2..3] with clearance=0.1.
        // Distance from profile boundary to beam-b's faces is +0.05 ft (< 0.1 clearance), so surface witness is NEAR (+0.05).
        // Inside-solid MUST win over NEAR, reporting HIT / enclosed-in-solid with honest negative burial depth (-0.5 ft).
        var buriedNear = RunClearance(world, [[5.5, 0.0, 2.5], [5.5, 1.0, 2.5]], 0.9, 0.9, 0.1);
        Assert.That(buriedNear.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(buriedNear.Clearance!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullBlocked));
        var seg = buriedNear.Clearance.Segments.Single();
        Assert.That(seg.Verdict, Is.EqualTo("HIT"), "Fully buried profile must be HIT, never NEAR.");
        Assert.That(seg.SurfaceObservation, Is.EqualTo("enclosed-in-solid"));
        Assert.That(seg.MinGapFt, Is.EqualTo(-0.5).Within(1e-6));
        Assert.That(buriedNear.Clearance.MinClearanceFt, Is.EqualTo(-0.5).Within(1e-6));
        var obs = buriedNear.Clearance.Obstructions!.Single();
        Assert.That(obs.Handle.UniqueId, Is.EqualTo("beam-b"));
        Assert.That(obs.Verdict, Is.EqualTo("HIT"));
        Assert.That(obs.SurfaceObservation, Is.EqualTo("enclosed-in-solid"));
        Assert.That(obs.DistanceFt, Is.EqualTo(-0.5).Within(1e-6));

        // Off-center buried 0.5x0.5 inside beam-b (centre at x=5.3, face gap 0.05 < clearance 0.2 -> buried -0.3 ft).
        var offCenterBuried = RunClearance(world, [[5.3, 0.0, 2.5], [5.3, 1.0, 2.5]], 0.5, 0.5, 0.2);
        Assert.That(offCenterBuried.Clearance!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullBlocked));
        Assert.That(offCenterBuried.Clearance.Segments.Single().Verdict, Is.EqualTo("HIT"));
        Assert.That(offCenterBuried.Clearance.Segments.Single().SurfaceObservation, Is.EqualTo("enclosed-in-solid"));
        Assert.That(offCenterBuried.Clearance.MinClearanceFt, Is.EqualTo(-0.3).Within(1e-6));
    }
}
