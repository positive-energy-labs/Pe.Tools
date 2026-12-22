using Newtonsoft.Json;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Space;
using Pe.Space;
using Pe.Space.Routing;
using static Pe.Shared.Portable.Tests.SpaceGeometryTests;

namespace Pe.Shared.Portable.Tests;

[TestFixture]
public sealed class SpaceIncrementalCoverageTests {
    private static readonly Placement HostPlacement = new("host-doc", null);
    private static readonly DocumentOpenFence OpenFence = new("inc-1", "open-1", 0);
    private static readonly DateTime T0 = new(2026, 12, 17, 8, 0, 0, DateTimeKind.Utc);
    private static readonly double[] IdentityMatrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

    private static DocumentBasisRef Basis(string key, long revision, DocumentOpenFence? fence = null, string? source = null) =>
        new(key, source ?? $"{key}:local", fence ?? OpenFence, revision);

    private static SourceObservation HostObs(long revision = 9, string worksets = "1,3", DocumentOpenFence? fence = null) {
        var basis = Basis("host-doc", revision, fence);
        return new(HostPlacement, "host-doc",
            new(RevisionKind.Observed, revision, "v1", null, basis.Fence, basis),
            IdentityMatrix, SceneSourceState.Loaded, worksets);
    }

    private static SourceObservation LinkObs(
        string linkUniqueId,
        double[] toHost,
        string docKey = "link-doc",
        long revision = 5,
        SceneSourceState state = SceneSourceState.Loaded,
        string worksets = "",
        DocumentOpenFence? fence = null,
        RevisionUnavailableReason? unavailableReason = null
    ) {
        var basis = Basis(docKey, revision, fence, $"{docKey}:link");
        var rev = state == SceneSourceState.Loaded
            ? new SourceRevision(RevisionKind.Observed, revision, "lv1", null, basis.Fence, basis)
            : new SourceRevision(RevisionKind.Unavailable, null, null, unavailableReason ?? RevisionUnavailableReason.SourceUnread, null, null);
        return new(new("host-doc", linkUniqueId), state == SceneSourceState.Loaded ? docKey : null, rev, toHost, state, worksets);
    }

    private static EncodedGeometryChunk EncodeSolidBox(
        string docKey,
        long elementId,
        string uniqueId,
        Aabb localBox,
        string versionGuid = "ver-1",
        string category = "Structural Framing",
        GeometryCoordinatePrecision precision = GeometryCoordinatePrecision.Float64
    ) {
        var tris = Box(new(localBox.MinX, localBox.MinY, localBox.MinZ), new(localBox.MaxX, localBox.MaxY, localBox.MaxZ), 0);
        var row = new PrimRow(0, elementId, uniqueId, category, PrimKind.Solid, localBox, tris.Length);
        var key = new ObservationKey(docKey, uniqueId, versionGuid, RepresentationKind.NativeMesh);
        return SpaceGeometryChunkCodec.Encode(key, category, [row], tris, precision);
    }

    private static (SpaceObservationSnapshot Snapshot, Dictionary<string, byte[]> Chunks) BuildSnapshot(
        string obsId,
        Aabb reach,
        IReadOnlyList<SourceObservation>? sources = null,
        IReadOnlyList<PlacedSourceSnapshot>? placedSources = null,
        IReadOnlyList<EncodedGeometryChunk>? encodedChunks = null,
        IReadOnlyList<Omission>? omissions = null,
        IReadOnlyList<CoverageGap>? coverage = null,
        long revision = 9,
        DocumentOpenFence? fence = null,
        DateTime? observedAt = null,
        IReadOnlyList<SpaceSearch>? searches = null,
        SpaceDetail detail = SpaceDetail.Mesh,
        SpaceCaptureRules? rulesOverride = null
    ) {
        var f = fence ?? OpenFence;
        var srcObs = sources ?? [HostObs(revision, fence: f)];
        var kinds = placedSources?.Select(s => s.Kind).Distinct().ToArray()
            ?? srcObs.Select(s => s.Placement.LinkUniqueId is null ? SourceKind.Host : SourceKind.RevitLink).Distinct().ToArray();
        var rules = rulesOverride ?? new SpaceCaptureRules(
            kinds,
            [],
            detail == SpaceDetail.MeshWithCurves ? [PrimKind.Solid, PrimKind.Mesh, PrimKind.Curve2D] : [PrimKind.Solid, PrimKind.Mesh],
            [],
            [],
            AcquisitionRequested: detail != SpaceDetail.Outline);
        var basis = new EvidenceBasis("host-doc", f, revision, srcObs);
        var boxes = searches ?? [new SpaceSearch([reach], detail, rules, omissions ?? [])];
        var pSources = placedSources ?? [new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "host-doc", [])];
        var chunkList = encodedChunks ?? [];
        var snapshot = new SpaceObservationSnapshot(
            SpaceReplayProtocol.SchemaVersion,
            obsId,
            observedAt ?? T0,
            SpaceReplayProtocol.DefaultRuleVersion,
            SpatialEvidence.HostInternalFt,
            basis,
            boxes,
            coverage ?? [],
            pSources,
            chunkList.Select(c => c.Ref).ToArray());
        var chunkBytes = chunkList.ToDictionary(c => c.Ref.Sha256, c => c.Bytes, StringComparer.OrdinalIgnoreCase);
        return (snapshot, chunkBytes);
    }


    [Test]
    public void AdjacentRegionsAAndBComposeAndAnswerAcrossUnionForRouteClearanceContainmentAndCorridor() {
        var reachA = new Aabb(0, 0, 0.5, 16, 20, 11.5);
        var reachB = new Aabb(16, 0, 0.5, 32, 20, 11.5);
        var spanningBox = new Aabb(0, 0, 0.5, 32, 20, 11.5);

        var obsA = EncodeSolidBox("host-doc", 101, "col-A", new Aabb(10, 8, 5, 12, 12, 11));
        var obsB = EncodeSolidBox("host-doc", 202, "col-B", new Aabb(20, 8, 5, 22, 12, 11));

        var (snapA, chunksA) = BuildSnapshot("obs-A", reachA,
            placedSources: [new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "host-doc", [
                new PlacedElementRef(101, "col-A", obsA.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None, new Aabb(10, 8, 5, 12, 12, 11))
            ])],
            encodedChunks: [obsA],
            observedAt: T0);

        var (snapB, chunksB) = BuildSnapshot("obs-B", reachB,
            placedSources: [new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "host-doc", [
                new PlacedElementRef(202, "col-B", obsB.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None, new Aabb(20, 8, 5, 22, 12, 11))
            ])],
            encodedChunks: [obsB],
            observedAt: T0.AddSeconds(5));

        var allChunks = chunksA.Concat(chunksB).ToDictionary(kv => kv.Key, kv => kv.Value, StringComparer.OrdinalIgnoreCase);

        var spanningRoute = new RouteRequest(
            [0, 0, 0.5, 32, 20, 11.5],
            new([2, 10, 6], [1, 0, 0], 1),
            new([30, 10, 6], [-1, 0, 0], 1),
            1, 1, 0.167, 0.5, 1);

        var onlyAGap = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, snapA, new SpaceReplayQuestion(SpaceReplayQuestionKind.Route, Route: spanningRoute)),
            allChunks);
        Assert.That(onlyAGap.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(onlyAGap.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.OutsideReach));

        var composedResult = SpaceReplay.Compose([snapA, snapB]);
        Assert.That(composedResult.Gap, Is.Null);
        var composed = composedResult.Snapshot!;
        Assert.That(composed.SearchedBoxes(), Has.Count.EqualTo(2));
        Assert.That(composed.SearchedBoxes().Select(b => b.Box), Is.EqualTo(new[] { reachA, reachB }));
        Assert.That(composed.Chunks, Has.Count.EqualTo(2));

        var routeResp = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, composed, new SpaceReplayQuestion(SpaceReplayQuestionKind.Route, Route: spanningRoute)),
            allChunks);
        Assert.That(routeResp.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(routeResp.Route!.Certified, Has.Count.EqualTo(1));
        Assert.That(routeResp.Route.Certified[0].Verdict, Is.EqualTo(RouteVerdict.Clear));

        var straightCheck = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, composed,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Route, Route: spanningRoute with { CheckPolyline = [[2, 10, 6], [30, 10, 6]] })),
            allChunks);
        Assert.That(straightCheck.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(straightCheck.Route!.Certified, Is.Empty);
        Assert.That(straightCheck.Route.Advisory.Single().Verdict, Is.EqualTo(RouteVerdict.Blocked));

        var viaAdditional = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, snapA,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Corridor, Corridor: new CorridorQueryRequest([0, 0, 0.5, 32, 20, 11.5])),
                AdditionalSnapshots: [snapB]),
            allChunks);
        Assert.That(viaAdditional.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(viaAdditional.Corridor!.Obstacles.Select(o => o.Handle.UniqueId), Is.EquivalentTo(new[] { "col-A", "col-B" }));

        var clearSweep = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, composed,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Clearance, Clearance: new SweepClearanceRequest([[2, 16, 6], [30, 16, 6]], 1, 1, 0.25))),
            allChunks);
        Assert.That(clearSweep.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(clearSweep.Clearance!.Segments.Single().Verdict, Is.EqualTo("CLEAR"));

        var hitSweep = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, composed,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Clearance, Clearance: new SweepClearanceRequest([[14, 10, 6], [24, 10, 6]], 1, 1, 0.25))),
            allChunks);
        Assert.That(hitSweep.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(hitSweep.Clearance!.Segments.Single().Verdict, Is.EqualTo("HIT"));
        Assert.That(hitSweep.Clearance.Segments.Single().Nearest!.UniqueId, Is.EqualTo("col-B"));

        var seamContainment = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, composed,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Containment, Containment: new PointContainmentRequest([16, 10, 6]))),
            allChunks);
        Assert.That(seamContainment.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(seamContainment.Containment!.Verdict, Is.EqualTo(PointContainmentVerdict.Outside));

        var insideB = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, composed,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Containment, Containment: new PointContainmentRequest([21, 10, 7]))),
            allChunks);
        Assert.That(insideB.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(insideB.Containment!.Verdict, Is.EqualTo(PointContainmentVerdict.Inside));
        Assert.That(insideB.Containment.ContainingSubject!.SubjectUniqueId, Is.EqualTo("col-B"));

        var settings = SpaceReplayProtocol.CreateJsonSettings();
        var singleJson = JsonConvert.SerializeObject(snapA, settings);
        Assert.That(singleJson, Does.Not.Contain("\"regions\""));
        Assert.That(singleJson, Does.Contain("\"searches\""));
        var composedJson = JsonConvert.SerializeObject(composed, settings);
        Assert.That(composedJson, Does.Contain("\"searches\""));
        var roundTripped = JsonConvert.DeserializeObject<SpaceObservationSnapshot>(composedJson, settings)!;
        Assert.That(roundTripped.SearchedBoxes(), Has.Count.EqualTo(2));
        var roundTrippedResp = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, roundTripped,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Corridor, Corridor: new CorridorQueryRequest([0, 0, 0.5, 32, 20, 11.5]))),
            allChunks);
        Assert.That(roundTrippedResp.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(roundTrippedResp.Corridor!.Obstacles, Has.Count.EqualTo(2));
    }

    [Test]
    public void LShapedUnionCoversInteriorCorridorAndRefusesExteriorBoundingBoxHull() {
        var legA = new Aabb(0, 0, 0, 16, 20, 10);
        var legB = new Aabb(16, 0, 0, 32, 10, 10);

        var (snapA, _) = BuildSnapshot("obs-L-A", legA);
        var (snapB, _) = BuildSnapshot("obs-L-B", legB);
        var composed = SpaceReplay.Compose([snapA, snapB]).Snapshot!;

        Assert.That(composed.SearchedBoxes().Select(b => b.Box), Is.EqualTo(new[] { legA, legB }));

        var insideL = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, composed,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Corridor, Corridor: new CorridorQueryRequest([2, 1, 1, 30, 9, 9]))),
            new Dictionary<string, byte[]>());
        Assert.That(insideL.Status, Is.EqualTo(SpaceReplayStatus.Answered));

        var outsideHull = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, composed,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Corridor, Corridor: new CorridorQueryRequest([2, 1, 1, 30, 15, 9]))),
            new Dictionary<string, byte[]>());
        Assert.That(outsideHull.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(outsideHull.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.OutsideReach));
        Assert.That(outsideHull.Gap.RegionGap, Is.EqualTo(RegionGap.OutsideReach));

        Assert.That(BoxCoverage.IsCovered([legA, legB], new Aabb(2, 1, 1, 30, 9, 9)), Is.True);
        Assert.That(BoxCoverage.IsCovered([legA, legB], new Aabb(16, 10, 1, 30, 15, 9)), Is.False);
    }


    [TestCase(0.05)]
    [TestCase(0.20)]
    public void RemovingThinStripBetweenOrInsideAAndBYieldsOutsideReachAcrossStripWhileSubRegionsRemainAnswered(double stripWidthFt) {
        var reachA = new Aabb(0, 0, 0.5, 16, 20, 11.5);
        var reachB = new Aabb(16, 0, 0.5, 32, 20, 11.5);
        SpaceObservationSnapshot ComposePieces(params Aabb[] pieces) => SpaceReplay.Compose(
            pieces.Select((piece, i) => BuildSnapshot($"obs-strip-{i}", piece).Snapshot).ToArray()).Snapshot!;

        var half = stripWidthFt * 0.5;
        var seamStrip = new Aabb(16.0 - half, 0, 0.5, 16.0 + half, 20, 11.5);
        var strippedSnapshot = ComposePieces(reachA with { MaxX = 16.0 - half }, reachB with { MinX = 16.0 + half });
        Assert.That(strippedSnapshot.SearchedBoxes(), Has.Count.EqualTo(2));
        var strippedBoxes = strippedSnapshot.SearchedBoxes().Select(b => b.Box).ToArray();
        Assert.That(BoxCoverage.IsCovered(strippedBoxes, seamStrip), Is.False);
        Assert.That(BoxCoverage.IsCovered(strippedBoxes, new Aabb(0, 0, 0.5, 32, 20, 11.5)), Is.False);

        var emptyChunks = new Dictionary<string, byte[]>();

        var crossingRoute = new RouteRequest(
            [0, 0, 0.5, 32, 20, 11.5],
            new([2, 10, 6], [1, 0, 0], 1),
            new([30, 10, 6], [-1, 0, 0], 1),
            1, 1, 0.167, 0.5, 1);
        var routeGap = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, strippedSnapshot, new SpaceReplayQuestion(SpaceReplayQuestionKind.Route, Route: crossingRoute)),
            emptyChunks);
        Assert.That(routeGap.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(routeGap.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.OutsideReach));
        Assert.That(routeGap.Gap.RegionGap, Is.EqualTo(RegionGap.OutsideReach));
        Assert.That(routeGap.Route, Is.Null);

        var sweepGap = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, strippedSnapshot,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Clearance, Clearance: new SweepClearanceRequest([[14, 10, 6], [18, 10, 6]], 1, 1, 0.25))),
            emptyChunks);
        Assert.That(sweepGap.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(sweepGap.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.OutsideReach));

        var stripPointGap = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, strippedSnapshot,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Containment, Containment: new PointContainmentRequest([16.0, 10, 6]))),
            emptyChunks);
        Assert.That(stripPointGap.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(stripPointGap.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.OutsideReach));

        var insideA = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, strippedSnapshot,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Clearance, Clearance: new SweepClearanceRequest([[2, 10, 6], [14, 10, 6]], 1, 1, 0.25))),
            emptyChunks);
        Assert.That(insideA.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(insideA.Clearance!.Segments.Single().Verdict, Is.EqualTo("CLEAR"));

        var insideB = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, strippedSnapshot,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Clearance, Clearance: new SweepClearanceRequest([[18, 10, 6], [30, 10, 6]], 1, 1, 0.25))),
            emptyChunks);
        Assert.That(insideB.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(insideB.Clearance!.Segments.Single().Verdict, Is.EqualTo("CLEAR"));

        var interiorSnapshot = ComposePieces(reachA with { MaxX = 8.0 - half }, reachA with { MinX = 8.0 + half }, reachB);
        Assert.That(interiorSnapshot.SearchedBoxes(), Has.Count.EqualTo(3));

        var acrossInteriorGap = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, interiorSnapshot,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Corridor, Corridor: new CorridorQueryRequest([4, 2, 1, 12, 18, 10]))),
            emptyChunks);
        Assert.That(acrossInteriorGap.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(acrossInteriorGap.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.OutsideReach));

        var rightOfStripPlusB = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, interiorSnapshot,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Clearance, Clearance: new SweepClearanceRequest([[10, 10, 6], [28, 10, 6]], 1, 1, 0.25))),
            emptyChunks);
        Assert.That(rightOfStripPlusB.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(rightOfStripPlusB.Clearance!.Segments.Single().Verdict, Is.EqualTo("CLEAR"));
    }


    [Test]
    public void SourceLocalChunkPlacedUnderTwoRigidTransformsMatchesFreshHostExtractionAndSurvivesLinkMove() {
        var localBox = new Aabb(0, 0, 4, 2, 6, 8);
        var sharedChunk = EncodeSolidBox("link-doc", 501, "beam-local", localBox, versionGuid: "link-v1");
        var originalBytesCopy = sharedChunk.Bytes.ToArray();

        var frame1 = new Frame3(new(6, 2, 0), Vec3.UnitX, Vec3.UnitY, Vec3.UnitZ);
        var frame2 = new Frame3(new(24, 10, 0), new(0, 1, 0), new(-1, 0, 0), Vec3.UnitZ);

        var link1 = LinkObs("inst-1", frame1.ToMatrix().ToArray());
        var link2 = LinkObs("inst-2", frame2.ToMatrix().ToArray());

        var reach = new Aabb(0, 0, 0, 32, 20, 12);
        var (reusedSnap, reusedChunks) = BuildSnapshot("obs-reused", reach,
            sources: [HostObs(), link1, link2],
            placedSources: [
                new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "host-doc", []),
                new PlacedSourceSnapshot(1, SourceKind.RevitLink, link1.Placement, "link-doc", [
                    new PlacedElementRef(501, "beam-local", sharedChunk.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None)
                ]),
                new PlacedSourceSnapshot(2, SourceKind.RevitLink, link2.Placement, "link-doc", [
                    new PlacedElementRef(501, "beam-local", sharedChunk.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None)
                ])
            ],
            encodedChunks: [sharedChunk]);

        Assert.That(reusedSnap.Chunks, Has.Count.EqualTo(1));
        Assert.That(reusedChunks, Has.Count.EqualTo(1));

        var freshHost1 = EncodeSolidBox("host-doc", 901, "fresh-1", new Aabb(6, 2, 4, 8, 8, 8));
        var freshHost2 = EncodeSolidBox("host-doc", 902, "fresh-2", new Aabb(18, 10, 4, 24, 12, 8));
        var (freshSnap, freshChunks) = BuildSnapshot("obs-fresh", reach,
            sources: [HostObs()],
            placedSources: [
                new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "host-doc", [
                    new PlacedElementRef(901, "fresh-1", freshHost1.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None),
                    new PlacedElementRef(902, "fresh-2", freshHost2.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None)
                ])
            ],
            encodedChunks: [freshHost1, freshHost2]);

        var corridorQ = new SpaceReplayQuestion(SpaceReplayQuestionKind.Corridor, Corridor: new CorridorQueryRequest([0, 0, 0, 32, 20, 12]));
        var reusedCorridor = SpaceReplay.Execute(new SpaceReplayRequest(1, reusedSnap, corridorQ), reusedChunks);
        var freshCorridor = SpaceReplay.Execute(new SpaceReplayRequest(1, freshSnap, corridorQ), freshChunks);
        Assert.That(reusedCorridor.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(freshCorridor.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(reusedCorridor.Corridor!.Obstacles.Select(o => o.Box).OrderBy(b => b.MinX).ToArray(),
            Is.EqualTo(freshCorridor.Corridor!.Obstacles.Select(o => o.Box).OrderBy(b => b.MinX).ToArray()));

        var sweepQ = new SpaceReplayQuestion(SpaceReplayQuestionKind.Clearance,
            Clearance: new SweepClearanceRequest([[8.75, 5.0, 6.0], [12.0, 5.0, 6.0], [21.0, 11.0, 6.0]], 1.0, 1.0, 1.0));
        var reusedSweep = SpaceReplay.Execute(new SpaceReplayRequest(1, reusedSnap, sweepQ), reusedChunks);
        var freshSweep = SpaceReplay.Execute(new SpaceReplayRequest(1, freshSnap, sweepQ), freshChunks);
        Assert.That(reusedSweep.Clearance!.Segments.Select(s => s.Verdict), Is.EqualTo(freshSweep.Clearance!.Segments.Select(s => s.Verdict)));
        Assert.That(reusedSweep.Clearance.Segments[0].Verdict, Is.EqualTo("NEAR"));
        Assert.That(reusedSweep.Clearance.Segments[0].MinGapFt!.Value, Is.EqualTo(0.75).Within(1e-6));
        Assert.That(reusedSweep.Clearance.Segments[0].MinGapFt!.Value, Is.EqualTo(freshSweep.Clearance.Segments[0].MinGapFt!.Value).Within(1e-9));
        Assert.That(reusedSweep.Clearance.Segments[1].Verdict, Is.EqualTo("HIT"));

        foreach (var pt in new[] { new double[] { 7, 5, 6 }, [21, 11, 6], [15, 15, 6] }) {
            var q = new SpaceReplayQuestion(SpaceReplayQuestionKind.Containment, Containment: new PointContainmentRequest(pt));
            var r1 = SpaceReplay.Execute(new SpaceReplayRequest(1, reusedSnap, q), reusedChunks);
            var r2 = SpaceReplay.Execute(new SpaceReplayRequest(1, freshSnap, q), freshChunks);
            Assert.That(r1.Containment!.Verdict, Is.EqualTo(r2.Containment!.Verdict));
        }

        var routeQ = new SpaceReplayQuestion(SpaceReplayQuestionKind.Route, Route: new RouteRequest(
            [0, 0, 0, 32, 20, 12],
            new([2, 11, 6], [1, 0, 0], 1),
            new([30, 11, 6], [-1, 0, 0], 1),
            1, 1, 0.25, 0.5, 1));
        var reusedRoute = SpaceReplay.Execute(new SpaceReplayRequest(1, reusedSnap, routeQ), reusedChunks);
        var freshRoute = SpaceReplay.Execute(new SpaceReplayRequest(1, freshSnap, routeQ), freshChunks);
        Assert.That(reusedRoute.Route!.Certified.Single().Polyline, Is.EqualTo(freshRoute.Route!.Certified.Single().Polyline));
        Assert.That(reusedRoute.Route.Certified.Single().LengthFt, Is.EqualTo(freshRoute.Route.Certified.Single().LengthFt).Within(1e-9));

        var movedFrame1 = new Frame3(new(6, 14, 0), Vec3.UnitX, Vec3.UnitY, Vec3.UnitZ);
        var movedLink1 = LinkObs("inst-1", movedFrame1.ToMatrix().ToArray(), revision: 5);
        var hostAfterMove = HostObs(revision: 10);
        var reusedBox = reusedSnap.SearchedBoxes().Single();
        var reusedRegion = new SearchedRegion(reusedSnap.Basis.HostDocumentKey, reusedSnap.Basis.Fence, reusedSnap.Basis.Revision,
            reusedBox.Box,
            new Resolved(reusedBox.Rules.Sources, reusedBox.Rules.Categories, reusedBox.Rules.Kinds, reusedBox.Rules.Layers,
                reusedBox.Rules.Exclusions, reusedBox.Box, [BoxCoverage.BoxCorners(reusedBox.Box)], reusedBox.Detail, reusedBox.Rules.AcquisitionRequested),
            reusedBox.Omissions, reusedSnap.Basis.Sources);
        var rebaseMove = reusedRegion.Rebase([], [hostAfterMove, movedLink1, link2], []);
        Assert.That(rebaseMove.Rebase.Kind, Is.EqualTo(RegionRebaseKind.Gap));
        Assert.That(rebaseMove.Region, Is.Null);

        var (movedSnap, movedChunks) = BuildSnapshot("obs-moved", reach,
            sources: [hostAfterMove, movedLink1, link2],
            placedSources: [
                new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "host-doc", []),
                new PlacedSourceSnapshot(1, SourceKind.RevitLink, movedLink1.Placement, "link-doc", [
                    new PlacedElementRef(501, "beam-local", sharedChunk.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None)
                ]),
                new PlacedSourceSnapshot(2, SourceKind.RevitLink, link2.Placement, "link-doc", [
                    new PlacedElementRef(501, "beam-local", sharedChunk.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None)
                ])
            ],
            encodedChunks: [sharedChunk],
            revision: 10);
        Assert.That(SpaceReplay.Compose([reusedSnap, movedSnap]).Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.IncompatibleRevision));

        Assert.That(sharedChunk.Bytes, Is.EqualTo(originalBytesCopy));
        var oldSpotNowClear = SpaceReplay.Execute(
            new SpaceReplayRequest(1, movedSnap, new SpaceReplayQuestion(SpaceReplayQuestionKind.Containment, Containment: new PointContainmentRequest([7, 5, 6]))),
            movedChunks);
        Assert.That(oldSpotNowClear.Containment!.Verdict, Is.EqualTo(PointContainmentVerdict.Outside));

        var newSpotNowInside = SpaceReplay.Execute(
            new SpaceReplayRequest(1, movedSnap, new SpaceReplayQuestion(SpaceReplayQuestionKind.Containment, Containment: new PointContainmentRequest([7, 16, 6]))),
            movedChunks);
        Assert.That(newSpotNowInside.Containment!.Verdict, Is.EqualTo(PointContainmentVerdict.Inside));
        Assert.That(newSpotNowInside.Containment.ContainingSubject!.Placement, Is.EqualTo(movedLink1.Placement));
    }


    [Test]
    public void SameUnsavedVersionGuidUnderDifferentOpeningFenceRevisionOrWorksetsNeverReusesStaleContent() {
        const string sameVersionGuid = "unsaved-version-guid-constant";
        var key = new ObservationKey("host-doc", "duct-42", sameVersionGuid, RepresentationKind.NativeMesh);
        var scopeRev9 = new SourceContentScope(Basis("host-doc", revision: 9, OpenFence), "1");
        var scopeRev10 = new SourceContentScope(Basis("host-doc", revision: 10, OpenFence), "1");
        var scopeRev11 = new SourceContentScope(Basis("host-doc", revision: 11, OpenFence), "1");
        var scopeReopened = new SourceContentScope(Basis("host-doc", revision: 9, new DocumentOpenFence("inc-1", "open-2", 0)), "1");
        var scopeNewEpoch = new SourceContentScope(Basis("host-doc", revision: 9, new DocumentOpenFence("inc-1", "open-1", 1)), "1");
        var scopeWorksets = new SourceContentScope(Basis("host-doc", revision: 9, OpenFence), "1,2");
        var invalidScope = new SourceContentScope(new DocumentBasisRef("", "", new DocumentOpenFence("", "", 0), 0), "");

        Assert.That(SourceContentScope.MatchesForReuse(scopeRev9, scopeRev9), Is.True);
        Assert.That(SourceContentScope.MatchesForReuse(scopeRev9, scopeRev10), Is.False);
        Assert.That(SourceContentScope.MatchesForReuse(scopeRev10, scopeRev11), Is.False);
        Assert.That(SourceContentScope.MatchesForReuse(scopeRev9, scopeReopened), Is.False);
        Assert.That(SourceContentScope.MatchesForReuse(scopeRev9, scopeNewEpoch), Is.False);
        Assert.That(SourceContentScope.MatchesForReuse(scopeRev9, scopeWorksets), Is.False);
        Assert.That(SourceContentScope.MatchesForReuse(invalidScope, invalidScope), Is.False);

        var staleChunk = EncodeSolidBox("host-doc", 42, "duct-42", new Aabb(0, 0, 0, 2, 2, 2), versionGuid: sameVersionGuid);
        var cache = new SourceGeometryCache<EncodedGeometryChunk>(8_000_000, c => Math.Max(1, c.Ref.TriangleCount));
        Assert.That(cache.Put(invalidScope, key, staleChunk), Is.False, "Invalid basis must never enter cache.");
        Assert.That(cache.Put(scopeRev9, key, staleChunk), Is.True);
        Assert.That(cache.TryGet(scopeRev9, key, out _), Is.True);
        Assert.That(cache.TryGet(scopeRev10, key, out _), Is.False, "Unsaved edit #1 must not hit rev 9 cache.");
        Assert.That(cache.TryGet(scopeRev11, key, out _), Is.False, "Unsaved edit #2 must not hit rev 9 cache.");
        Assert.That(cache.TryGet(scopeReopened, key, out _), Is.False, "Reopened document must not hit prior opening cache.");
        Assert.That(cache.TryGet(scopeNewEpoch, key, out _), Is.False, "Re-keyed fence epoch must not hit prior cache.");
        Assert.That(cache.TryGet(scopeWorksets, key, out _), Is.False, "Changed open worksets must not hit prior cache.");

        var (snapRev9, chunks9) = BuildSnapshot("obs-v9", new Aabb(0, 0, 0, 20, 20, 10), revision: 9);
        var rev9Box = snapRev9.SearchedBoxes().Single();
        var rev9Region = new SearchedRegion(snapRev9.Basis.HostDocumentKey, snapRev9.Basis.Fence, snapRev9.Basis.Revision,
            rev9Box.Box,
            new Resolved(rev9Box.Rules.Sources, rev9Box.Rules.Categories, rev9Box.Rules.Kinds, rev9Box.Rules.Layers,
                rev9Box.Rules.Exclusions, rev9Box.Box, [BoxCoverage.BoxCorners(rev9Box.Box)], rev9Box.Detail, rev9Box.Rules.AcquisitionRequested),
            rev9Box.Omissions, snapRev9.Basis.Sources);
        var reopenRebase = rev9Region.Rebase([], [HostObs(revision: 9, fence: scopeReopened.Basis.Fence)], []);
        Assert.That(reopenRebase.Rebase.Kind, Is.EqualTo(RegionRebaseKind.Gap));
        Assert.That(reopenRebase.Rebase.Gap, Is.EqualTo(RegionGap.OtherOpening));
        Assert.That(reopenRebase.Region, Is.Null);

        var opaqueEditRebase = rev9Region.Rebase([], [HostObs(revision: 11)], [
            new SourceChangeDelta(HostPlacement, new DocumentChangeSpan(Basis("host-doc", 9), Basis("host-doc", 11)), Complete: false, [], [], [], "unsaved rollback")
        ]);
        Assert.That(opaqueEditRebase.Rebase.Kind, Is.EqualTo(RegionRebaseKind.Gap));
        Assert.That(opaqueEditRebase.Rebase.Gap, Is.EqualTo(RegionGap.IncompleteInterval));
        Assert.That(opaqueEditRebase.Region, Is.Null);

        var (snapRev10, _) = BuildSnapshot("obs-v10", new Aabb(20, 0, 0, 40, 20, 10), revision: 10);
        var (snapReopened, _) = BuildSnapshot("obs-reopen", new Aabb(20, 0, 0, 40, 20, 10), revision: 9, fence: scopeReopened.Basis.Fence);
        var (snapWorksets, _) = BuildSnapshot("obs-ws", new Aabb(20, 0, 0, 40, 20, 10), sources: [HostObs(revision: 9, worksets: "1,2")]);
        Assert.That(SpaceReplay.Compose([snapRev9, snapRev10]).Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.IncompatibleRevision));
        Assert.That(SpaceReplay.Compose([snapRev9, snapReopened]).Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.OtherOpening));
        Assert.That(SpaceReplay.Compose([snapRev9, snapWorksets]).Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.IncompatibleRevision));

        var replayWrongFence = SpaceReplay.Execute(
            new SpaceReplayRequest(1, snapRev9,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Containment, Containment: new PointContainmentRequest([5, 5, 5])),
                ExpectedFence: scopeReopened.Basis.Fence),
            chunks9);
        Assert.That(replayWrongFence.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.OtherOpening));
    }


    private sealed record OrderedCandidate(int SourceIndex, long ElementId, Aabb Bounds, bool IsFocus = false);

    [Test]
    public void OrderCandidatesRanksFocusThenNearestContextWithDeterministicTieBreak() {
        var focusBox = new Aabb(10, 10, 0, 20, 20, 10);
        var focusIndex = new SceneFocusIndex([new Aabb(14, 14, 4, 16, 16, 6)]);

        var candidates = new[] {
            new OrderedCandidate(0, 600, new Aabb(90, 90, 0, 92, 92, 2)),
            new OrderedCandidate(0, 500, new Aabb(35, 15, 0, 37, 17, 2)),
            new OrderedCandidate(0, 400, new Aabb(22, 15, 0, 24, 17, 2)),
            new OrderedCandidate(0, 300, new Aabb(18, 18, 4, 19, 19, 6)),
            new OrderedCandidate(0, 200, new Aabb(15, 15, 4, 16, 16, 6)),
            new OrderedCandidate(0, 100, new Aabb(14, 14, 4, 16, 16, 6), IsFocus: true)
        };

        var ordered = IncrementalAcquisitionPlanner.OrderCandidates(
            candidates, focusIndex, focusBox, c => c.Bounds, c => c.IsFocus, c => c.SourceIndex, c => c.ElementId);
        Assert.That(ordered.Select(c => c.ElementId), Is.EqualTo(new long[] { 100, 200, 300, 400, 500, 600 }));

        var boundsOnly = IncrementalAcquisitionPlanner.OrderCandidates(
            candidates.Select(c => c with { IsFocus = false }).ToArray(),
            new SceneFocusIndex([]), focusBox, c => c.Bounds, c => c.IsFocus, c => c.SourceIndex, c => c.ElementId);
        Assert.That(boundsOnly.Select(c => c.ElementId), Is.EqualTo(new long[] { 100, 200, 300, 400, 500, 600 }));

        var tied = IncrementalAcquisitionPlanner.OrderCandidates(
            new[] { new OrderedCandidate(1, 7, focusBox), new OrderedCandidate(0, 9, focusBox), new OrderedCandidate(0, 8, focusBox) },
            null, null, c => c.Bounds, c => c.IsFocus, c => c.SourceIndex, c => c.ElementId);
        Assert.That(tied.Select(c => (c.SourceIndex, c.ElementId)), Is.EqualTo(new[] { (0, 8L), (0, 9L), (1, 7L) }));
    }

    [Test]
    public void SourceGeometryCacheKeepsExportedPrefixAcrossInterruptedResumeAndNeverHoldsFailedReads() {
        var hostScope = new SourceContentScope(Basis("host-doc", 9), "1");
        var linkScope = new SourceContentScope(Basis("link-doc", 5, source: "link-doc:link"), "");
        var cache = new SourceGeometryCache<EncodedGeometryChunk>(8_000_000, c => Math.Max(1, c.Ref.TriangleCount));
        var encodes = new List<string>();

        (SourceContentScope Scope, ObservationKey Key, Aabb Box, bool Failed) Element(SourceContentScope scope, string doc, long id, bool failed = false) =>
            (scope, new ObservationKey(doc, $"el-{id}", $"v-{id}", RepresentationKind.NativeMesh), new Aabb(id, 0, 0, id + 1, 1, 1), failed);
        string? Export((SourceContentScope Scope, ObservationKey Key, Aabb Box, bool Failed) e) {
            if (e.Failed) return null;
            if (cache.TryGet(e.Scope, e.Key, out var cached)) return cached.Ref.Sha256;
            encodes.Add(e.Key.UniqueId);
            var chunk = EncodeSolidBox(e.Key.SourceDocumentKey, (long)e.Box.MinX, e.Key.UniqueId, e.Box, e.Key.VersionGuid);
            Assert.That(cache.Put(e.Scope, e.Key, chunk), Is.True);
            return chunk.Ref.Sha256;
        }

        var elements = new[] {
            Element(hostScope, "host-doc", 1), Element(hostScope, "host-doc", 2), Element(hostScope, "host-doc", 3, failed: true),
            Element(hostScope, "host-doc", 4), Element(linkScope, "link-doc", 5)
        };

        var firstPass = elements.Take(2).Select(Export).ToArray();
        Assert.That(encodes, Is.EqualTo(new[] { "el-1", "el-2" }));

        var resumed = elements.Select(Export).ToArray();
        Assert.That(resumed.Take(2), Is.EqualTo(firstPass));
        Assert.That(encodes, Is.EqualTo(new[] { "el-1", "el-2", "el-4", "el-5" }), "No prefix chunk is re-encoded.");
        Assert.That(resumed[2], Is.Null);
        Assert.That(cache.Contains(hostScope, elements[2].Key), Is.False, "A failed read never enters the chunk cache.");

        Assert.That(Export(elements[4]), Is.EqualTo(resumed[4]));
        Assert.That(elements.Select(Export), Is.EqualTo(resumed));
        Assert.That(encodes, Has.Count.EqualTo(4));

        var invalid = new SourceContentScope(new DocumentBasisRef("", "", new DocumentOpenFence("", "", 0), 0), "");
        Assert.That(cache.Put(invalid, elements[0].Key, EncodeSolidBox("host-doc", 1, "el-1", elements[0].Box)), Is.False);
        Assert.That(cache.Put(hostScope, elements[0].Key, null!), Is.False);
        var rev10 = new SourceContentScope(Basis("host-doc", 10), "1");
        Assert.That(cache.Put(rev10, elements[0].Key, EncodeSolidBox("host-doc", 1, "el-1", elements[0].Box)), Is.True);
        Assert.That(cache.Contains(hostScope, elements[1].Key), Is.False, "Older revision chunks are pruned once the source advances.");
        Assert.That(cache.Contains(linkScope, elements[4].Key), Is.True, "Other sources are untouched.");
    }


    private static SpaceObservationSnapshot RuledSnapshot(
        string id,
        Aabb reach,
        string[] categories,
        string[] layers,
        SpaceDetail detail = SpaceDetail.Mesh
    ) {
        var (snap, _) = BuildSnapshot(id, reach, detail: detail,
            rulesOverride: new SpaceCaptureRules([SourceKind.Host], categories,
                detail == SpaceDetail.MeshWithCurves ? [PrimKind.Solid, PrimKind.Mesh, PrimKind.Curve2D] : [PrimKind.Solid, PrimKind.Mesh],
                layers, [], detail != SpaceDetail.Outline));
        return snap;
    }

    private static CoverageAsk AskBox(
        Aabb box,
        SpaceDetail detail = SpaceDetail.Mesh,
        string[]? categories = null,
        string[]? layers = null
    ) => new(
        new EvidenceBasis("host-doc", OpenFence, 9, [HostObs()]),
        box,
        detail,
        new SpaceCaptureRules(
            [SourceKind.Host],
            categories ?? [],
            detail == SpaceDetail.MeshWithCurves ? [PrimKind.Solid, PrimKind.Mesh, PrimKind.Curve2D] : [PrimKind.Solid, PrimKind.Mesh],
            layers ?? [],
            [],
            detail != SpaceDetail.Outline));

    [Test]
    public void DisjointCategoryAndLayerFilteredBoxes_NeverSatisfyUnrestrictedAsk() {
        var ducts = RuledSnapshot("A", new Aabb(0, 0, 0, 10, 10, 10), ["Ducts"], []);
        var pipes = RuledSnapshot("B", new Aabb(10, 0, 0, 20, 10, 10), ["Pipes"], []);
        var composed = SpaceReplay.Compose([ducts, pipes]).Snapshot!;
        Assert.That(composed.SearchedBoxes(), Has.Count.EqualTo(2));

        var unrestricted = SpaceCoverage.Cover(composed.Basis, composed.SearchedBoxes(), AskBox(new Aabb(1, 1, 1, 19, 9, 9)));
        Assert.That(unrestricted.IsCovered, Is.False);
        Assert.That(unrestricted.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.BroaderRules));

        var replayUnrestricted = SpaceReplay.Execute(
            new SpaceReplayRequest(1, composed, new SpaceReplayQuestion(SpaceReplayQuestionKind.Corridor, Corridor: new CorridorQueryRequest([1, 1, 1, 19, 9, 9]))),
            new Dictionary<string, byte[]>());
        Assert.That(replayUnrestricted.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(replayUnrestricted.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.BroaderRules));

        var ductsInsideA = SpaceCoverage.Cover(composed.Basis, composed.SearchedBoxes(), AskBox(new Aabb(1, 1, 1, 9, 9, 9), categories: ["Ducts"]));
        Assert.That(ductsInsideA.IsCovered, Is.True);
        var ductsSpanningB = SpaceCoverage.Cover(composed.Basis, composed.SearchedBoxes(), AskBox(new Aabb(1, 1, 1, 19, 9, 9), categories: ["Ducts"]));
        Assert.That(ductsSpanningB.IsCovered, Is.False);
        Assert.That(ductsSpanningB.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.OutsideReach));

        var l1 = RuledSnapshot("L1", new Aabb(0, 0, 0, 10, 10, 10), [], ["L1"]);
        var l2 = RuledSnapshot("L2", new Aabb(10, 0, 0, 20, 10, 10), [], ["L2"]);
        var composedLayers = SpaceReplay.Compose([l1, l2]).Snapshot!;
        var layerUnrestricted = SpaceCoverage.Cover(composedLayers.Basis, composedLayers.SearchedBoxes(), AskBox(new Aabb(1, 1, 1, 19, 9, 9)));
        Assert.That(layerUnrestricted.IsCovered, Is.False);
        Assert.That(layerUnrestricted.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.BroaderRules));
    }

    [Test]
    public void OutlineEvidenceNeverBlocksMeshAsk_WhileMeshAnswersOutline_AndEmptySearchedBoxesNeverCertify() {
        var box = new Aabb(0, 0, 0, 10, 10, 10);
        var solid = EncodeSolidBox("host-doc", 301, "col-1", new Aabb(2, 2, 2, 3, 3, 3));
        var (outlineSnap, _) = BuildSnapshot("outline-1", box,
            placedSources: [new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "host-doc", [
                new PlacedElementRef(301, "col-1", null, AcquisitionOutcome.Approximate, AcquisitionReason.Unsupported, new Aabb(2, 2, 2, 3, 3, 3), "Structural Columns")
            ])],
            omissions: [new Omission(HostPlacement, "col-1", CoverageReason.Approximate, new Aabb(2, 2, 2, 3, 3, 3))],
            coverage: [new CoverageGap(HostPlacement, "col-1", CoverageReason.Approximate, 1)],
            detail: SpaceDetail.Outline);
        var (meshSnap, meshChunks) = BuildSnapshot("mesh-1", box,
            placedSources: [new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "host-doc", [
                new PlacedElementRef(301, "col-1", solid.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None, new Aabb(2, 2, 2, 3, 3, 3), "Structural Columns")
            ])],
            encodedChunks: [solid],
            detail: SpaceDetail.Mesh);

        var composed = SpaceReplay.Compose([outlineSnap, meshSnap]).Snapshot!;
        Assert.That(composed.SearchedBoxes(), Has.Count.EqualTo(2));
        var meshCover = SpaceCoverage.Cover(composed.Basis, composed.SearchedBoxes(), AskBox(new Aabb(1, 1, 1, 9, 9, 9), SpaceDetail.Mesh));
        Assert.That(meshCover.IsCovered, Is.True);
        Assert.That(meshCover.Covered!.Contributing.Select(b => b.Detail), Is.EqualTo(new[] { SpaceDetail.Mesh }));

        var meshReplay = SpaceReplay.Execute(
            new SpaceReplayRequest(1, composed, new SpaceReplayQuestion(SpaceReplayQuestionKind.Corridor, Corridor: new CorridorQueryRequest([1, 1, 1, 9, 9, 9]))),
            meshChunks);
        Assert.That(meshReplay.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(meshReplay.Corridor!.Obstacles.Single().Handle.UniqueId, Is.EqualTo("col-1"));

        var outlineCannotAnswerMesh = SpaceCoverage.Cover(outlineSnap.Basis, outlineSnap.SearchedBoxes(), AskBox(new Aabb(1, 1, 1, 9, 9, 9), SpaceDetail.Mesh));
        Assert.That(outlineCannotAnswerMesh.IsCovered, Is.False);
        Assert.That(outlineCannotAnswerMesh.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.BroaderRules));

        var meshAnswersOutline = SpaceCoverage.Cover(meshSnap.Basis, meshSnap.SearchedBoxes(), AskBox(new Aabb(1, 1, 1, 9, 9, 9), SpaceDetail.Outline));
        Assert.That(meshAnswersOutline.IsCovered, Is.True);

        var (curvesSnap, _) = BuildSnapshot("curves-1", box, detail: SpaceDetail.MeshWithCurves);
        Assert.That(SpaceCoverage.Cover(curvesSnap.Basis, curvesSnap.SearchedBoxes(), AskBox(new Aabb(1, 1, 1, 9, 9, 9), SpaceDetail.Mesh)).IsCovered, Is.True);
        Assert.That(SpaceCoverage.Cover(curvesSnap.Basis, curvesSnap.SearchedBoxes(), AskBox(new Aabb(1, 1, 1, 9, 9, 9), SpaceDetail.Outline)).IsCovered, Is.True);
        var meshCannotAnswerCurves = SpaceCoverage.Cover(meshSnap.Basis, meshSnap.SearchedBoxes(), AskBox(new Aabb(1, 1, 1, 9, 9, 9), SpaceDetail.MeshWithCurves));
        Assert.That(meshCannotAnswerCurves.IsCovered, Is.False);
        Assert.That(meshCannotAnswerCurves.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.BroaderRules));

        var (focusOnlySnap, _) = BuildSnapshot("focus-only-1", box, searches: []);
        var emptyCover = SpaceCoverage.Cover(focusOnlySnap.Basis, focusOnlySnap.SearchedBoxes(), AskBox(new Aabb(1, 1, 1, 9, 9, 9), SpaceDetail.Outline));
        Assert.That(emptyCover.IsCovered, Is.False);
        Assert.That(emptyCover.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.OutsideReach));
        Assert.That(emptyCover.Gap.NeededBox, Is.EqualTo(new Aabb(1, 1, 1, 9, 9, 9)));
    }

    [Test]
    public void DisjointRuns_NeverPublishHullAsSearchedCoverageInComposerOrSceneProjector() {
        var boxA = new Aabb(0, 0, 0, 10, 10, 10);
        var boxB = new Aabb(20, 0, 0, 30, 10, 10);
        var solidA = EncodeSolidBox("host-doc", 401, "run-a", new Aabb(2, 2, 2, 4, 4, 4));
        var solidB = EncodeSolidBox("host-doc", 402, "run-b", new Aabb(22, 2, 2, 24, 4, 4));

        var (snapA, chunksA) = BuildSnapshot("disjoint-A", boxA,
            placedSources: [new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "host-doc", [
                new PlacedElementRef(401, "run-a", solidA.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None, new Aabb(2, 2, 2, 4, 4, 4), "Ducts")
            ])],
            encodedChunks: [solidA]);
        var (snapB, chunksB) = BuildSnapshot("disjoint-B", boxB,
            placedSources: [new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "host-doc", [
                new PlacedElementRef(402, "run-b", solidB.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None, new Aabb(22, 2, 2, 24, 4, 4), "Ducts")
            ])],
            encodedChunks: [solidB]);

        var composed = SpaceReplay.Compose([snapA, snapB]).Snapshot!;
        Assert.That(composed.SearchedBoxes().Select(b => b.Box), Is.EqualTo(new[] { boxA, boxB }));

        var allChunks = chunksA.Concat(chunksB).ToDictionary(kv => kv.Key, kv => kv.Value, StringComparer.OrdinalIgnoreCase);
        var gapResp = SpaceReplay.Execute(
            new SpaceReplayRequest(1, composed,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Corridor, Corridor: new CorridorQueryRequest([12, 2, 2, 18, 8, 8]))),
            allChunks);
        Assert.That(gapResp.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(gapResp.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.OutsideReach));

        var sceneAcrossGap = SpaceReplay.Execute(
            new SpaceReplayRequest(
                SpaceReplayProtocol.SchemaVersion,
                snapA,
                new SpaceReplayQuestion(
                    SpaceReplayQuestionKind.Scene,
                    Scene: new SceneReplayRequest([], 5, SceneContextRepresentation.Meshes, MaxTriangles: 100_000, Bounds: new Aabb(0, 0, 0, 30, 10, 10))),
                AdditionalSnapshots: [snapB]),
            allChunks);
        Assert.That(sceneAcrossGap.Status, Is.EqualTo(SpaceReplayStatus.Gap),
            "Scene projection through SpaceCoverage.Cover must refuse unsearched gaps between disjoint captures.");
        Assert.That(sceneAcrossGap.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.OutsideReach));
        Assert.That(sceneAcrossGap.Gap.NeededBox, Is.EqualTo(new Aabb(0, 0, 0, 30, 10, 10)));

        var sceneInsideA = SpaceReplay.Execute(
            new SpaceReplayRequest(
                SpaceReplayProtocol.SchemaVersion,
                snapA,
                new SpaceReplayQuestion(
                    SpaceReplayQuestionKind.Scene,
                    Scene: new SceneReplayRequest([], 5, SceneContextRepresentation.Meshes, MaxTriangles: 100_000, Bounds: new Aabb(0, 0, 0, 10, 10, 10))),
                AdditionalSnapshots: [snapB]),
            allChunks);
        Assert.That(sceneInsideA.Status, Is.EqualTo(SpaceReplayStatus.Answered));
    }


    [Test]
    public void UnloadedNestedAndOverlappingOmissionsStayVisibleAcrossComposedRegionsAndNeverCertifyClear() {
        var reachA = new Aabb(0, 0, 0.5, 16, 20, 11.5);
        var reachB = new Aabb(16, 0, 0.5, 32, 20, 11.5);
        var emptyChunks = new Dictionary<string, byte[]>();

        var unloadedLink = LinkObs("link-unloaded", IdentityMatrix, state: SceneSourceState.Unloaded);
        var unreadOmission = new Omission(unloadedLink.Placement, null, CoverageReason.SourceUnread, null);
        var unreadCov = new CoverageGap(unloadedLink.Placement, null, CoverageReason.SourceUnread, 1);

        var (unloadedA, _) = BuildSnapshot("u-A", reachA,
            sources: [HostObs(), unloadedLink],
            placedSources: [
                new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "host-doc", []),
                new PlacedSourceSnapshot(1, SourceKind.RevitLink, unloadedLink.Placement, null, [])
            ],
            omissions: [unreadOmission],
            coverage: [unreadCov]);
        var (unloadedB, _) = BuildSnapshot("u-B", reachB,
            sources: [HostObs(), unloadedLink],
            placedSources: [
                new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "host-doc", []),
                new PlacedSourceSnapshot(1, SourceKind.RevitLink, unloadedLink.Placement, null, [])
            ],
            omissions: [unreadOmission],
            coverage: [unreadCov]);

        var composedUnloaded = SpaceReplay.Compose([unloadedA, unloadedB]).Snapshot!;
        var sweepUnloaded = SpaceReplay.Execute(
            new SpaceReplayRequest(1, composedUnloaded,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Clearance, Clearance: new SweepClearanceRequest([[2, 10, 6], [30, 10, 6]], 1, 1, 0.25))),
            emptyChunks);
        Assert.That(sweepUnloaded.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(sweepUnloaded.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.UnloadedSource));
        Assert.That(sweepUnloaded.Gap.Placement, Is.EqualTo(unloadedLink.Placement));

        var nestedLink = LinkObs("link-parent/nested-child", IdentityMatrix, state: SceneSourceState.Unavailable,
            unavailableReason: RevisionUnavailableReason.Nested);
        var (nestedSnap, _) = BuildSnapshot("nested-1", reachA,
            sources: [HostObs(), nestedLink],
            placedSources: [
                new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "host-doc", []),
                new PlacedSourceSnapshot(1, SourceKind.RevitLink, nestedLink.Placement, null, [])
            ],
            omissions: [new Omission(nestedLink.Placement, null, CoverageReason.Nested, null)],
            coverage: [new CoverageGap(nestedLink.Placement, null, CoverageReason.Nested, 1)]);
        var nestedResp = SpaceReplay.Execute(
            new SpaceReplayRequest(1, nestedSnap,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Containment, Containment: new PointContainmentRequest([5, 5, 5]))),
            emptyChunks);
        Assert.That(nestedResp.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(nestedResp.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.UnloadedSource));

        var failedBox = new Aabb(1, 1, 1, 3, 3, 3);
        var (omittedA, _) = BuildSnapshot("om-A", reachA,
            placedSources: [new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "host-doc", [
                new PlacedElementRef(888, "bad-geom", null, AcquisitionOutcome.Failed, AcquisitionReason.GeometryRead, failedBox)
            ])],
            omissions: [new Omission(HostPlacement, "bad-geom", CoverageReason.FailedGeometry, failedBox)],
            coverage: [new CoverageGap(HostPlacement, "bad-geom", CoverageReason.FailedGeometry, 1)]);
        var (cleanB, _) = BuildSnapshot("om-B", reachB);
        var composedOmitted = SpaceReplay.Compose([omittedA, cleanB]).Snapshot!;

        var overlappingOmission = SpaceReplay.Execute(
            new SpaceReplayRequest(1, composedOmitted,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Corridor, Corridor: new CorridorQueryRequest([0.5, 0.5, 0.5, 25, 10, 8]))),
            emptyChunks);
        Assert.That(overlappingOmission.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(overlappingOmission.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.Omitted));

        var strictlyInCleanB = SpaceReplay.Execute(
            new SpaceReplayRequest(1, composedOmitted,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Clearance, Clearance: new SweepClearanceRequest([[20, 10, 6], [28, 10, 6]], 1, 1, 0.25))),
            emptyChunks);
        Assert.That(strictlyInCleanB.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(strictlyInCleanB.Clearance!.Segments.Single().Verdict, Is.EqualTo("CLEAR"));

        var (partialA, _) = BuildSnapshot("part-A", reachA,
            omissions: [new Omission(HostPlacement, "partial-el", CoverageReason.PartialGeometry, failedBox)]);
        var composedPartial = SpaceReplay.Compose([partialA, cleanB]).Snapshot!;
        var partialBlockedInB = SpaceReplay.Execute(
            new SpaceReplayRequest(1, composedPartial,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Clearance, Clearance: new SweepClearanceRequest([[20, 10, 6], [28, 10, 6]], 1, 1, 0.25))),
            emptyChunks);
        Assert.That(partialBlockedInB.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(partialBlockedInB.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.Omitted));
    }
}
