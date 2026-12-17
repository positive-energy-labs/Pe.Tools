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
        IReadOnlyList<SearchedRegion>? regions = null
    ) {
        var f = fence ?? OpenFence;
        var srcObs = sources ?? [HostObs(revision, fence: f)];
        var kinds = placedSources?.Select(s => s.Kind).Distinct().ToArray()
            ?? srcObs.Select(s => s.Placement.LinkUniqueId is null ? SourceKind.Host : SourceKind.RevitLink).Distinct().ToArray();
        var rules = new Resolved(
            kinds,
            [],
            [PrimKind.Solid, PrimKind.Mesh],
            [],
            [],
            reach,
            [BoxCoverage.BoxCorners(reach)],
            "native-mesh",
            AcquisitionRequested: true);
        var region = new SearchedRegion("host-doc", f, revision, reach, rules, omissions ?? [], srcObs);
        var pSources = placedSources ?? [new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "host-doc", [])];
        var chunkList = encodedChunks ?? [];
        var snapshot = new SpaceObservationSnapshot(
            SpaceReplayProtocol.SchemaVersion,
            obsId,
            observedAt ?? T0,
            SpaceReplayProtocol.DefaultRuleVersion,
            SpatialEvidence.HostInternalFt,
            region,
            coverage ?? [],
            pSources,
            chunkList.Select(c => c.Ref).ToArray(),
            regions);
        var chunkBytes = chunkList.ToDictionary(c => c.Ref.Sha256, c => c.Bytes, StringComparer.OrdinalIgnoreCase);
        return (snapshot, chunkBytes);
    }

    // -------------------------------------------------------------------------
    // Proof 1: Acquire adjacent A and B -> query spanning A ∪ B succeeds
    //          (route, clearance, containment, corridor) + L-shape hull rejection
    // -------------------------------------------------------------------------

    [Test]
    public void AdjacentRegionsAAndBComposeAndAnswerAcrossUnionForRouteClearanceContainmentAndCorridor() {
        var reachA = new Aabb(0, 0, 0.5, 16, 20, 11.5);
        var reachB = new Aabb(16, 0, 0.5, 32, 20, 11.5);
        var spanningBox = new Aabb(0, 0, 0.5, 32, 20, 11.5);

        // Obstacle in A at X=[10..12], Y=[8..12], Z=[5..11]; obstacle in B at X=[20..22], Y=[8..12], Z=[5..11].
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

        // Neither A nor B alone covers the spanning corridor.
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

        // Composing compatible A + B produces a multi-region snapshot with both exact constituent regions.
        var composedResult = SpaceReplay.Compose([snapA, snapB]);
        Assert.That(composedResult.Gap, Is.Null);
        var composed = composedResult.Snapshot!;
        Assert.That(composed.Regions, Has.Count.EqualTo(2));
        Assert.That(composed.Region.Reach, Is.EqualTo(spanningBox));
        Assert.That(composed.Chunks, Has.Count.EqualTo(2));

        // 1a. Route spanning A ∪ B certifies a detour around BOTH obstacles, and straight line blocks on col-A.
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

        // 1b. AdditionalSnapshots on SpaceReplayRequest composes A + B automatically on Execute.
        var viaAdditional = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, snapA,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Corridor, Corridor: new CorridorQueryRequest([0, 0, 0.5, 32, 20, 11.5])),
                AdditionalSnapshots: [snapB]),
            allChunks);
        Assert.That(viaAdditional.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(viaAdditional.Corridor!.Obstacles.Select(o => o.Handle.UniqueId), Is.EquivalentTo(new[] { "col-A", "col-B" }));

        // 1c. Sweep clearance spanning A ∪ B: clear aisle at Y=16 -> CLEAR; colliding aisle at Y=10 -> HIT.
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

        // 1d. Point containment on A, on shared seam X=16, and inside col-B.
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

        // 1e. Wire backward compatibility: single-region JSON omits "regions", multi-region JSON round-trips cleanly.
        var settings = SpaceReplayProtocol.CreateJsonSettings();
        var singleJson = JsonConvert.SerializeObject(snapA, settings);
        Assert.That(singleJson, Does.Not.Contain("\"regions\""));
        var composedJson = JsonConvert.SerializeObject(composed, settings);
        Assert.That(composedJson, Does.Contain("\"regions\""));
        var roundTripped = JsonConvert.DeserializeObject<SpaceObservationSnapshot>(composedJson, settings)!;
        Assert.That(roundTripped.Regions, Has.Count.EqualTo(2));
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

        // Bounding hull is [0..32, 0..20], but [16..32, 10..20] was NEVER searched!
        Assert.That(composed.Region.Reach, Is.EqualTo(new Aabb(0, 0, 0, 32, 20, 10)));
        Assert.That(composed.Region.Rules.CoversBox(composed.Region.Reach), Is.False,
            "Summary Region must never falsely witness an unsearched bounding-box hull.");

        // Query strictly inside the L-shaped union (Y in [1..9], spanning X=[2..30]) succeeds.
        var insideL = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, composed,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Corridor, Corridor: new CorridorQueryRequest([2, 1, 1, 30, 9, 9]))),
            new Dictionary<string, byte[]>());
        Assert.That(insideL.Status, Is.EqualTo(SpaceReplayStatus.Answered));

        // Query poking into the missing quadrant [16..32, 10..20] MUST return OutsideReach, never CLEAR!
        var outsideHull = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, composed,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Corridor, Corridor: new CorridorQueryRequest([2, 1, 1, 30, 15, 9]))),
            new Dictionary<string, byte[]>());
        Assert.That(outsideHull.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(outsideHull.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.OutsideReach));
        Assert.That(outsideHull.Gap.RegionGap, Is.EqualTo(RegionGap.OutsideReach));

        var uncovered = BoxCoverage.UncoveredBoxes([legA, legB], new Aabb(2, 1, 1, 30, 15, 9));
        Assert.That(uncovered, Is.EqualTo(new[] { new Aabb(16, 10, 1, 30, 15, 9) }));
    }

    // -------------------------------------------------------------------------
    // Proof 2: Remove a thin strip from A ∪ B -> crossing query yields OutsideReach
    //          (never CLEAR), while queries strictly inside A or B still succeed
    // -------------------------------------------------------------------------

    [TestCase(0.05)]
    [TestCase(0.20)]
    public void RemovingThinStripBetweenOrInsideAAndBYieldsOutsideReachAcrossStripWhileSubRegionsRemainAnswered(double stripWidthFt) {
        var reachA = new Aabb(0, 0, 0.5, 16, 20, 11.5);
        var reachB = new Aabb(16, 0, 0.5, 32, 20, 11.5);
        var (snapA, _) = BuildSnapshot("obs-strip-A", reachA);
        var (snapB, _) = BuildSnapshot("obs-strip-B", reachB);
        var composed = SpaceReplay.Compose([snapA, snapB]).Snapshot!;

        // 2a. Remove a thin strip centered right at the A|B boundary X = 16.
        var half = stripWidthFt * 0.5;
        var seamStrip = new Aabb(16.0 - half, 0, 0.5, 16.0 + half, 20, 11.5);
        var strippedRegions = composed.Regions!.Subtract(seamStrip);
        Assert.That(strippedRegions, Has.Count.EqualTo(2));

        var uncovered = BoxCoverage.UncoveredBoxes(strippedRegions.Select(r => r.Reach).ToArray(), new Aabb(0, 0, 0.5, 32, 20, 11.5));
        Assert.That(uncovered, Is.EqualTo(new[] { seamStrip }));

        var strippedSnapshot = composed with {
            Region = composed.Region with {
                Rules = composed.Region.Rules with {
                    Reach = strippedRegions.Select(r => (IReadOnlyList<double>)BoxCoverage.BoxCorners(r.Reach)).ToArray()
                }
            },
            Regions = strippedRegions
        };

        var emptyChunks = new Dictionary<string, byte[]>();

        // Route crossing the thin strip MUST return OutsideReach, NEVER CLEAR.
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

        // Sweep clearance crossing the thin strip MUST return OutsideReach, NEVER CLEAR.
        var sweepGap = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, strippedSnapshot,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Clearance, Clearance: new SweepClearanceRequest([[14, 10, 6], [18, 10, 6]], 1, 1, 0.25))),
            emptyChunks);
        Assert.That(sweepGap.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(sweepGap.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.OutsideReach));

        // Point containment right inside the removed strip MUST return OutsideReach.
        var stripPointGap = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, strippedSnapshot,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Containment, Containment: new PointContainmentRequest([16.0, 10, 6]))),
            emptyChunks);
        Assert.That(stripPointGap.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(stripPointGap.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.OutsideReach));

        // Query staying strictly inside A' ([2..14]) STILL succeeds as CLEAR!
        var insideA = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, strippedSnapshot,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Clearance, Clearance: new SweepClearanceRequest([[2, 10, 6], [14, 10, 6]], 1, 1, 0.25))),
            emptyChunks);
        Assert.That(insideA.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(insideA.Clearance!.Segments.Single().Verdict, Is.EqualTo("CLEAR"));

        // Query staying strictly inside B' ([18..30]) STILL succeeds as CLEAR!
        var insideB = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, strippedSnapshot,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Clearance, Clearance: new SweepClearanceRequest([[18, 10, 6], [30, 10, 6]], 1, 1, 0.25))),
            emptyChunks);
        Assert.That(insideB.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(insideB.Clearance!.Segments.Single().Verdict, Is.EqualTo("CLEAR"));

        // 2b. Remove a thin strip strictly INSIDE A (at X = 8): splits A into [0..8-half] and [8+half..16],
        //     while right-of-strip + B ([8+half..32]) STILL merges seamlessly across X = 16!
        var interiorStrip = new Aabb(8.0 - half, 0, 0.5, 8.0 + half, 20, 11.5);
        var interiorSplit = composed.Regions!.Subtract(interiorStrip);
        Assert.That(interiorSplit, Has.Count.EqualTo(3));

        var interiorSnapshot = composed with {
            Region = composed.Region with {
                Rules = composed.Region.Rules with {
                    Reach = interiorSplit.Select(r => (IReadOnlyList<double>)BoxCoverage.BoxCorners(r.Reach)).ToArray()
                }
            },
            Regions = interiorSplit
        };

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

    // -------------------------------------------------------------------------
    // Proof 3: Source-local placement reuse equivalence across rigid transforms
    //          and moved links (single PESG chunk bytes reused without corruption)
    // -------------------------------------------------------------------------

    [Test]
    public void SourceLocalChunkPlacedUnderTwoRigidTransformsMatchesFreshHostExtractionAndSurvivesLinkMove() {
        // Local beam [0..2, 0..6, 4..8] in link-doc.
        var localBox = new Aabb(0, 0, 4, 2, 6, 8);
        var sharedChunk = EncodeSolidBox("link-doc", 501, "beam-local", localBox, versionGuid: "link-v1");
        var originalBytesCopy = sharedChunk.Bytes.ToArray();

        // Placement 1: translated by (6, 2, 0), no rotation -> host box [6..8, 2..8, 4..8].
        var frame1 = new Frame3(new(6, 2, 0), Vec3.UnitX, Vec3.UnitY, Vec3.UnitZ);
        // Placement 2: rotated +90° around Z (+X -> +Y, +Y -> -X) and translated to (24, 10, 0) -> host box [18..24, 10..12, 4..8].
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

        // Only ONE PESG chunk exists in the snapshot and byte store for BOTH link placements!
        Assert.That(reusedSnap.Chunks, Has.Count.EqualTo(1));
        Assert.That(reusedChunks, Has.Count.EqualTo(1));

        // Build an independent fresh host-space extraction with explicit host-coordinate solids matching both placements.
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

        // Compare Corridor boxes, Sweep clearance, Point containment, and Route verdicts!
        var corridorQ = new SpaceReplayQuestion(SpaceReplayQuestionKind.Corridor, Corridor: new CorridorQueryRequest([0, 0, 0, 32, 20, 12]));
        var reusedCorridor = SpaceReplay.Execute(new SpaceReplayRequest(1, reusedSnap, corridorQ), reusedChunks);
        var freshCorridor = SpaceReplay.Execute(new SpaceReplayRequest(1, freshSnap, corridorQ), freshChunks);
        Assert.That(reusedCorridor.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(freshCorridor.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(reusedCorridor.Corridor!.Obstacles.Select(o => o.Box).OrderBy(b => b.MinX).ToArray(),
            Is.EqualTo(freshCorridor.Corridor!.Obstacles.Select(o => o.Box).OrderBy(b => b.MinX).ToArray()));

        // Sweep near placement 1 (start at X=8.75, 0.75 ft from face at X=8 -> NEAR within 1.0 ft clearance) & hitting placement 2 (Y=11).
        var sweepQ = new SpaceReplayQuestion(SpaceReplayQuestionKind.Clearance,
            Clearance: new SweepClearanceRequest([[8.75, 5.0, 6.0], [12.0, 5.0, 6.0], [21.0, 11.0, 6.0]], 1.0, 1.0, 1.0));
        var reusedSweep = SpaceReplay.Execute(new SpaceReplayRequest(1, reusedSnap, sweepQ), reusedChunks);
        var freshSweep = SpaceReplay.Execute(new SpaceReplayRequest(1, freshSnap, sweepQ), freshChunks);
        Assert.That(reusedSweep.Clearance!.Segments.Select(s => s.Verdict), Is.EqualTo(freshSweep.Clearance!.Segments.Select(s => s.Verdict)));
        Assert.That(reusedSweep.Clearance.Segments[0].Verdict, Is.EqualTo("NEAR"));
        Assert.That(reusedSweep.Clearance.Segments[0].MinGapFt!.Value, Is.EqualTo(0.75).Within(1e-6));
        Assert.That(reusedSweep.Clearance.Segments[0].MinGapFt!.Value, Is.EqualTo(freshSweep.Clearance.Segments[0].MinGapFt!.Value).Within(1e-9));
        Assert.That(reusedSweep.Clearance.Segments[1].Verdict, Is.EqualTo("HIT"));

        // Point containment inside placement 2 and outside both.
        foreach (var pt in new[] { new double[] { 7, 5, 6 }, [21, 11, 6], [15, 15, 6] }) {
            var q = new SpaceReplayQuestion(SpaceReplayQuestionKind.Containment, Containment: new PointContainmentRequest(pt));
            var r1 = SpaceReplay.Execute(new SpaceReplayRequest(1, reusedSnap, q), reusedChunks);
            var r2 = SpaceReplay.Execute(new SpaceReplayRequest(1, freshSnap, q), freshChunks);
            Assert.That(r1.Containment!.Verdict, Is.EqualTo(r2.Containment!.Verdict));
        }

        // Route parity across the two placements.
        var routeQ = new SpaceReplayQuestion(SpaceReplayQuestionKind.Route, Route: new RouteRequest(
            [0, 0, 0, 32, 20, 12],
            new([2, 11, 6], [1, 0, 0], 1),
            new([30, 11, 6], [-1, 0, 0], 1),
            1, 1, 0.25, 0.5, 1));
        var reusedRoute = SpaceReplay.Execute(new SpaceReplayRequest(1, reusedSnap, routeQ), reusedChunks);
        var freshRoute = SpaceReplay.Execute(new SpaceReplayRequest(1, freshSnap, routeQ), freshChunks);
        Assert.That(reusedRoute.Route!.Certified.Single().Polyline, Is.EqualTo(freshRoute.Route!.Certified.Single().Polyline));
        Assert.That(reusedRoute.Route.Certified.Single().LengthFt, Is.EqualTo(freshRoute.Route.Certified.Single().LengthFt).Within(1e-9));

        // Moving link inst-1 in host (host rev 9 -> 10, link-doc stays at rev 5):
        // 1. Old host SearchedRegion MUST invalidate on Rebase (transform changed).
        var movedFrame1 = new Frame3(new(6, 14, 0), Vec3.UnitX, Vec3.UnitY, Vec3.UnitZ); // moved +12 ft in Y -> [6..8, 14..20, 4..8]
        var movedLink1 = LinkObs("inst-1", movedFrame1.ToMatrix().ToArray(), revision: 5);
        var hostAfterMove = HostObs(revision: 10);
        var rebaseMove = reusedSnap.Region.Rebase([], [hostAfterMove, movedLink1, link2], []);
        Assert.That(rebaseMove.Rebase.Kind, Is.EqualTo(RegionRebaseKind.Gap));
        Assert.That(rebaseMove.Region, Is.Null);

        // 2. Composing old snapshot (old transform) with new snapshot (moved transform) is refused.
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

        // 3. Reusing the exact same source-local PESG chunk bytes at the new transform sees the obstacle at its moved position,
        //    and the source-local chunk bytes remain completely untouched.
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

    // -------------------------------------------------------------------------
    // Proof 4: Never equate unsaved element version with content
    // -------------------------------------------------------------------------

    [Test]
    public void SameUnsavedVersionGuidUnderDifferentOpeningFenceRevisionOrWorksetsNeverReusesStaleContent() {
        const string sameVersionGuid = "unsaved-version-guid-constant";
        var key = new ObservationKey("host-doc", "duct-42", sameVersionGuid, RepresentationKind.NativeMesh);
        var scopeRev9 = new SourceContentScope(Basis("host-doc", revision: 9, OpenFence), "1");
        var scopeRev10 = new SourceContentScope(Basis("host-doc", revision: 10, OpenFence), "1"); // 1st unsaved edit
        var scopeRev11 = new SourceContentScope(Basis("host-doc", revision: 11, OpenFence), "1"); // 2nd unsaved edit
        var scopeReopened = new SourceContentScope(Basis("host-doc", revision: 9, new DocumentOpenFence("inc-1", "open-2", 0)), "1");
        var scopeNewEpoch = new SourceContentScope(Basis("host-doc", revision: 9, new DocumentOpenFence("inc-1", "open-1", 1)), "1");
        var scopeWorksets = new SourceContentScope(Basis("host-doc", revision: 9, OpenFence), "1,2");
        var invalidScope = new SourceContentScope(new DocumentBasisRef("", "", new DocumentOpenFence("", "", 0), 0), "");

        // 4a. SourceContentScope.MatchesForReuse rejects every basis/fence/revision/workset change even with identical VersionGuid.
        Assert.That(SourceContentScope.MatchesForReuse(scopeRev9, scopeRev9), Is.True);
        Assert.That(SourceContentScope.MatchesForReuse(scopeRev9, scopeRev10), Is.False);
        Assert.That(SourceContentScope.MatchesForReuse(scopeRev10, scopeRev11), Is.False);
        Assert.That(SourceContentScope.MatchesForReuse(scopeRev9, scopeReopened), Is.False);
        Assert.That(SourceContentScope.MatchesForReuse(scopeRev9, scopeNewEpoch), Is.False);
        Assert.That(SourceContentScope.MatchesForReuse(scopeRev9, scopeWorksets), Is.False);
        Assert.That(SourceContentScope.MatchesForReuse(invalidScope, invalidScope), Is.False);

        // 4b. SourceLocalChunkCache never returns stale bytes when opening/revision/worksets differ.
        var staleChunk = EncodeSolidBox("host-doc", 42, "duct-42", new Aabb(0, 0, 0, 2, 2, 2), versionGuid: sameVersionGuid);
        var cache = new SourceLocalChunkCache();
        Assert.That(cache.Put(invalidScope, key, staleChunk), Is.False, "Invalid basis must never enter cache.");
        Assert.That(cache.Put(scopeRev9, key, staleChunk), Is.True);
        Assert.That(cache.TryGet(scopeRev9, key, out _), Is.True);
        Assert.That(cache.TryGet(scopeRev10, key, out _), Is.False, "Unsaved edit #1 must not hit rev 9 cache.");
        Assert.That(cache.TryGet(scopeRev11, key, out _), Is.False, "Unsaved edit #2 must not hit rev 9 cache.");
        Assert.That(cache.TryGet(scopeReopened, key, out _), Is.False, "Reopened document must not hit prior opening cache.");
        Assert.That(cache.TryGet(scopeNewEpoch, key, out _), Is.False, "Re-keyed fence epoch must not hit prior cache.");
        Assert.That(cache.TryGet(scopeWorksets, key, out _), Is.False, "Changed open worksets must not hit prior cache.");

        // 4c. IncrementalAcquisitionRunner with SAME VersionGuid under rev 10 & reopened fence MUST re-acquire fresh geometry!
        var checkpoint = new AcquisitionCheckpoint();
        var acquisitions = 0;
        LocalAcquisitionOutcome AcquireAt(Aabb box) {
            acquisitions++;
            var tris = Box(new(box.MinX, box.MinY, box.MinZ), new(box.MaxX, box.MaxY, box.MaxZ), 0);
            var row = new PrimRow(0, 42, "duct-42", "Ducts", PrimKind.Solid, box, tris.Length);
            return new LocalAcquisitionOutcome([row], tris, "Ducts", AcquisitionOutcome.Acquired, AcquisitionReason.None);
        }

        var candRev9 = new AcquisitionCandidate<Aabb>(0, 42, HostPlacement, scopeRev9, key, new Aabb(0, 0, 0, 2, 2, 2), true, new Aabb(0, 0, 0, 2, 2, 2));
        var r1 = IncrementalAcquisitionPlanner.RunSlice([candRev9], null, null, checkpoint, cache, c => AcquireAt(c.Payload));
        Assert.That(r1.PrefixReusedCount, Is.EqualTo(1), "Same exact scopeRev9 hits cache without re-reading.");
        Assert.That(acquisitions, Is.Zero);

        // Unsaved edit #1 moves geometry to [5..7] WITHOUT changing VersionGuid!
        var candRev10 = candRev9 with { Scope = scopeRev10, Bounds = new Aabb(5, 0, 0, 7, 2, 2), Payload = new Aabb(5, 0, 0, 7, 2, 2) };
        var r2 = IncrementalAcquisitionPlanner.RunSlice([candRev10], null, null, checkpoint, cache, c => AcquireAt(c.Payload));
        Assert.That(r2.PrefixReusedCount, Is.Zero, "Revision advance with same VersionGuid MUST NOT reuse stale bytes.");
        Assert.That(r2.NewlyAcquiredCount, Is.EqualTo(1));
        Assert.That(acquisitions, Is.EqualTo(1));
        Assert.That(r2.NewlyExportedChunks.Single().Ref.Sha256, Is.Not.EqualTo(staleChunk.Ref.Sha256));

        // Reopen at rev 9 (new OpenId) with same VersionGuid MUST NOT reuse prior opening!
        var candReopened = candRev9 with { Scope = scopeReopened };
        var r3 = IncrementalAcquisitionPlanner.RunSlice([candReopened], null, null, checkpoint, cache, c => AcquireAt(c.Payload));
        Assert.That(r3.PrefixReusedCount, Is.Zero, "New opening fence MUST NOT reuse prior opening bytes.");
        Assert.That(r3.NewlyAcquiredCount, Is.EqualTo(1));
        Assert.That(acquisitions, Is.EqualTo(2));

        // 4d. SearchedRegion.Rebase refuses reuse across reopen, opaque interval, or edited-inside-reach element.
        var (snapRev9, chunks9) = BuildSnapshot("obs-v9", new Aabb(0, 0, 0, 20, 20, 10), revision: 9);
        var reopenRebase = snapRev9.Region.Rebase([], [HostObs(revision: 9, fence: scopeReopened.Basis.Fence)], []);
        Assert.That(reopenRebase.Rebase.Kind, Is.EqualTo(RegionRebaseKind.Gap));
        Assert.That(reopenRebase.Rebase.Gap, Is.EqualTo(RegionGap.OtherOpening));
        Assert.That(reopenRebase.Region, Is.Null);

        var opaqueEditRebase = snapRev9.Region.Rebase([], [HostObs(revision: 11)], [
            new SourceChangeDelta(HostPlacement, new DocumentChangeSpan(Basis("host-doc", 9), Basis("host-doc", 11)), Complete: false, [], [], [], "unsaved rollback")
        ]);
        Assert.That(opaqueEditRebase.Rebase.Kind, Is.EqualTo(RegionRebaseKind.Gap));
        Assert.That(opaqueEditRebase.Rebase.Gap, Is.EqualTo(RegionGap.IncompleteInterval));
        Assert.That(opaqueEditRebase.Region, Is.Null);

        // 4e. SpaceReplay refuses mismatched opening/revision/worksets on Compose and Execute.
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

    // -------------------------------------------------------------------------
    // Proof 5: Prioritized incremental acquisition + yield + cancel & resume
    //          without re-reading or re-exporting the already-published prefix
    // -------------------------------------------------------------------------

    [Test]
    public void PrioritizedAcquisitionAcquiresFocusFirstYieldsAndResumesAfterCancelWithoutReExportingPrefix() {
        var hostScope = new SourceContentScope(Basis("host-doc", 9), "1");
        var focusBox = new Aabb(10, 10, 0, 20, 20, 10); // center (15, 15, 5)
        var focusIndex = new SceneFocusIndex([new Aabb(14, 14, 4, 16, 16, 6)]);

        AcquisitionCandidate<Aabb> MakeCandidate(long id, Aabb box, bool isFocus = false, Placement? placement = null, SourceContentScope? scope = null, string? docKey = null) {
            var dk = docKey ?? "host-doc";
            return new(
                SourceIndex: dk == "host-doc" ? 0 : 1,
                ElementId: id,
                Placement: placement ?? HostPlacement,
                Scope: scope ?? hostScope,
                Key: new ObservationKey(dk, $"el-{id}", $"v-{id}", RepresentationKind.NativeMesh),
                Bounds: box,
                IsFocus: isFocus,
                Payload: box);
        }

        // Deliberately supply candidates in reverse/shuffled order: far context first, focus last!
        var candidates = new[] {
            MakeCandidate(600, new Aabb(90, 90, 0, 92, 92, 2)),                // farthest context
            MakeCandidate(500, new Aabb(35, 15, 0, 37, 17, 2)),                // mid context
            MakeCandidate(400, new Aabb(22, 15, 0, 24, 17, 2)),                // near context (just outside focusBox)
            MakeCandidate(300, new Aabb(18, 18, 4, 19, 19, 6)),                // inside focusBox (further from focus)
            MakeCandidate(200, new Aabb(15, 15, 4, 16, 16, 6)),                // inside focusBox (touching focus)
            MakeCandidate(100, new Aabb(14, 14, 4, 16, 16, 6), isFocus: true)  // explicit focus element
        };

        // Verify deterministic prioritization with explicit focus index.
        var ordered = IncrementalAcquisitionPlanner.OrderCandidates(
            candidates, focusIndex, focusBox, c => c.Bounds, c => c.IsFocus, c => c.SourceIndex, c => c.ElementId);
        Assert.That(ordered.Select(c => c.ElementId).ToArray(), Is.EqualTo(new long[] { 100, 200, 300, 400, 500, 600 }));

        // Verify bounds-only prioritization (empty SceneFocusIndex -> still prioritizes interior of focusBox nearest center (15,15,5)!).
        // Both 100 and 200 contain (15,15,5) (distance 0), tie-broken deterministically by ElementId (100 < 200), then 300, then exterior context.
        var orderedBoundsOnly = IncrementalAcquisitionPlanner.OrderCandidates(
            candidates.Select(c => c with { IsFocus = false }).ToArray(),
            new SceneFocusIndex([]), focusBox, c => c.Bounds, c => c.IsFocus, c => c.SourceIndex, c => c.ElementId);
        Assert.That(orderedBoundsOnly.Take(3).Select(c => c.ElementId).ToArray(), Is.EqualTo(new long[] { 100, 200, 300 }),
            "Bounds-only request must still prioritize interior elements nearest center before surrounding context.");
        Assert.That(orderedBoundsOnly.Skip(3).Select(c => c.ElementId).ToArray(), Is.EqualTo(new long[] { 400, 500, 600 }));

        var checkpoint = new AcquisitionCheckpoint();
        var chunkCache = new SourceLocalChunkCache();
        var acquiredOrder = new List<long>();
        var encodedOrder = new List<long>();
        var nowTicks = 0L;

        LocalAcquisitionOutcome Acquire(AcquisitionCandidate<Aabb> c) {
            acquiredOrder.Add(c.ElementId);
            nowTicks += 10_000;
            var b = c.Payload;
            var tris = Box(new(b.MinX, b.MinY, b.MinZ), new(b.MaxX, b.MaxY, b.MaxZ), 0);
            var row = new PrimRow(0, c.ElementId, c.Key.UniqueId, "Ducts", PrimKind.Solid, b, tris.Length);
            return new LocalAcquisitionOutcome([row], tris, "Ducts", AcquisitionOutcome.Acquired, AcquisitionReason.None);
        }

        EncodedGeometryChunk Encode(AcquisitionCandidate<Aabb> c, LocalAcquisitionOutcome local) {
            encodedOrder.Add(c.ElementId);
            return SpaceGeometryChunkCodec.Encode(c.Key, local.Category, local.Rows, local.Triangles, local.Precision);
        }

        // Slice 1: budget = 2 elements -> acquires focus (100) + nearest interior (200), then yields cleanly!
        var slice1 = IncrementalAcquisitionPlanner.RunSlice(
            candidates, focusIndex, focusBox, checkpoint, chunkCache, Acquire, Encode,
            sliceMaxElements: 2,
            timestampProvider: () => nowTicks,
            ticksPerSecond: 10_000_000);

        Assert.That(slice1.Status, Is.EqualTo(AcquisitionSliceStatus.Yielded));
        Assert.That(slice1.LimitReason, Is.EqualTo("slice-budget"));
        Assert.That(slice1.PrefixReusedCount, Is.Zero);
        Assert.That(slice1.NewlyAcquiredCount, Is.EqualTo(2));
        Assert.That(slice1.NewlyExportedChunkCount, Is.EqualTo(2));
        Assert.That(slice1.RemainingCount, Is.EqualTo(4));
        Assert.That(acquiredOrder, Is.EqualTo(new long[] { 100, 200 }));
        Assert.That(encodedOrder, Is.EqualTo(new long[] { 100, 200 }));

        // Slice 2: resume, then cancel mid-run right after acquiring candidate #3 (300)!
        using var cts = new CancellationTokenSource();
        var slice2 = IncrementalAcquisitionPlanner.RunSlice(
            candidates, focusIndex, focusBox, checkpoint, chunkCache,
            c => {
                var res = Acquire(c);
                if (c.ElementId == 300) cts.Cancel();
                return res;
            },
            Encode,
            cancellation: cts.Token,
            timestampProvider: () => nowTicks,
            ticksPerSecond: 10_000_000);

        Assert.That(slice2.Status, Is.EqualTo(AcquisitionSliceStatus.Cancelled));
        Assert.That(slice2.PrefixReusedCount, Is.EqualTo(2), "Prefix [100, 200] must be skipped as already published.");
        Assert.That(slice2.NewlyAcquiredCount, Is.EqualTo(1));
        Assert.That(slice2.NewlyExportedChunkCount, Is.EqualTo(1));
        Assert.That(slice2.RemainingCount, Is.EqualTo(3));
        Assert.That(checkpoint.PublishedChunks, Has.Count.EqualTo(3), "Cancelled run must preserve entire published prefix.");
        Assert.That(acquiredOrder, Is.EqualTo(new long[] { 100, 200, 300 }), "Zero re-reads of Slice 1 prefix.");
        Assert.That(encodedOrder, Is.EqualTo(new long[] { 100, 200, 300 }), "Zero re-exports of Slice 1 prefix.");

        // Slice 3: resume after cancel and complete sub-region A!
        var regionA = new Aabb(0, 0, 0, 50, 50, 10);
        var slice3 = IncrementalAcquisitionPlanner.RunSlice(
            candidates, focusIndex, focusBox, checkpoint, chunkCache, Acquire, Encode,
            subRegionToComplete: regionA,
            timestampProvider: () => nowTicks,
            ticksPerSecond: 10_000_000);

        Assert.That(slice3.Status, Is.EqualTo(AcquisitionSliceStatus.Completed));
        Assert.That(slice3.PrefixReusedCount, Is.EqualTo(3), "All 3 previously published chunks must be reused.");
        Assert.That(slice3.NewlyAcquiredCount, Is.EqualTo(3));
        Assert.That(slice3.NewlyExportedChunkCount, Is.EqualTo(3));
        Assert.That(slice3.RemainingCount, Is.Zero);
        Assert.That(acquiredOrder, Is.EqualTo(new long[] { 100, 200, 300, 400, 500, 600 }),
            "Every candidate acquired exactly once across yield + cancel + resume.");
        Assert.That(encodedOrder, Is.EqualTo(new long[] { 100, 200, 300, 400, 500, 600 }),
            "Every chunk exported exactly once across yield + cancel + resume (zero prefix re-exports).");

        // Uncovered remainder planning for growing target A ∪ B returns ONLY B!
        var targetAB = new Aabb(0, 0, 0, 100, 50, 10);
        var remainder = checkpoint.UncoveredRemainder(targetAB);
        Assert.That(remainder, Is.EqualTo(new[] { new Aabb(50, 0, 0, 100, 50, 10) }));

        // Placing an already-published linked source element at a SECOND placement reuses its PESG bytes with zero re-export!
        var linkScope = new SourceContentScope(Basis("link-doc", 5, source: "link-doc:link"), "");
        var linkCand1 = MakeCandidate(700, new Aabb(10, 10, 0, 12, 12, 2), placement: new("host-doc", "inst-A"), scope: linkScope, docKey: "link-doc");
        var linkCand2 = MakeCandidate(700, new Aabb(60, 10, 0, 62, 12, 2), placement: new("host-doc", "inst-B"), scope: linkScope, docKey: "link-doc");

        var linkSlice1 = IncrementalAcquisitionPlanner.RunSlice([linkCand1], null, null, checkpoint, chunkCache, Acquire, Encode);
        Assert.That(linkSlice1.NewlyExportedChunkCount, Is.EqualTo(1));

        var linkSlice2 = IncrementalAcquisitionPlanner.RunSlice([linkCand2], null, null, checkpoint, chunkCache, Acquire, Encode);
        Assert.That(linkSlice2.PrefixReusedCount, Is.EqualTo(1));
        Assert.That(linkSlice2.NewlyAcquiredCount, Is.Zero);
        Assert.That(linkSlice2.NewlyExportedChunkCount, Is.Zero, "Second placement of same source-local element never re-exports chunk.");
        Assert.That(linkSlice2.NewlyPlacedElements.Single().ChunkSha256, Is.EqualTo(linkSlice1.NewlyPlacedElements.Single().ChunkSha256));
    }

    // -------------------------------------------------------------------------
    // Proof 6: Missing/unloaded source and omission honesty across A + B
    // -------------------------------------------------------------------------

    [Test]
    public void UnloadedNestedAndOverlappingOmissionsStayVisibleAcrossComposedRegionsAndNeverCertifyClear() {
        var reachA = new Aabb(0, 0, 0.5, 16, 20, 11.5);
        var reachB = new Aabb(16, 0, 0.5, 32, 20, 11.5);
        var emptyChunks = new Dictionary<string, byte[]>();

        // 6a. Unloaded link present in both A and B stays visible after Compose and refuses clearance!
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

        // 6b. Nested attached link also refuses clearance.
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

        // 6c. Located FailedGeometry omission in A's corner [1..3, 1..3, 1..3]:
        //     - Overlapping query in A returns Omitted (never CLEAR).
        //     - Query strictly inside clean B [20..28, 8..12, 4..8] succeeds!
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

        // 6d. PartialGeometry omission in A ALWAYS withholds even a query strictly inside B (unlocatable failed solid!).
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
