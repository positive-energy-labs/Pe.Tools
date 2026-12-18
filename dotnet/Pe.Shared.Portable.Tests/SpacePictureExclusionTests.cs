using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Space;
using Pe.Space;
using static Pe.Shared.Portable.Tests.SpaceGeometryTests;

namespace Pe.Shared.Portable.Tests;

/// <summary>
///     Portable red-before-green proofs for Finding #2 (owner-preland-2):
///     captured obstacles and advertised <see cref="SearchedBox" /> rules must agree so a strict
///     clearance query can never certify <see cref="SweepClearanceVerdict.FullClear" /> over an
///     obstacle that <c>SpaceWorld.Prepare</c> includes.
/// </summary>
[TestFixture]
public sealed class SpacePictureExclusionTests {
    private static readonly Placement HostPlacement = new("host-doc", null);
    private static readonly DocumentOpenFence OpenFence = new("inc-exc", "open-exc", 0);
    private static readonly DateTime T0 = new(2026, 12, 18, 8, 0, 0, DateTimeKind.Utc);
    private static readonly double[] Identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    private static readonly Aabb CorridorReach = new(0, 0, 0, 20, 10, 10);
    private static readonly Aabb BlockingBox = new(9, 4, 4, 11, 6, 6);

    private static SourceObservation HostObs() {
        var basis = new DocumentBasisRef("host-doc", "host-doc:local", OpenFence, 1);
        return new(HostPlacement, "host-doc",
            new(RevisionKind.Observed, 1, "v1", null, OpenFence, basis),
            Identity, SceneSourceState.Loaded, "");
    }

    private static EncodedGeometryChunk EncodeObstacle(long id, string uid, string category) {
        var tris = Box(new(BlockingBox.MinX, BlockingBox.MinY, BlockingBox.MinZ),
            new(BlockingBox.MaxX, BlockingBox.MaxY, BlockingBox.MaxZ), 0);
        var row = new PrimRow(0, id, uid, category, PrimKind.Solid, BlockingBox, tris.Length);
        var key = new ObservationKey("host-doc", uid, "ver-1", RepresentationKind.NativeMesh);
        return SpaceGeometryChunkCodec.Encode(key, category, [row], tris, GeometryCoordinatePrecision.Float64);
    }

    private static SpaceReplayQuestion StraightClearance() => new(
        SpaceReplayQuestionKind.Clearance,
        Clearance: new SweepClearanceRequest(
            Polyline: [[2, 5, 5], [18, 5, 5]],
            WidthFt: 1,
            HeightFt: 1,
            ClearanceFt: 0.25));

    private static (SpaceObservationSnapshot Snapshot, Dictionary<string, byte[]> Chunks) BuildSnapshot(
        string obsId,
        SpaceCaptureRules rules,
        EncodedGeometryChunk? obstacle
    ) {
        var basis = new EvidenceBasis("host-doc", OpenFence, 1, [HostObs()]);
        var elements = obstacle is null
            ? Array.Empty<PlacedElementRef>()
            : [new PlacedElementRef(101, obstacle.Ref.Key.UniqueId, obstacle.Ref.Sha256,
                AcquisitionOutcome.Acquired, AcquisitionReason.None, BlockingBox, obstacle.Ref.Category)];
        var chunks = obstacle is null ? Array.Empty<GeometryChunkRef>() : [obstacle.Ref];
        var snap = new SpaceObservationSnapshot(
            SpaceReplayProtocol.SchemaVersion,
            obsId,
            T0,
            SpaceReplayProtocol.DefaultRuleVersion,
            SpatialEvidence.HostInternalFt,
            basis,
            [new SearchedBox(CorridorReach, SpaceDetail.Mesh, rules, [])],
            [],
            [new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "host-doc", elements)],
            chunks);
        var bytes = obstacle is null
            ? new Dictionary<string, byte[]>(StringComparer.OrdinalIgnoreCase)
            : new Dictionary<string, byte[]>(StringComparer.OrdinalIgnoreCase) { [obstacle.Ref.Sha256] = obstacle.Bytes };
        return (snap, bytes);
    }

    [TestCase("cad", "Import Symbol")]
    [TestCase("site", "Mass")]
    [TestCase("planting", "Planting")]
    [TestCase("beam-system", "Structural Beam Systems")]
    public void SceneCapturePolicyAndRulesNeverCertifyFullClearOverWorldObstacle(string elementClass, string category) {
        var obstacle = EncodeObstacle(101, $"obs-{elementClass}", category);

        // SpaceWorld.Prepare includes this obstacle class and proves the corridor is blocked.
        Assert.That(SpaceCapturePolicy.IncludesInWorld(elementClass), Is.True,
            $"SpaceWorld.Prepare includes '{elementClass}' obstacles.");
        var worldRules = new SpaceCaptureRules([SourceKind.Host], [], [PrimKind.Solid, PrimKind.Mesh], [], [], true);
        var (worldSnap, worldChunks) = BuildSnapshot($"world-{elementClass}", worldRules, obstacle);
        var worldAnswer = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, worldSnap, StraightClearance()),
            worldChunks);
        Assert.That(worldAnswer.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(worldAnswer.Clearance!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullBlocked));

        // Scene.Capture filters by SpaceCapturePolicy.IncludesInScene and stamps BuildSceneCaptureRules.
        var includedInScene = SpaceCapturePolicy.IncludesInScene(elementClass);
        var sceneRules = SpaceCapturePolicy.BuildSceneCaptureRules([SourceKind.Host], SpaceDetail.Mesh);
        var (sceneSnap, sceneChunks) = BuildSnapshot($"scene-{elementClass}", sceneRules, includedInScene ? obstacle : null);
        var sceneAnswer = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, sceneSnap, StraightClearance()),
            sceneChunks);

        if (includedInScene) {
            Assert.That(sceneAnswer.Status, Is.EqualTo(SpaceReplayStatus.Answered));
            Assert.That(sceneAnswer.Clearance!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullBlocked),
                $"Captured '{elementClass}' obstacle must block clearance.");
        } else {
            Assert.That(sceneAnswer.Status, Is.EqualTo(SpaceReplayStatus.Gap),
                $"Scene capture that excluded '{elementClass}' must refuse strict clearance, never certify FullClear.");
            Assert.That(sceneAnswer.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.BroaderRules));
        }
    }

    [Test]
    public void ExcludedClassesInSearchedBoxRulesRefuseStrictClearanceWithBroaderRules() {
        var restrictedRules = new SpaceCaptureRules(
            [SourceKind.Host],
            [],
            [PrimKind.Solid, PrimKind.Mesh],
            [],
            [],
            AcquisitionRequested: true,
            ExcludedClasses: ["cad", "beam-system", "planting", "site"]);
        var (snap, chunks) = BuildSnapshot("picture-excluded", restrictedRules, obstacle: null);

        var response = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, snap, StraightClearance()),
            chunks);

        Assert.That(response.Status, Is.EqualTo(SpaceReplayStatus.Gap),
            "A searched box that excluded obstacle classes must NEVER certify FullClear on a strict query.");
        Assert.That(response.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.BroaderRules));
    }
}
