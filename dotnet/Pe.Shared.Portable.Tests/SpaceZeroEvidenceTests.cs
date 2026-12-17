using Newtonsoft.Json;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Space;
using Pe.Space;

namespace Pe.Shared.Portable.Tests;

/// <summary>
///     Portable proofs for zero-evidence spatial replay (<see cref="SpaceReplayRequest.Snapshot" /> is null):
///     1) Every box-able question kind returns <see cref="SpaceReplayStatus.Gap" /> with
///        <see cref="SpaceReplayGapKind.OutsideReach" /> and the exact same <see cref="SpaceReplayGap.NeededBox" />
///        that a non-covering snapshot's <see cref="SpaceReplayGapKind.OutsideReach" /> gap names.
///     2) Missing evidence never implies clearance: zero-evidence replay always returns <see cref="SpaceReplayStatus.Gap" />.
///     3) Questions that cannot name a box without evidence (focus-element scenes) return a box-less gap with an explanation.
///     4) Invalid/unsupported questions and malformed zero-evidence requests fail closed with box-less gaps.
/// </summary>
[TestFixture]
public sealed class SpaceZeroEvidenceTests {
    private static readonly Placement HostPlacement = new("host-doc", null);
    private static readonly DocumentOpenFence OpenFence = new("inc-1", "open-1", 0);
    private static readonly DateTime FixedObservedAt = new(2026, 12, 17, 10, 0, 0, DateTimeKind.Utc);
    private static readonly double[] Identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    private static readonly Aabb TinyRemoteReach = new(-1000, -1000, -1000, -999, -999, -999);

    private static SpaceObservationSnapshot BuildSnapshotWithReach(Aabb reach, string obsId = "obs-tiny-remote") {
        var host = new SourceObservation(
            HostPlacement,
            "host-doc",
            new(RevisionKind.Observed, 9, "v1", null, OpenFence, new("host-doc", "local", OpenFence, 9)),
            Identity,
            SceneSourceState.Loaded,
            "1");
        var region = new SearchedRegion(
            "host-doc",
            OpenFence,
            9,
            reach,
            new Resolved(
                [SourceKind.Host],
                [],
                [PrimKind.Solid, PrimKind.Mesh],
                [],
                [],
                reach,
                [BoxCoverage.BoxCorners(reach)],
                SpaceRepresentations.NativeMesh,
                true),
            [],
            [host]);
        return new SpaceObservationSnapshot(
            SpaceReplayProtocol.SchemaVersion,
            obsId,
            FixedObservedAt,
            SpaceReplayProtocol.DefaultRuleVersion,
            SpatialEvidence.HostInternalFt,
            region,
            [],
            [new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "host-doc", [])],
            []);
    }

    private static SpaceObservationSnapshot BuildNonCoveringSnapshot() => BuildSnapshotWithReach(TinyRemoteReach);

    private static void AssertStrictlyOrdered(Aabb box, string label) {
        Assert.That(box.MinX, Is.LessThan(box.MaxX), $"{label}: MinX < MaxX");
        Assert.That(box.MinY, Is.LessThan(box.MaxY), $"{label}: MinY < MaxY");
        Assert.That(box.MinZ, Is.LessThan(box.MaxZ), $"{label}: MinZ < MaxZ");
    }

    private static SpaceReplayResponse ExecuteZeroEvidence(SpaceReplayQuestion question) =>
        SpaceReplay.Execute(
            new SpaceReplayRequest(
                SpaceReplayProtocol.SchemaVersion,
                null,
                question,
                ExpectedDocumentKey: "host-doc",
                ExpectedFence: OpenFence,
                ExpectedRevision: 9),
            new Dictionary<string, byte[]>());

    [Test]
    public void EveryBoxableQuestionKind_ReturnsOutsideReachWithExactRequiredBox_MatchingNonCoveringSnapshot() {
        var regionBox = new Region("box", Box: [0, 0, 0, 32, 20, 12]);
        var routeReq = new RouteRequest(
            [0, 0, 0.5, 32, 20, 11.5],
            new RoutePort([2, 10, 6], [1, 0, 0], 1),
            new RoutePort([30, 10, 6], [-1, 0, 0], 1),
            1.0,
            1.0,
            0.167,
            0.25,
            1);
        var sweepPoints = new[] { new[] { 2.0, 10.0, 6.0 }, new[] { 30.0, 10.0, 6.0 } };
        var expectedSweepScope = new SweepPath([new Vec3(2, 10, 6), new Vec3(30, 10, 6)], 1.0, 2.0, 0.25).Scope;

        var cases = new (string Name, SpaceReplayQuestion Question, Aabb ExpectedBox, bool CompareWithSnapshot)[] {
            (
                "census",
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Census, Census: new CensusRequest([1, 2, 3, 11, 12, 13])),
                new Aabb(1, 2, 3, 11, 12, 13),
                true
            ),
            (
                "slice",
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Slice, Slice: new SliceRequest(regionBox, 6.5, 8.5, MaxPieces: 100)),
                new Aabb(0, 0, 6.5, 32, 20, 8.5),
                true
            ),
            (
                "probe",
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Probe, Probe: new ProbeRequest(regionBox, [15, 10, 4], MaxDistanceFt: 3.5)),
                new Aabb(14.5, 9.5, 0.5, 15.5, 10.5, 7.5),
                true
            ),
            (
                "sweep",
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Sweep, Sweep: new SweepRequest(regionBox, sweepPoints, 1.0, 2.0, 0.25)),
                expectedSweepScope,
                true
            ),
            (
                "clearance",
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Clearance, Clearance: new SweepClearanceRequest(sweepPoints, 1.0, 2.0, 0.25)),
                expectedSweepScope,
                true
            ),
            (
                "route",
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Route, Route: routeReq),
                new Aabb(0, 0, 0.5, 32, 20, 11.5),
                true
            ),
            (
                "containment",
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Containment, Containment: new PointContainmentRequest([12.5, 7.5, 4.25])),
                new Aabb(12.0, 7.0, 3.75, 13.0, 8.0, 4.75),
                true
            ),
            (
                "corridor",
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Corridor, Corridor: new CorridorQueryRequest([4, 5, 6, 14, 15, 16])),
                new Aabb(4, 5, 6, 14, 15, 16),
                true
            ),
            (
                "scene-bounds",
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Scene,
                    Scene: new SceneReplayRequest([], 15, SceneContextRepresentation.Meshes, Bounds: new Aabb(0, 0, 0, 32, 20, 12))),
                new Aabb(0, 0, 0, 32, 20, 12),
                true
            ),
        };

        var remoteSnapshot = BuildNonCoveringSnapshot();
        var emptyChunks = new Dictionary<string, byte[]>();

        foreach (var (name, question, expectedBox, compareWithSnapshot) in cases) {
            var zeroResp = ExecuteZeroEvidence(question);
            Assert.That(zeroResp.Status, Is.EqualTo(SpaceReplayStatus.Gap), $"{name}: missing evidence must never imply Answered");
            Assert.That(zeroResp.Gap, Is.Not.Null, name);
            Assert.That(zeroResp.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.OutsideReach), name);
            Assert.That(zeroResp.Gap.RegionGap, Is.EqualTo(RegionGap.OutsideReach), name);
            Assert.That(zeroResp.Gap.NeededBox, Is.EqualTo(expectedBox), name);
            AssertStrictlyOrdered(zeroResp.Gap.NeededBox!.Value, name);
            Assert.That(zeroResp.Provenance.ObservationId, Is.EqualTo(string.Empty), name);

            if (compareWithSnapshot) {
                var snapResp = SpaceReplay.Execute(
                    new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, remoteSnapshot, question),
                    emptyChunks);
                Assert.That(snapResp.Status, Is.EqualTo(SpaceReplayStatus.Gap), $"{name} snapshot parity");
                Assert.That(snapResp.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.OutsideReach), $"{name} snapshot parity");
                Assert.That(zeroResp.Gap.NeededBox, Is.EqualTo(snapResp.Gap.NeededBox),
                    $"{name}: zero-evidence NeededBox must match non-covering OutsideReach NeededBox");
            }
        }
    }

    [Test]
    public void FocusOnlyScene_WithZeroEvidence_ReturnsBoxlessOutsideReachGap() {
        var focusScene = new SpaceReplayQuestion(
            SpaceReplayQuestionKind.Scene,
            Scene: new SceneReplayRequest(
                [new SubjectExclusion("host-doc", HostPlacement, "beam-1")],
                15,
                SceneContextRepresentation.Meshes,
                Bounds: null));

        var resp = ExecuteZeroEvidence(focusScene);
        Assert.That(resp.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(resp.Gap, Is.Not.Null);
        Assert.That(resp.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.OutsideReach));
        Assert.That(resp.Gap.RegionGap, Is.EqualTo(RegionGap.OutsideReach));
        Assert.That(resp.Gap.NeededBox, Is.Null);
        Assert.That(resp.Gap.Reason, Does.Contain("focus").IgnoreCase);
    }

    [Test]
    public void NonBoxRegionAndInvalidQuestions_WithZeroEvidence_ReturnUnsupportedQuestionWithoutBox() {
        var roomSlice = new SpaceReplayQuestion(
            SpaceReplayQuestionKind.Slice,
            Slice: new SliceRequest(new Region("room", UniqueId: "room-101"), 6.5, 8.5));
        var badSlice = new SpaceReplayQuestion(
            SpaceReplayQuestionKind.Slice,
            Slice: new SliceRequest(new Region("box", Box: [0, 0, 0, 32, 20, 12]), 9.0, 6.0));
        var badSweep = new SpaceReplayQuestion(
            SpaceReplayQuestionKind.Sweep,
            Sweep: new SweepRequest(new Region("box", Box: [0, 0, 0, 10, 10, 10]), [[2, 2, 2], [20, 2, 2]], 1, 1, 0.25));
        var badScene = new SpaceReplayQuestion(
            SpaceReplayQuestionKind.Scene,
            Scene: new SceneReplayRequest([], 15, SceneContextRepresentation.Meshes, Bounds: null));

        foreach (var q in new[] { roomSlice, badSlice, badSweep, badScene }) {
            var resp = ExecuteZeroEvidence(q);
            Assert.That(resp.Status, Is.EqualTo(SpaceReplayStatus.Gap));
            Assert.That(resp.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.UnsupportedQuestion));
            Assert.That(resp.Gap.NeededBox, Is.Null);
        }
    }

    [Test]
    public void ZeroEvidenceRequest_JsonRoundTripAndGuardrails() {
        var settings = SpaceReplayProtocol.CreateJsonSettings();
        var json = """
            {
              "schemaVersion": 1,
              "snapshot": null,
              "question": {
                "kind": "slice",
                "slice": {
                  "region": { "kind": "box", "box": [0, 0, 0, 32, 20, 12] },
                  "z0": 6.5,
                  "z1": 8.5,
                  "maxPieces": 50
                }
              }
            }
            """;
        var parsed = JsonConvert.DeserializeObject<SpaceReplayRequest>(json, settings);
        Assert.That(parsed, Is.Not.Null);
        Assert.That(parsed!.Snapshot, Is.Null);

        var resp = SpaceReplay.Execute(parsed, new Dictionary<string, byte[]>());
        Assert.That(resp.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(resp.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.OutsideReach));
        Assert.That(resp.Gap.NeededBox, Is.EqualTo(new Aabb(0, 0, 6.5, 32, 20, 8.5)));

        // Wrong schema version still fails closed with InvalidSnapshot.
        var badVersion = SpaceReplay.Execute(
            new SpaceReplayRequest(99, null, parsed.Question),
            new Dictionary<string, byte[]>());
        Assert.That(badVersion.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(badVersion.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.InvalidSnapshot));
        Assert.That(badVersion.Gap.NeededBox, Is.Null);

        // Chunks supplied without a snapshot fail closed with InvalidSnapshot.
        var strayChunk = SpaceReplay.Execute(
            parsed,
            new Dictionary<string, byte[]> { [new string('a', 64)] = [1, 2, 3] });
        Assert.That(strayChunk.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(strayChunk.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.InvalidSnapshot));
        Assert.That(strayChunk.Gap.NeededBox, Is.Null);
    }

    [Test]
    public void ProbeContainmentAndDegenerateCensus_NeededBoxIsStrictlyOrderedContainsAskAndAnswersOnReask() {
        var regionBox = new Region("box", Box: [0, 0, 0, 32, 20, 12]);
        var cases = new (string Name, SpaceReplayQuestion Question, Aabb RawAsked)[] {
            (
                "probe",
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Probe,
                    Probe: new ProbeRequest(regionBox, [15, 10, 4], MaxDistanceFt: 3.5)),
                new Aabb(15, 10, 0.5, 15, 10, 7.5)
            ),
            (
                "containment",
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Containment,
                    Containment: new PointContainmentRequest([12.5, 7.5, 4.25])),
                new Aabb(12.5, 7.5, 4.25, 12.5, 7.5, 4.25)
            ),
            (
                "degenerate-census",
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Census,
                    Census: new CensusRequest([10, 0, 0, 10, 20, 12])),
                new Aabb(10, 0, 0, 10, 20, 12)
            ),
        };

        var remoteSnapshot = BuildNonCoveringSnapshot();
        var emptyChunks = new Dictionary<string, byte[]>();

        foreach (var (name, question, rawAsked) in cases) {
            var zeroGap = ExecuteZeroEvidence(question);
            Assert.That(zeroGap.Status, Is.EqualTo(SpaceReplayStatus.Gap), name);
            Assert.That(zeroGap.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.OutsideReach), name);
            var needed = zeroGap.Gap.NeededBox!.Value;
            AssertStrictlyOrdered(needed, $"{name} zero-evidence");
            Assert.That(needed.Contains(rawAsked), Is.True, $"{name}: NeededBox must contain asked geometry");

            var withEvidenceGap = SpaceReplay.Execute(
                new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, remoteSnapshot, question),
                emptyChunks);
            Assert.That(withEvidenceGap.Status, Is.EqualTo(SpaceReplayStatus.Gap), $"{name} with-evidence");
            Assert.That(withEvidenceGap.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.OutsideReach), $"{name} with-evidence");
            Assert.That(withEvidenceGap.Gap.NeededBox, Is.EqualTo(needed),
                $"{name}: with-evidence and zero-evidence NeededBox must match");

            // Capturing exactly NeededBox must cover the question so re-asking answers, not another gap.
            var captured = BuildSnapshotWithReach(needed, $"obs-captured-{name}");
            var reasked = SpaceReplay.Execute(
                new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, captured, question),
                emptyChunks);
            Assert.That(reasked.Status, Is.EqualTo(SpaceReplayStatus.Answered),
                $"{name}: re-asking over NeededBox capture failed with {reasked.Gap?.Kind}: {reasked.Gap?.Reason}");
        }
    }

    [Test]
    public void SpaceReplayGap_MakesDegenerateNeededBoxUnrepresentable() {
        var degenerateColumn = new Aabb(15, 10, 0.5, 15, 10, 7.5);
        var degeneratePoint = new Aabb(1, 2, 3, 1, 2, 3);
        var inverted = new Aabb(5, 0, 0, 1, 2, 3);

        Assert.Throws<ArgumentException>(() =>
            new SpaceReplayGap(SpaceReplayGapKind.OutsideReach, "bad", RegionGap.OutsideReach, NeededBox: degenerateColumn));
        Assert.Throws<ArgumentException>(() =>
            new SpaceReplayGap(SpaceReplayGapKind.OutsideReach, "bad", RegionGap.OutsideReach, NeededBox: degeneratePoint));
        Assert.Throws<ArgumentException>(() =>
            new SpaceReplayGap(SpaceReplayGapKind.OutsideReach, "bad", RegionGap.OutsideReach, NeededBox: inverted));

        var valid = new SpaceReplayGap(SpaceReplayGapKind.OutsideReach, "ok", RegionGap.OutsideReach,
            NeededBox: new Aabb(0, 0, 0, 1, 1, 1));
        Assert.Throws<ArgumentException>(() => _ = valid with { NeededBox = degenerateColumn });
    }
}
