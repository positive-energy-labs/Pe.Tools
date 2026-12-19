using Newtonsoft.Json;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Space;
using Pe.Space;

namespace Pe.Shared.Portable.Tests;

/// <summary>
///     Wave 2 portable proofs for <c>lp/engine-core</c>:
///     1) Census, Slice, Probe, and Sweep replay executors match live <c>Pe.Space</c> math on the same evidence
///        (including composed multi-region snapshots and rotated/reflected link placements), keeping coverage honest.
///     2) Single <see cref="SceneProjector" /> produces byte-identical PSC1 output on the direct (Revit) path
///        and offline <see cref="SpaceReplay" /> path, discloses projection gaps/unloaded sources/missing focus,
///        and enforces C# <see cref="SceneReplayRequest.Validate" /> bounds.
///     3) <see cref="SpaceReplayCache" /> verifies SHA-256 bytes before warm hits and bounds decoded triangles.
///     4) <see cref="SpatialEvidence.Summarize" /> bounds payloads while keeping <see cref="SpatialEvidence.HasCompleteCoverage" /> honest.
/// </summary>
[TestFixture]
public sealed class SpaceEngineWave2Tests {
    private static readonly Placement HostPlacement = new("host-doc", null);
    private static readonly DocumentOpenFence OpenFence = new("inc-1", "open-1", 0);
    private static readonly DateTime FixedObservedAt = new(2026, 12, 17, 10, 0, 0, DateTimeKind.Utc);
    private static readonly double[] Identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

    // 90° CCW around Z (+X -> +Y, +Y -> -X) translated to (10, 4, 0), det = +1.
    private static readonly double[] RotatedLink = [0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 10, 4, 0, 1];

    // Reflection across X (-X, +Y, +Z) translated to x = 20, det = -1.
    private static readonly double[] ReflectedLink = [-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 20, 0, 0, 1];

    private static SourceObservation HostObs(long rev = 9) => new(
        HostPlacement, "host-doc",
        new(RevisionKind.Observed, rev, "v1", null, OpenFence, new("host-doc", "local", OpenFence, rev)),
        Identity, SceneSourceState.Loaded, "1");

    private static SourceObservation LinkObs(
        string linkUid,
        double[] toHost,
        SceneSourceState state = SceneSourceState.Loaded,
        string docKey = "link-doc",
        long rev = 5
    ) => new(
        new Placement("host-doc", linkUid),
        state == SceneSourceState.Loaded ? docKey : null,
        state == SceneSourceState.Loaded
            ? new(RevisionKind.Observed, rev, "lv1", null, OpenFence, new(docKey, "link", OpenFence, rev))
            : new(RevisionKind.Unavailable, null, null, RevisionUnavailableReason.SourceUnread, null, null),
        toHost, state, "");

    private static (GeometryChunkRef Ref, byte[] Bytes, DecodedGeometryChunk Decoded) EncodeSolidBox(
        string docKey,
        long elementId,
        string uniqueId,
        string category,
        Aabb box,
        HeightRole heightRole = HeightRole.None
    ) {
        var tris = BoxTris(box);
        var row = new PrimRow(0, elementId, uniqueId, category, PrimKind.Solid, box, tris.Length, HeightRole: heightRole);
        var key = new ObservationKey(docKey, uniqueId, $"ver-{uniqueId}", RepresentationKind.NativeMesh);
        var encoded = SpaceGeometryChunkCodec.Encode(key, category, [row], tris, GeometryCoordinatePrecision.Float64);
        Assert.That(SpaceGeometryChunkCodec.TryDecodeVerified(encoded.Bytes, encoded.Ref, out var decoded, out var err), Is.True, err);
        return (encoded.Ref, encoded.Bytes, decoded!);
    }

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

    private static double[] BoxCorners(Aabb b) {
        var pts = new List<double>(24);
        foreach (var x in new[] { b.MinX, b.MaxX })
        foreach (var y in new[] { b.MinY, b.MaxY })
        foreach (var z in new[] { b.MinZ, b.MaxZ }) {
            pts.Add(x);
            pts.Add(y);
            pts.Add(z);
        }
        return pts.ToArray();
    }

    private static (EvidenceBasis Basis, IReadOnlyList<SpaceSearch> Searches) BoxFor(
        Aabb reach,
        IReadOnlyList<SourceObservation> sources,
        IReadOnlyList<Omission>? omissions = null
    ) => (
        new EvidenceBasis("host-doc", OpenFence, 9, sources),
        [new SpaceSearch([reach], SpaceDetail.Mesh,
            new SpaceCaptureRules(
                sources.Select(s => s.Placement.LinkUniqueId is null ? SourceKind.Host : SourceKind.RevitLink).Distinct().ToArray(),
                [], [PrimKind.Solid, PrimKind.Mesh], [], [], true),
            omissions ?? [])]
    );

    private static SceneLevels MakeLevels(params (string Name, double ElevFt)[] levels) => new(
        [new SceneLevelSource(0, "host-doc", null, "host-doc", "loaded", levels.Length, [], null)],
        levels.Select((l, i) => new SceneLevelPlane(
            [0, 0, l.ElevFt], [0, 0, 1],
            [new SceneLevelMember(0, 100 + i, $"lvl-{i}", l.Name, l.ElevFt, true, null)])).ToArray(),
        new SceneLevelWork(0.1, 0, 0));

    [Test]
    public void CensusSliceProbeSweep_MatchLiveSpaceMath_AcrossComposedSnapshotsAndLinks() {
        var hostBeam = EncodeSolidBox("host-doc", 101, "beam-host", "Structural Framing",
            new Aabb(14, 4, 6, 16, 16, 8));
        var floorSlab = EncodeSolidBox("host-doc", 102, "floor-1", "Floors",
            new Aabb(0, 0, -0.5, 32, 20, 0), HeightRole.Floor);
        var ceilingPanel = EncodeSolidBox("host-doc", 103, "ceil-1", "Ceilings",
            new Aabb(0, 0, 9.5, 32, 20, 10), HeightRole.Overhead);
        var linkColumn = EncodeSolidBox("link-doc", 201, "col-link", "Structural Columns",
            new Aabb(0, 0, 0, 1, 1, 10));

        var reachA = new Aabb(0, 0, -5, 18, 20, 12);
        var reachB = new Aabb(16, 0, -5, 32, 20, 12);
        var sources = new[] { HostObs(), LinkObs("inst-rot", RotatedLink), LinkObs("inst-ref", ReflectedLink) };

        var (basisA, boxesA) = BoxFor(reachA, sources);
        var snapA = new SpaceObservationSnapshot(
            1, "obs-a", FixedObservedAt, "space-replay/1", SpatialEvidence.HostInternalFt,
            basisA, boxesA, [],
            [
                new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "host-doc", [
                    new PlacedElementRef(101, "beam-host", hostBeam.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None,
                        new Aabb(14, 4, 6, 16, 16, 8), "Structural Framing"),
                    new PlacedElementRef(102, "floor-1", floorSlab.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None,
                        new Aabb(0, 0, -0.5, 32, 20, 0), "Floors", HeightRole: HeightRole.Floor),
                    new PlacedElementRef(103, "ceil-1", ceilingPanel.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None,
                        new Aabb(0, 0, 9.5, 32, 20, 10), "Ceilings", HeightRole: HeightRole.Overhead)
                ]),
                new PlacedSourceSnapshot(1, SourceKind.RevitLink, sources[1].Placement, "link-doc", [
                    new PlacedElementRef(201, "col-link", linkColumn.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None,
                        Category: "Structural Columns")
                ]),
                new PlacedSourceSnapshot(2, SourceKind.RevitLink, sources[2].Placement, "link-doc", [])
            ],
            [hostBeam.Ref, floorSlab.Ref, ceilingPanel.Ref, linkColumn.Ref],
            Levels: MakeLevels(("Level 1", 0.0), ("Level 2", 12.0)));

        var (basisB, boxesB) = BoxFor(reachB, sources);
        var snapB = new SpaceObservationSnapshot(
            1, "obs-b", FixedObservedAt, "space-replay/1", SpatialEvidence.HostInternalFt,
            basisB, boxesB, [],
            [
                new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "host-doc", [
                    new PlacedElementRef(102, "floor-1", floorSlab.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None,
                        new Aabb(0, 0, -0.5, 32, 20, 0), "Floors", HeightRole: HeightRole.Floor),
                    new PlacedElementRef(103, "ceil-1", ceilingPanel.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None,
                        new Aabb(0, 0, 9.5, 32, 20, 10), "Ceilings", HeightRole: HeightRole.Overhead)
                ]),
                new PlacedSourceSnapshot(1, SourceKind.RevitLink, sources[1].Placement, "link-doc", []),
                new PlacedSourceSnapshot(2, SourceKind.RevitLink, sources[2].Placement, "link-doc", [
                    new PlacedElementRef(201, "col-link", linkColumn.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None,
                        Category: "Structural Columns")
                ])
            ],
            [floorSlab.Ref, ceilingPanel.Ref, linkColumn.Ref]);

        var chunks = new Dictionary<string, byte[]>(StringComparer.OrdinalIgnoreCase) {
            [hostBeam.Ref.Sha256] = hostBeam.Bytes,
            [floorSlab.Ref.Sha256] = floorSlab.Bytes,
            [ceilingPanel.Ref.Sha256] = ceilingPanel.Bytes,
            [linkColumn.Ref.Sha256] = linkColumn.Bytes
        };

        var fullBox = new[] { 0.0, 0.0, -5.0, 32.0, 20.0, 12.0 };
        var fullRegion = new Region("box", Box: fullBox);

        // 1. Census across composed regions (reachA ∪ reachB covers x in [0, 32]).
        var censusResp = SpaceReplay.Execute(
            new SpaceReplayRequest(1, snapA,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Census, Census: new CensusRequest(fullBox)),
                AdditionalSnapshots: [snapB]),
            chunks);
        Assert.That(censusResp.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(censusResp.Census, Is.Not.Null);
        Assert.That(censusResp.Census!.Buckets.Sum(b => b.Elements), Is.EqualTo(5));
        Assert.That(censusResp.Census.Evidence.HasCompleteCoverage(), Is.True);

        // Census crossing outside reachA ∪ reachB fails closed with OutsideReach.
        var outsideCensus = SpaceReplay.Execute(
            new SpaceReplayRequest(1, snapA,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Census, Census: new CensusRequest([0, 0, -1, 35, 20, 12])),
                AdditionalSnapshots: [snapB]),
            chunks);
        Assert.That(outsideCensus.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(outsideCensus.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.OutsideReach));
        Assert.That(outsideCensus.Gap.NeededBox, Is.EqualTo(new Aabb(0, 0, -1, 35, 20, 12)));

        // 2. Slice parity with HorizontalSlice.Pieces + MaxPieces truncation.
        var sliceResp = SpaceReplay.Execute(
            new SpaceReplayRequest(1, snapA,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Slice,
                    Slice: new SliceRequest(fullRegion, 6.5, 7.5, MaxPieces: 100)),
                AdditionalSnapshots: [snapB]),
            chunks);
        Assert.That(sliceResp.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(sliceResp.Slice!.Truncated, Is.False);
        Assert.That(sliceResp.Slice!.Elements.Count, Is.EqualTo(3)); // beam-host + rot-col + ref-col
        var beamBox = new Aabb(14, 4, 6, 16, 16, 8);
        var beamTris = BoxTris(beamBox);
        var liveBeamPieces = HorizontalSlice.Pieces(beamTris, 0, beamTris.Length, beamBox, 6.5, 7.5, new Aabb(0, 0, -5, 32, 20, 12));
        var replayedBeamSlice = sliceResp.Slice!.Elements.Single(e => e.Handle.UniqueId == "beam-host");
        Assert.That(replayedBeamSlice.Pieces.Count, Is.EqualTo(liveBeamPieces.Count));
        Assert.That(sliceResp.Slice.Total, Is.GreaterThanOrEqualTo(sliceResp.Slice.Pieces));

        // Slice truncation with MaxPieces = 1 keeps whole elements and sets Total > Pieces & Truncated = true.
        var cappedSlice = SpaceReplay.Execute(
            new SpaceReplayRequest(1, snapA,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Slice,
                    Slice: new SliceRequest(fullRegion, 6.5, 7.5, MaxPieces: 1)),
                AdditionalSnapshots: [snapB]),
            chunks);
        Assert.That(cappedSlice.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(cappedSlice.Slice!.Truncated, Is.True);
        Assert.That(cappedSlice.Slice.Total, Is.GreaterThan(cappedSlice.Slice.Pieces));
        Assert.That(cappedSlice.Slice.Pieces, Is.LessThanOrEqualTo(1));

        // 3. Probe parity with VerticalProbe.Probe (Obstructions + RoomHeights).
        var probeResp = SpaceReplay.Execute(
            new SpaceReplayRequest(1, snapA,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Probe,
                    Probe: new ProbeRequest(fullRegion, [15, 10, 3], MaxDistanceFt: 3.5, Purpose: ProbePurpose.Obstructions)),
                AdditionalSnapshots: [snapB]),
            chunks);
        Assert.That(probeResp.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(probeResp.Probe!.Floor!.Handle.UniqueId, Is.EqualTo("floor-1"));
        Assert.That(probeResp.Probe.Floor.DistanceFt, Is.EqualTo(3.0).Within(1e-3));
        Assert.That(probeResp.Probe.Ceiling!.Handle.UniqueId, Is.EqualTo("beam-host"));
        Assert.That(probeResp.Probe.Ceiling.DistanceFt, Is.EqualTo(3.0).Within(1e-3));

        // RoomHeights skips Structural Framing beam and hits Ceilings at z = 9.5 (distance 6.5 ft).
        var roomProbe = SpaceReplay.Execute(
            new SpaceReplayRequest(1, snapA,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Probe,
                    Probe: new ProbeRequest(fullRegion, [15, 10, 3], MaxDistanceFt: 7.0, Purpose: ProbePurpose.RoomHeights)),
                AdditionalSnapshots: [snapB]),
            chunks);
        Assert.That(roomProbe.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(roomProbe.Probe!.Floor!.Handle.UniqueId, Is.EqualTo("floor-1"));
        Assert.That(roomProbe.Probe.Ceiling!.Handle.UniqueId, Is.EqualTo("ceil-1"));
        Assert.That(roomProbe.Probe.Ceiling.DistanceFt, Is.EqualTo(6.5).Within(1e-3));

        // 4. Sweep parity: blocked through hostBeam -> FullBlocked + exact obstruction; clear below -> FullClear.
        var blockedSweep = SpaceReplay.Execute(
            new SpaceReplayRequest(1, snapA,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Sweep,
                    Sweep: new SweepRequest(fullRegion, [[2, 10, 7], [30, 10, 7]], 1, 1, 0.25)),
                AdditionalSnapshots: [snapB]),
            chunks);
        Assert.That(blockedSweep.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(blockedSweep.Sweep!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullBlocked));
        Assert.That(blockedSweep.Sweep.MinClearanceFt!.Value, Is.LessThanOrEqualTo(0.0));
        Assert.That(blockedSweep.Sweep.MinClearanceFt!.Value, Is.EqualTo(blockedSweep.Sweep.Segments[0].MinGapFt!.Value).Within(1e-6));
        Assert.That(blockedSweep.Sweep.Obstructions!.Count, Is.EqualTo(1));
        Assert.That(blockedSweep.Sweep.Obstructions[0].Subject.SubjectUniqueId, Is.EqualTo("beam-host"));
        Assert.That(blockedSweep.Sweep.Obstructions[0].Verdict, Is.EqualTo("HIT"));

        var nearSweep = SpaceReplay.Execute(
            new SpaceReplayRequest(1, snapA,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Sweep,
                    Sweep: new SweepRequest(fullRegion, [[2, 10, 5.3], [30, 10, 5.3]], 1, 1, 0.25)),
                AdditionalSnapshots: [snapB]),
            chunks);
        Assert.That(nearSweep.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(nearSweep.Sweep!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullBlocked));
        Assert.That(nearSweep.Sweep.MinClearanceFt!.Value, Is.EqualTo(0.2).Within(1e-3));
        Assert.That(nearSweep.Sweep.Obstructions!.Count, Is.EqualTo(1));
        Assert.That(nearSweep.Sweep.Obstructions[0].Verdict, Is.EqualTo("NEAR"));
        Assert.That(nearSweep.Sweep.Obstructions[0].DistanceFt, Is.EqualTo(0.2).Within(1e-3));

        var clearSweep = SpaceReplay.Execute(
            new SpaceReplayRequest(1, snapA,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Sweep,
                    Sweep: new SweepRequest(fullRegion, [[2, 10, 3], [30, 10, 3]], 1, 1, 0.25)),
                AdditionalSnapshots: [snapB]),
            chunks);
        Assert.That(clearSweep.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(clearSweep.Sweep!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullClear));
        Assert.That(clearSweep.Sweep.Obstructions!, Is.Empty);
        Assert.That(clearSweep.Sweep.Segments[0].Verdict, Is.EqualTo("CLEAR"));
        Assert.That(clearSweep.Sweep.MinClearanceFt, Is.Null);
    }

    [Test]
    public void Sweep_UnloadedLinkSource_ReturnsHonestGap_NeverFullClear() {
        var reach = new Aabb(0, 0, 0, 20, 20, 12);
        var sources = new[] { HostObs(), LinkObs("unloaded-link", Identity, SceneSourceState.Unloaded) };
        var (unloadedBasis, unloadedBoxes) = BoxFor(reach, sources);
        var snapshot = new SpaceObservationSnapshot(
            1, "obs-unloaded-1", FixedObservedAt, "space-replay/1", SpatialEvidence.HostInternalFt,
            unloadedBasis, unloadedBoxes, [],
            [
                new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "host-doc", []),
                new PlacedSourceSnapshot(1, SourceKind.RevitLink, sources[1].Placement, "", [])
            ],
            []);

        var resp = SpaceReplay.Execute(
            new SpaceReplayRequest(1, snapshot,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Sweep,
                    Sweep: new SweepRequest(new Region("box", Box: [0, 0, 0, 20, 20, 12]),
                        [[2, 10, 5], [18, 10, 5]], 1, 1, 0.25))),
            new Dictionary<string, byte[]>());

        Assert.That(resp.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(resp.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.UnloadedSource));
        Assert.That(resp.Sweep, Is.Null);
    }

    [Test]
    public void SceneProjection_RevitDirectPathAndOfflineReplayPath_AreByteIdentical() {
        var focusBeam = EncodeSolidBox("host-doc", 301, "beam-focus", "Structural Framing",
            new Aabb(10, 10, 6, 14, 12, 8));
        var ctxWall = EncodeSolidBox("host-doc", 302, "wall-ctx", "Walls",
            new Aabb(11, 14, 0, 13, 15, 10));
        var reach = new Aabb(0, 0, 0, 25, 25, 14);
        var sources = new[] { HostObs(), LinkObs("missing-link", Identity, SceneSourceState.Unloaded) };

        var (parityBasis, parityBoxes) = BoxFor(reach, sources);
        var snapshot = new SpaceObservationSnapshot(
            1, "obs-scene-parity-1", FixedObservedAt, "space-replay/1", SpatialEvidence.HostInternalFt,
            parityBasis, parityBoxes, [],
            [
                new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "host-doc", [
                    new PlacedElementRef(301, "beam-focus", focusBeam.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None,
                        new Aabb(10, 10, 6, 14, 12, 8), "Structural Framing", CategoryId: -2001320),
                    new PlacedElementRef(302, "wall-ctx", ctxWall.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None,
                        new Aabb(11, 14, 0, 13, 15, 10), "Walls", CategoryId: -2000011)
                ], LinkInstanceId: null, Name: "host-doc"),
                new PlacedSourceSnapshot(1, SourceKind.RevitLink, sources[1].Placement, "", [], LinkInstanceId: 99, Name: "arch.rvt")
            ],
            [focusBeam.Ref, ctxWall.Ref],
            Levels: MakeLevels(("Level 1", 0.0)));

        var focusSubject = new SubjectExclusion("host-doc", HostPlacement, "beam-focus");
        var sceneReq = new SceneReplayRequest([focusSubject], 5.0, SceneContextRepresentation.Meshes, MaxTriangles: 100_000);

        // Path A: direct SpaceCoverage.Cover + SceneProjector + SceneEncoder.
        var decoded = new Dictionary<string, DecodedGeometryChunk>(StringComparer.OrdinalIgnoreCase) {
            [focusBeam.Ref.Sha256] = focusBeam.Decoded,
            [ctxWall.Ref.Sha256] = ctxWall.Decoded
        };
        var cover = SpaceCoverage.Cover(
            snapshot.Basis,
            snapshot.SearchedBoxes(),
            new CoverageAsk(
                snapshot.Basis,
                new Aabb(5, 5, 1, 19, 17, 13),
                SpaceDetail.Mesh,
                new SpaceCaptureRules([SourceKind.Host], [], [PrimKind.Solid, PrimKind.Mesh], [], [], true),
                AllowDisclosedOmissions: true)).Covered!;
        byte[] directBytes;
        using (var verts = new MemoryStream()) {
            var directProjected = SceneProjector.Project(snapshot, decoded, sceneReq, cover, verts);
            verts.Position = 0;
            using var psc1 = new MemoryStream();
            SceneEncoder.Write(directProjected.Metadata, verts, psc1);
            directBytes = psc1.ToArray();
        }
        var directSha = SpaceGeometryChunkCodec.ComputeSha256Hex(directBytes);

        // Path B: offline SpaceReplay.Execute(kind = Scene) capturing staged bytes.
        byte[]? offlineBytes = null;
        var chunks = new Dictionary<string, byte[]>(StringComparer.OrdinalIgnoreCase) {
            [focusBeam.Ref.Sha256] = focusBeam.Bytes,
            [ctxWall.Ref.Sha256] = ctxWall.Bytes
        };
        var offlineResp = SpaceReplay.Execute(
            new SpaceReplayRequest(1, snapshot, new SpaceReplayQuestion(SpaceReplayQuestionKind.Scene, Scene: sceneReq)),
            chunks,
            cache: null,
            stageScene: write => {
                using var ms = new MemoryStream();
                write(ms);
                offlineBytes = ms.ToArray();
                return (new SpaceStagedFile(SpaceGeometryChunkCodec.ComputeSha256Hex(offlineBytes), offlineBytes.LongLength), null);
            });

        Assert.That(offlineResp.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(offlineBytes, Is.Not.Null);
        Assert.That(offlineBytes, Is.EqualTo(directBytes)); // Byte-for-byte identical PSC1!
        Assert.That(offlineResp.Scene!.Artifact.Id, Is.EqualTo(directSha));
        Assert.That(offlineResp.Scene.Omissions.Any(g => g.Reason == CoverageReason.SourceUnread), Is.True);
        Assert.That(offlineResp.Scene.Artifact.Scene.Completeness.Complete, Is.False);
        Assert.That(offlineResp.Scene.Artifact.Scene.UnavailableElements, Is.EqualTo(0));
    }

    [Test]
    public void SceneProjection_DisclosesMissingFocus_BudgetTruncation_AndRequestValidationBounds() {
        var focus = new SubjectExclusion("host-doc", HostPlacement, "el-1");
        Assert.That(new SceneReplayRequest([focus], -1, SceneContextRepresentation.Meshes).Validate(), Is.Not.Null);
        Assert.That(new SceneReplayRequest([focus], 1001, SceneContextRepresentation.Meshes).Validate(), Is.Not.Null);
        Assert.That(new SceneReplayRequest([focus], 5, SceneContextRepresentation.Meshes, MaxTriangles: 0).Validate(), Is.Not.Null);
        Assert.That(new SceneReplayRequest([focus], 5, SceneContextRepresentation.Meshes, MaxTriangles: 3_000_001).Validate(), Is.Not.Null);
        Assert.That(new SceneReplayRequest([], 5, SceneContextRepresentation.Meshes, Bounds: null).Validate(), Is.Not.Null);
        Assert.That(new SceneReplayRequest([focus], 1000, SceneContextRepresentation.Overview, MaxTriangles: 3_000_000).Validate(), Is.Null);

        // JSON deserialization with omitted maxTriangles populates 1,500,000; explicit 0 still fails validation.
        var jsonSettings = SpaceReplayProtocol.CreateJsonSettings();
        var omittedJson = """{"focus":[{"documentKey":"host-doc","placement":{"hostDocumentKey":"host-doc","linkUniqueId":null},"subjectUniqueId":"el-1"}],"contextPaddingFt":5,"contextRepresentation":"meshes"}""";
        var omittedReq = JsonConvert.DeserializeObject<SceneReplayRequest>(omittedJson, jsonSettings)!;
        Assert.That(omittedReq.MaxTriangles, Is.EqualTo(SceneReplayRequest.DefaultMaxTriangles));
        Assert.That(omittedReq.Validate(), Is.Null);
        var zeroJson = """{"focus":[{"documentKey":"host-doc","placement":{"hostDocumentKey":"host-doc","linkUniqueId":null},"subjectUniqueId":"el-1"}],"contextPaddingFt":5,"contextRepresentation":"meshes","maxTriangles":0}""";
        var zeroReq = JsonConvert.DeserializeObject<SceneReplayRequest>(zeroJson, jsonSettings)!;
        Assert.That(zeroReq.MaxTriangles, Is.EqualTo(0));
        Assert.That(zeroReq.Validate(), Is.Not.Null);

        var focusBeam = EncodeSolidBox("host-doc", 401, "beam-present", "Structural Framing", new Aabb(5, 5, 5, 7, 7, 7));
        var ctxBox = EncodeSolidBox("host-doc", 402, "ctx-extra", "Walls", new Aabb(6, 8, 5, 8, 9, 7));
        var reach = new Aabb(0, 0, 0, 20, 20, 12);
        var sources = new[] { HostObs() };
        var (truncBasis, truncBoxes) = BoxFor(reach, sources);
        var snapshot = new SpaceObservationSnapshot(
            1, "obs-scene-trunc-1", FixedObservedAt, "space-replay/1", SpatialEvidence.HostInternalFt,
            truncBasis, truncBoxes, [],
            [
                new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "host-doc", [
                    new PlacedElementRef(401, "beam-present", focusBeam.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None,
                        new Aabb(5, 5, 5, 7, 7, 7), "Structural Framing"),
                    new PlacedElementRef(402, "ctx-extra", ctxBox.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None,
                        new Aabb(6, 8, 5, 8, 9, 7), "Walls")
                ])
            ],
            [focusBeam.Ref, ctxBox.Ref]);

        var chunks = new Dictionary<string, byte[]>(StringComparer.OrdinalIgnoreCase) {
            [focusBeam.Ref.Sha256] = focusBeam.Bytes,
            [ctxBox.Ref.Sha256] = ctxBox.Bytes
        };

        var missingSubject = new SubjectExclusion("host-doc", HostPlacement, "beam-absent");
        // Snapshot with a ConfirmedAbsent FocusReading for beam-absent answers and discloses it honestly
        // (while an unobserved focus with NO FocusReading returns Gap(OutsideReach, NeededFocus)).
        var snapshotWithConfirmedAbsent = snapshot with {
            FocusReadings = [new FocusReading(missingSubject, FocusReadingStatus.ConfirmedAbsent)]
        };
        var truncSceneReq = new SceneReplayRequest(
            [new SubjectExclusion("host-doc", HostPlacement, "beam-present"), missingSubject],
            5.0, SceneContextRepresentation.Meshes, MaxTriangles: 14);
        var resp = SpaceReplay.Execute(
            new SpaceReplayRequest(1, snapshotWithConfirmedAbsent,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Scene, Scene: truncSceneReq)),
            chunks);

        Assert.That(resp.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(resp.Scene!.Artifact.Scene.UnavailableElements, Is.GreaterThanOrEqualTo(1));
        Assert.That(resp.Scene.Artifact.Scene.Completeness.LimitReason, Is.EqualTo("output-budget"));
        Assert.That(resp.Scene.Artifact.Scene.OmittedElements, Is.GreaterThan(0));
        Assert.That(resp.Scene.Omissions.Any(g => g.Reason == CoverageReason.Deferred), Is.True);
        Assert.That(resp.Scene.Omissions.Any(g => g.SubjectUniqueId == "beam-absent" && g.Reason == CoverageReason.FailedGeometry), Is.True);

        // Verify SceneProjector.Project directly stamps post-emission FocusOutcomes and Truncated.
        var truncCover = SpaceCoverage.Cover(
            snapshotWithConfirmedAbsent.Basis,
            snapshotWithConfirmedAbsent.SearchedBoxes(),
            new CoverageAsk(
                snapshotWithConfirmedAbsent.Basis,
                new Aabb(0, 0, 0, 12, 12, 12),
                SpaceDetail.Mesh,
                new SpaceCaptureRules([SourceKind.Host], [], [PrimKind.Solid, PrimKind.Mesh], [], [], true),
                AllowDisclosedOmissions: true)).Covered!;
        using var directVerts = new MemoryStream();
        var directRes = SceneProjector.Project(snapshotWithConfirmedAbsent,
            new Dictionary<string, DecodedGeometryChunk>(StringComparer.OrdinalIgnoreCase) {
                [focusBeam.Ref.Sha256] = focusBeam.Decoded,
                [ctxBox.Ref.Sha256] = ctxBox.Decoded
            },
            truncSceneReq, truncCover, directVerts);
        Assert.That(directRes.FocusOutcomes.Any(o => o.Subject.SubjectUniqueId == "beam-present" && o.Kind == FocusOutcomeKind.Drawn), Is.True);
        Assert.That(directRes.FocusOutcomes.Any(o => o.Subject.SubjectUniqueId == "beam-absent" && o.Kind == FocusOutcomeKind.ConfirmedAbsent), Is.True);
        Assert.That(directRes.Truncated, Is.True);
        Assert.That(directRes.LimitReason, Is.EqualTo("output-budget"));
    }

    [Test]
    public void SpaceReplayCache_VerifiesSha256BeforeHit_AndEnforcesTriangleBound() {
        var boxA = EncodeSolidBox("host-doc", 501, "box-a", "Walls", new Aabb(0, 0, 0, 2, 2, 2)); // 12 tris
        var boxB = EncodeSolidBox("host-doc", 502, "box-b", "Walls", new Aabb(4, 0, 0, 6, 2, 2)); // 12 tris
        var reach = new Aabb(-1, -1, -1, 10, 10, 10);
        var sources = new[] { HostObs() };
        var (cacheBasis, cacheBoxes) = BoxFor(reach, sources);
        var snapshot = new SpaceObservationSnapshot(
            1, "obs-cache-1", FixedObservedAt, "space-replay/1", SpatialEvidence.HostInternalFt,
            cacheBasis, cacheBoxes, [],
            [
                new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "host-doc", [
                    new PlacedElementRef(501, "box-a", boxA.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None)
                ])
            ],
            [boxA.Ref]);

        var cache = new SpaceReplayCache(maxTriangles: 12);
        var req = new SpaceReplayRequest(1, snapshot,
            new SpaceReplayQuestion(SpaceReplayQuestionKind.Census, Census: new CensusRequest([-1, -1, -1, 10, 10, 10])));
        var goodChunks = new Dictionary<string, byte[]>(StringComparer.OrdinalIgnoreCase) { [boxA.Ref.Sha256] = boxA.Bytes };

        var r1 = SpaceReplay.Execute(req, goodChunks, cache, stageScene: null);
        Assert.That(r1.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(cache.Misses, Is.EqualTo(1));
        Assert.That(cache.Hits, Is.EqualTo(0));

        var r2 = SpaceReplay.Execute(req, goodChunks, cache, stageScene: null);
        Assert.That(r2.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(cache.Hits, Is.EqualTo(1));

        // Same digest key, same byte length, 1 bit tampered -> MUST fail CorruptChunk (never return warm cached entry!).
        var tampered = (byte[])boxA.Bytes.Clone();
        tampered[^1] ^= 0x01;
        var badChunks = new Dictionary<string, byte[]>(StringComparer.OrdinalIgnoreCase) { [boxA.Ref.Sha256] = tampered };
        var r3 = SpaceReplay.Execute(req, badChunks, cache, stageScene: null);
        Assert.That(r3.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(r3.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.CorruptChunk));

        // Eviction bound: decoding boxB (12 tris) into a 12-tri cache evicts boxA.
        Assert.That(cache.TryGetOrDecodeVerified(boxB.Bytes, boxB.Ref, out _, out _), Is.True);
        Assert.That(cache.RetainedTriangles, Is.LessThanOrEqualTo(12));
        Assert.That(cache.ChunkCount, Is.EqualTo(1));
    }

    [Test]
    public void SpatialEvidence_Summarize_BoundsPayload_AndKeepsHasCompleteCoverageHonest() {
        var reach = new Aabb(0, 0, 0, 10, 10, 10);
        var loaded = HostObs();
        var acq = Enumerable.Range(0, 50)
            .Select(i => new Acquisition(HostPlacement, $"u-{i}", AcquisitionOutcome.Acquired, AcquisitionReason.None))
            .ToArray();
        var complete = new SpatialEvidence(
            "host-doc", 9, FixedObservedAt, SpatialEvidence.HostInternalFt,
            new Resolved([SourceKind.Host], [], [PrimKind.Solid], [], [], reach, [BoxCorners(reach)], SpaceDetail.Mesh, true),
            [loaded], acq, []);

        Assert.That(complete.HasCompleteCoverage(), Is.True);
        var summarized = complete.Summarize();
        Assert.That(summarized.HasCompleteCoverage(), Is.True);
        Assert.That(summarized.Acquisition, Is.Empty);
        Assert.That(summarized.Coverage, Is.Empty);
        Assert.That(summarized.Summary, Is.Not.Null);
        Assert.That(summarized.Summary!.Acquisition.Acquired, Is.EqualTo(50));
        Assert.That(summarized.Summarize(), Is.EqualTo(summarized));

        var gapped = complete with {
            Coverage = Enumerable.Range(0, 25)
                .Select(i => new CoverageGap(HostPlacement, $"u-{i}", CoverageReason.FailedGeometry, 1))
                .ToArray()
        };
        Assert.That(gapped.HasCompleteCoverage(), Is.False);
        var gappedSummary = gapped.Summarize();
        Assert.That(gappedSummary.Coverage.Count, Is.LessThan(25));
        Assert.That(gappedSummary.Summary!.OmittedGaps, Is.GreaterThan(0));
        Assert.That(gappedSummary.HasCompleteCoverage(), Is.False);
        Assert.That((gappedSummary with { Coverage = [] }).HasCompleteCoverage(), Is.False);
        Assert.That(gappedSummary.Summary.Coverage.FailedGeometry, Is.EqualTo(25));
    }
}
