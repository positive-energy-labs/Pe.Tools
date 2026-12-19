using NUnit.Framework;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Space;
using Pe.Space;

namespace Pe.Shared.Portable.Tests;

/// <summary>
///     Slice 3 portable proofs for unified Scene evaluation through <see cref="SpaceCoverage.Cover" />,
///     <see cref="FocusReading" />, post-emission <see cref="FocusOutcome" />, and <see cref="SceneCompleteness" />:
///     - Absent focus returns Gap(OutsideReach, NeededFocus) even when unrelated evidence is retained (r-pic-unrelated-suppresses).
///     - Cropped / unresolved / confirmed-absent focus is NEVER Exact / Complete with 0 omissions (r-pic3-focus-cropped-exact, r-pic-unresolved-complete).
///     - Duplicate focus subjects are deduplicated cleanly (r-pic-duplicate-focus).
///     - Overview &amp; focus-only captures answer matching asks without blocking Mesh asks (r-pic-overview-no-answer).
///     - Compose refusal stamps composite observationId on provenance (rev-s1-compose-gap-502).
/// </summary>
public sealed class SceneFocusTruthTests {
    private static readonly DateTime FixedTime = new(2026, 12, 17, 12, 0, 0, DateTimeKind.Utc);
    private static readonly DocumentOpenFence Fence = new("inc-s3", "open-s3", 1);
    private static readonly Placement HostPlacement = new("doc-s3", null);
    private static readonly double[] Identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

    private static SourceObservation HostObs(long rev = 1) => new(
        HostPlacement,
        "doc-s3",
        new(RevisionKind.Observed, rev, $"v{rev}", null, Fence, new("doc-s3", "local", Fence, rev)),
        Identity,
        SceneSourceState.Loaded,
        "");

    private static EncodedGeometryChunk EncodeBox(long id, string uid, Aabb b) {
        var tris = BoxTris(b);
        return SpaceGeometryChunkCodec.Encode(
            new ObservationKey("doc-s3", uid, "v1", RepresentationKind.NativeMesh),
            "Ducts",
            [new PrimRow(0, id, uid, "Ducts", PrimKind.Solid, b, tris.Length)],
            tris,
            GeometryCoordinatePrecision.Float32);
    }

    private static Triangle3[] BoxTris(Aabb b) {
        var p000 = new Vec3(b.MinX, b.MinY, b.MinZ);
        var p100 = new Vec3(b.MaxX, b.MinY, b.MinZ);
        var p110 = new Vec3(b.MaxX, b.MaxY, b.MinZ);
        var p010 = new Vec3(b.MinX, b.MaxY, b.MinZ);
        var p001 = new Vec3(b.MinX, b.MinY, b.MaxZ);
        var p101 = new Vec3(b.MaxX, b.MinY, b.MaxZ);
        var p111 = new Vec3(b.MaxX, b.MaxY, b.MaxZ);
        var p011 = new Vec3(b.MinX, b.MaxY, b.MaxZ);
        return [
            new(p000, p110, p100), new(p000, p010, p110),
            new(p001, p101, p111), new(p001, p111, p011),
            new(p000, p100, p101), new(p000, p101, p001),
            new(p010, p111, p110), new(p010, p011, p111),
            new(p000, p001, p011), new(p000, p011, p010),
            new(p100, p110, p111), new(p100, p111, p101),
        ];
    }

    private static SpaceCaptureRules MeshRules(bool acq = true) =>
        new([SourceKind.Host], [], [PrimKind.Solid, PrimKind.Mesh], [], [], acq);

    private static SubjectExclusion Sub(string uid) => new("doc-s3", HostPlacement, uid);

    [Test]
    public void AbsentFocus_WithUnrelatedRetainedEvidence_ReturnsOutsideReachWithNeededFocus() {
        var other = EncodeBox(101, "duct-other", new Aabb(0, 0, 0, 2, 2, 2));
        var basis = new EvidenceBasis("doc-s3", Fence, 1, [HostObs()]);
        var snapshot = new SpaceObservationSnapshot(
            1, "obs-unrelated", FixedTime, SpaceReplayProtocol.DefaultRuleVersion, SpatialEvidence.HostInternalFt,
            basis,
            [new SpaceSearch([new Aabb(-20, -20, -20, 20, 20, 20)], SpaceDetail.Mesh, MeshRules(), [])],
            [],
            [new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "doc-s3",
                [new PlacedElementRef(101, "duct-other", other.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None, new Aabb(0, 0, 0, 2, 2, 2), "Ducts")])],
            [other.Ref]);

        var chunks = new Dictionary<string, byte[]> { [other.Ref.Sha256] = other.Bytes };
        var resp = SpaceReplay.Execute(
            new SpaceReplayRequest(1, snapshot, new SpaceReplayQuestion(
                SpaceReplayQuestionKind.Scene,
                Scene: new SceneReplayRequest([Sub("duct-missing")], 5, SceneContextRepresentation.Meshes))),
            chunks);

        Assert.That(resp.Status, Is.EqualTo(SpaceReplayStatus.Gap), "Unrelated retained evidence must never answer for an unobserved focus.");
        Assert.That(resp.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.OutsideReach));
        Assert.That(resp.Gap.NeededFocus, Is.Not.Null);
        Assert.That(resp.Gap.NeededFocus!.Subjects.Select(s => s.SubjectUniqueId), Is.EqualTo(new[] { "duct-missing" }));
        Assert.That(resp.Gap.NeededDetail, Is.EqualTo(SpaceDetail.Mesh));
    }

    [Test]
    public void CroppedFocus_IsNeverExactOrCompleteWithZeroOmissions() {
        var focusBox = new Aabb(0, 0, 0, 10, 2, 2);
        var duct = EncodeBox(101, "duct-a", focusBox);
        var basis = new EvidenceBasis("doc-s3", Fence, 1, [HostObs()]);
        var snapshot = new SpaceObservationSnapshot(
            1, "obs-crop", FixedTime, SpaceReplayProtocol.DefaultRuleVersion, SpatialEvidence.HostInternalFt,
            basis,
            [new SpaceSearch([new Aabb(-20, -20, -20, 30, 20, 20)], SpaceDetail.Mesh, MeshRules(), [])],
            [],
            [new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "doc-s3",
                [new PlacedElementRef(101, "duct-a", duct.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None, focusBox, "Ducts")])],
            [duct.Ref],
            FocusReadings: [new FocusReading(Sub("duct-a"), FocusReadingStatus.Present, focusBox)]);

        var chunks = new Dictionary<string, byte[]> { [duct.Ref.Sha256] = duct.Bytes };
        // Explicit Bounds [5..15] clips half of duct-a [0..10].
        var resp = SpaceReplay.Execute(
            new SpaceReplayRequest(1, snapshot, new SpaceReplayQuestion(
                SpaceReplayQuestionKind.Scene,
                Scene: new SceneReplayRequest([Sub("duct-a")], 5, SceneContextRepresentation.Meshes, Bounds: new Aabb(5, -5, -5, 15, 5, 5)))),
            chunks);

        Assert.That(resp.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(resp.Scene!.Artifact.Scene.Completeness.Complete, Is.False, "Cropped focus must never report Complete.");
        Assert.That(resp.Scene.Artifact.Scene.Completeness.Class, Is.EqualTo(SceneCompletenessClass.Limited));
        Assert.That(resp.Scene.Artifact.Scene.Completeness.LimitReason, Is.EqualTo("focus-cropped"));
        Assert.That(resp.Scene.Omissions.Any(o => o.SubjectUniqueId == "duct-a" && o.Reason == CoverageReason.PartialGeometry), Is.True);
        Assert.That(resp.Scene.Artifact.Scene.UnavailableElements, Is.GreaterThanOrEqualTo(1));
    }

    [Test]
    public void UnresolvedElementIds_AreNeverCompleteOrExact() {
        var focusBox = new Aabb(0, 0, 0, 2, 2, 2);
        var duct = EncodeBox(101, "duct-a", focusBox);
        var basis = new EvidenceBasis("doc-s3", Fence, 1, [HostObs()]);
        var snapshot = new SpaceObservationSnapshot(
            1, "obs-unresolved", FixedTime, SpaceReplayProtocol.DefaultRuleVersion, SpatialEvidence.HostInternalFt,
            basis,
            [new SpaceSearch([new Aabb(-10, -10, -10, 12, 12, 12)], SpaceDetail.Mesh, MeshRules(), [])],
            [],
            [new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "doc-s3",
                [new PlacedElementRef(101, "duct-a", duct.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None, focusBox, "Ducts")])],
            [duct.Ref],
            FocusReadings: [new FocusReading(Sub("duct-a"), FocusReadingStatus.Present, focusBox)]);

        var chunks = new Dictionary<string, byte[]> { [duct.Ref.Sha256] = duct.Bytes };
        var partialUnresolved = SpaceReplay.Execute(
            new SpaceReplayRequest(1, snapshot, new SpaceReplayQuestion(
                SpaceReplayQuestionKind.Scene,
                Scene: new SceneReplayRequest([Sub("duct-a")], 5, SceneContextRepresentation.Meshes, UnresolvedElementIds: [999]))),
            chunks);

        Assert.That(partialUnresolved.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(partialUnresolved.Scene!.Artifact.Scene.Completeness.Complete, Is.False);
        Assert.That(partialUnresolved.Scene.Artifact.Scene.Completeness.Class, Is.EqualTo(SceneCompletenessClass.Limited));
        Assert.That(partialUnresolved.Scene.Omissions.Any(o => o.SubjectUniqueId == "element-id:999" && o.Reason == CoverageReason.FailedGeometry), Is.True);

        // All unresolved (no focus, no bounds) returns Omitted gap, never OutsideReach.
        var allUnresolved = SpaceReplay.Execute(
            new SpaceReplayRequest(1, snapshot, new SpaceReplayQuestion(
                SpaceReplayQuestionKind.Scene,
                Scene: new SceneReplayRequest([], 5, SceneContextRepresentation.Meshes, UnresolvedElementIds: [999]))),
            chunks);
        Assert.That(allUnresolved.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(allUnresolved.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.Omitted));
        Assert.That(allUnresolved.Gap.NeededFocus, Is.Null);
    }

    [Test]
    public void DuplicateFocusSubjects_AreDeduplicatedCleanly() {
        var focusBox = new Aabb(0, 0, 0, 2, 2, 2);
        var duct = EncodeBox(101, "duct-a", focusBox);
        var basis = new EvidenceBasis("doc-s3", Fence, 1, [HostObs()]);
        var snapshot = new SpaceObservationSnapshot(
            1, "obs-dup", FixedTime, SpaceReplayProtocol.DefaultRuleVersion, SpatialEvidence.HostInternalFt,
            basis,
            [new SpaceSearch([new Aabb(-10, -10, -10, 12, 12, 12)], SpaceDetail.Mesh, MeshRules(), [])],
            [],
            [new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "doc-s3",
                [new PlacedElementRef(101, "duct-a", duct.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None, focusBox, "Ducts")])],
            [duct.Ref],
            FocusReadings: [new FocusReading(Sub("duct-a"), FocusReadingStatus.Present, focusBox)]);

        var chunks = new Dictionary<string, byte[]> { [duct.Ref.Sha256] = duct.Bytes };
        var resp = SpaceReplay.Execute(
            new SpaceReplayRequest(1, snapshot, new SpaceReplayQuestion(
                SpaceReplayQuestionKind.Scene,
                Scene: new SceneReplayRequest([Sub("duct-a"), Sub("duct-a"), Sub("duct-a")], 5, SceneContextRepresentation.Meshes))),
            chunks);

        Assert.That(resp.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(resp.Scene!.Artifact.Scene.FocusElements, Is.EqualTo(1));
        Assert.That(resp.Scene.Artifact.Scene.RequestedElements, Is.EqualTo(1));
        Assert.That(resp.Scene.Artifact.Scene.Completeness.Class, Is.EqualTo(SceneCompletenessClass.Exact));
    }

    [Test]
    public void OverviewAndFocusOnlyCaptures_AnswerMatchingAsksWithoutBlockingMeshAsks() {
        var focusBox = new Aabb(0, 0, 0, 2, 2, 2);
        var ductMesh = EncodeBox(101, "duct-a", focusBox);
        var basis = new EvidenceBasis("doc-s3", Fence, 1, [HostObs()]);

        var overviewSnap = new SpaceObservationSnapshot(
            1, "obs-overview", FixedTime, SpaceReplayProtocol.DefaultRuleVersion, SpatialEvidence.HostInternalFt,
            basis,
            [new SpaceSearch([new Aabb(-10, -10, -10, 12, 12, 12)], SpaceDetail.Outline, MeshRules(acq: false), [])],
            [],
            [new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "doc-s3",
                [new PlacedElementRef(101, "duct-a", null, AcquisitionOutcome.Approximate, AcquisitionReason.Unsupported, focusBox, "Ducts",
                    OrientedBox: SceneProjector.OverviewBox(focusBox))])],
            [],
            FocusReadings: [new FocusReading(Sub("duct-a"), FocusReadingStatus.Present, focusBox)]);

        var focusOnlySnap = new SpaceObservationSnapshot(
            1, "obs-focus-only", FixedTime, SpaceReplayProtocol.DefaultRuleVersion, SpatialEvidence.HostInternalFt,
            basis,
            [], // Zero searched boxes!
            [],
            [new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "doc-s3",
                [new PlacedElementRef(101, "duct-a", ductMesh.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None, focusBox, "Ducts")])],
            [ductMesh.Ref],
            FocusReadings: [new FocusReading(Sub("duct-a"), FocusReadingStatus.Present, focusBox)]);

        var meshSnap = new SpaceObservationSnapshot(
            1, "obs-mesh", FixedTime, SpaceReplayProtocol.DefaultRuleVersion, SpatialEvidence.HostInternalFt,
            basis,
            [new SpaceSearch([new Aabb(-10, -10, -10, 12, 12, 12)], SpaceDetail.Mesh, MeshRules(), [])],
            [],
            [new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "doc-s3",
                [new PlacedElementRef(101, "duct-a", ductMesh.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None, focusBox, "Ducts")])],
            [ductMesh.Ref],
            FocusReadings: [new FocusReading(Sub("duct-a"), FocusReadingStatus.Present, focusBox)]);

        var emptyChunks = new Dictionary<string, byte[]>();
        var meshChunks = new Dictionary<string, byte[]> { [ductMesh.Ref.Sha256] = ductMesh.Bytes };

        // 1. Overview answers Overview ask (Approximate, never Exact), and refuses Mesh ask with NeededFocus!
        var ovOnOv = SpaceReplay.Execute(
            new SpaceReplayRequest(1, overviewSnap, new SpaceReplayQuestion(
                SpaceReplayQuestionKind.Scene,
                Scene: new SceneReplayRequest([Sub("duct-a")], 5, SceneContextRepresentation.Overview))),
            emptyChunks);
        Assert.That(ovOnOv.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(ovOnOv.Scene!.Artifact.Scene.Completeness.Class, Is.EqualTo(SceneCompletenessClass.Approximate));

        var meshOnOv = SpaceReplay.Execute(
            new SpaceReplayRequest(1, overviewSnap, new SpaceReplayQuestion(
                SpaceReplayQuestionKind.Scene,
                Scene: new SceneReplayRequest([Sub("duct-a")], 5, SceneContextRepresentation.Meshes))),
            emptyChunks);
        Assert.That(meshOnOv.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(meshOnOv.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.OutsideReach));
        Assert.That(meshOnOv.Gap.NeededFocus, Is.Not.Null);

        // 2. Focus-only answers None context (0 searched boxes), refuses Meshes context with NeededBox!
        var noneOnFocus = SpaceReplay.Execute(
            new SpaceReplayRequest(1, focusOnlySnap, new SpaceReplayQuestion(
                SpaceReplayQuestionKind.Scene,
                Scene: new SceneReplayRequest([Sub("duct-a")], 0, SceneContextRepresentation.None))),
            meshChunks);
        Assert.That(noneOnFocus.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(noneOnFocus.Scene!.Artifact.Scene.Completeness.Class, Is.EqualTo(SceneCompletenessClass.Exact));

        var meshOnFocus = SpaceReplay.Execute(
            new SpaceReplayRequest(1, focusOnlySnap, new SpaceReplayQuestion(
                SpaceReplayQuestionKind.Scene,
                Scene: new SceneReplayRequest([Sub("duct-a")], 5, SceneContextRepresentation.Meshes))),
            meshChunks);
        Assert.That(meshOnFocus.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(meshOnFocus.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.OutsideReach));
        Assert.That(meshOnFocus.Gap.NeededBox, Is.EqualTo(focusBox.Expand(5)));

        // 3. Composing Overview + Mesh at the same BasisId answers Mesh cleanly (Overview does NOT block Mesh!).
        var composedMesh = SpaceReplay.Execute(
            new SpaceReplayRequest(1, overviewSnap, new SpaceReplayQuestion(
                SpaceReplayQuestionKind.Scene,
                Scene: new SceneReplayRequest([Sub("duct-a")], 5, SceneContextRepresentation.Meshes)),
                AdditionalSnapshots: [meshSnap]),
            meshChunks);
        Assert.That(composedMesh.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(composedMesh.Scene!.Artifact.Scene.Completeness.Class, Is.EqualTo(SceneCompletenessClass.Exact));
    }

    [Test]
    public void ComposeGap_StampsCompositeObservationIdOnProvenance() {
        var basis1 = new EvidenceBasis("doc-s3", Fence, 1, [HostObs(1)]);
        var basis2 = new EvidenceBasis("doc-s3", Fence, 2, [HostObs(2)]);
        var snap1 = new SpaceObservationSnapshot(1, "obs-1", FixedTime, SpaceReplayProtocol.DefaultRuleVersion,
            SpatialEvidence.HostInternalFt, basis1, [], [], [new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "doc-s3", [])], []);
        var snap2 = new SpaceObservationSnapshot(1, "obs-2", FixedTime, SpaceReplayProtocol.DefaultRuleVersion,
            SpatialEvidence.HostInternalFt, basis2, [], [], [new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "doc-s3", [])], []);

        var resp = SpaceReplay.Execute(
            new SpaceReplayRequest(1, snap1,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Census, Census: new CensusRequest([0, 0, 0, 1, 1, 1])),
                AdditionalSnapshots: [snap2]),
            new Dictionary<string, byte[]>());

        Assert.That(resp.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(resp.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.IncompatibleRevision));
        var expectedComposite = SpaceGeometryChunkCodec.ComputeSha256Hex(System.Text.Encoding.UTF8.GetBytes("obs-1|obs-2"));
        Assert.That(resp.Provenance.ObservationId, Is.EqualTo(expectedComposite));
    }

    [Test]
    public void MultiFocus_OverviewToMeshesAndWiderRadius_RequestsUncoveredFocusInOneRoundWithoutHull() {
        var basis = new EvidenceBasis("doc-s3", Fence, 1, [HostObs(1)]);
        var run = new SceneRun([0, 0, 0], [10, 0, 0], SceneRunShape.Round, null, null, 1, [0, 1, 0]);
        var runBox = run.Bounds();
        var fittingBox = new Aabb(20, 0, 0, 22, 2, 2);
        var ovSearch = new SpaceSearch(
            [runBox.Expand(10), fittingBox.Expand(10)],
            SpaceDetail.Outline,
            new SpaceCaptureRules([SourceKind.Host], [], [PrimKind.Solid, PrimKind.Mesh], [], [], AcquisitionRequested: false),
            []);
        var ovSnap = new SpaceObservationSnapshot(
            1, "obs-ov", FixedTime, SpaceReplayProtocol.DefaultRuleVersion, SpatialEvidence.HostInternalFt,
            basis, [ovSearch], [],
            [new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "doc-s3", [
                new PlacedElementRef(1, "run-1", null, AcquisitionOutcome.Approximate, AcquisitionReason.Unsupported, runBox, "Ducts", Run: run),
                new PlacedElementRef(2, "fit-1", null, AcquisitionOutcome.Approximate, AcquisitionReason.Unsupported, fittingBox, "Duct Fittings", OrientedBox: SceneProjector.OverviewBox(fittingBox))
            ])],
            [],
            FocusReadings: [
                new FocusReading(Sub("run-1"), FocusReadingStatus.Present, runBox),
                new FocusReading(Sub("fit-1"), FocusReadingStatus.Present, fittingBox)
            ]);

        // 1. Overview -> Meshes: run-1 already satisfies focus detail (Run), fit-1 does not.
        // NeededFocus MUST include BOTH so one capture covers run-1's mesh context too (no round-2 hull).
        var upgrade = SpaceReplay.Execute(
            new SpaceReplayRequest(1, ovSnap, new SpaceReplayQuestion(
                SpaceReplayQuestionKind.Scene,
                Scene: new SceneReplayRequest([Sub("run-1"), Sub("fit-1")], 10, SceneContextRepresentation.Meshes))),
            new Dictionary<string, byte[]>());
        Assert.That(upgrade.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(upgrade.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.OutsideReach));
        Assert.That(upgrade.Gap.NeededBox, Is.Null);
        Assert.That(upgrade.Gap.NeededFocus!.Subjects.Select(s => s.SubjectUniqueId), Is.EquivalentTo(new[] { "fit-1", "run-1" }));

        // 2. Wider radius (10 -> 12 ft) with both focus subjects already observed at Meshes:
        // returns NeededFocus for both subjects and NO union hull NeededBox.
        var fitMesh = EncodeBox(2, "fit-1", fittingBox);
        var meshSearch = new SpaceSearch(
            [runBox.Expand(10), fittingBox.Expand(10)],
            SpaceDetail.Mesh,
            new SpaceCaptureRules([SourceKind.Host], [], [PrimKind.Solid, PrimKind.Mesh], [], [], AcquisitionRequested: true),
            []);
        var meshSnap = new SpaceObservationSnapshot(
            1, "obs-mesh", FixedTime, SpaceReplayProtocol.DefaultRuleVersion, SpatialEvidence.HostInternalFt,
            basis, [meshSearch], [],
            [new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "doc-s3", [
                new PlacedElementRef(1, "run-1", null, AcquisitionOutcome.Approximate, AcquisitionReason.Unsupported, runBox, "Ducts", Run: run),
                new PlacedElementRef(2, "fit-1", fitMesh.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None, fittingBox, "Duct Fittings")
            ])],
            [fitMesh.Ref],
            FocusReadings: [
                new FocusReading(Sub("run-1"), FocusReadingStatus.Present, runBox),
                new FocusReading(Sub("fit-1"), FocusReadingStatus.Present, fittingBox)
            ]);
        var wider = SpaceReplay.Execute(
            new SpaceReplayRequest(1, meshSnap, new SpaceReplayQuestion(
                SpaceReplayQuestionKind.Scene,
                Scene: new SceneReplayRequest([Sub("run-1"), Sub("fit-1")], 12, SceneContextRepresentation.Meshes))),
            new Dictionary<string, byte[]> { [fitMesh.Ref.Sha256] = fitMesh.Bytes });
        Assert.That(wider.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(wider.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.OutsideReach));
        Assert.That(wider.Gap.NeededBox, Is.Null);
        Assert.That(wider.Gap.NeededFocus!.Subjects.Select(s => s.SubjectUniqueId), Is.EquivalentTo(new[] { "run-1", "fit-1" }));
    }
}
