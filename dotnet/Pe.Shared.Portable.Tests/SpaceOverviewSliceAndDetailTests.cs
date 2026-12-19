using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Space;
using Pe.Space;

namespace Pe.Shared.Portable.Tests;

/// <summary>
///     Portable red-before-green proofs for Finding #5 (owner-preland-5):
///     1) Strict mesh ask over overview-only evidence emits acquirable <see cref="SpaceReplayGap.NeededBox" />
///        and <see cref="SpaceReplayGap.NeededDetail" /> on <see cref="SpaceReplayGapKind.BroaderRules" />
///        so live host dispatch acquires mesh detail instead of sticking on <c>broader-rules</c>.
///     2) Composing an earlier partial Overview (with <see cref="AcquisitionOutcome.Deferred" /> elements and
///        deferred omissions) with a later complete Overview lets <see cref="AcquisitionOutcome.Approximate" />
///        dominate <see cref="AcquisitionOutcome.Deferred" /> and never leaks stale deferred omissions.
/// </summary>
[TestFixture]
public sealed class SpaceOverviewSliceAndDetailTests {
    private static readonly Placement HostPlacement = new("host-doc", null);
    private static readonly DocumentOpenFence OpenFence = new("inc-ov5", "open-ov5", 0);
    private static readonly DateTime T0 = new(2026, 12, 18, 8, 10, 0, DateTimeKind.Utc);
    private static readonly double[] Identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    private static readonly Aabb Reach = new(0, 0, 0, 40, 20, 12);

    private static SourceObservation HostObs() {
        var basis = new DocumentBasisRef("host-doc", "host-doc:local", OpenFence, 1);
        return new(HostPlacement, "host-doc",
            new(RevisionKind.Observed, 1, "v1", null, OpenFence, basis),
            Identity, SceneSourceState.Loaded, "");
    }

    private static SpaceCaptureRules OverviewRules() =>
        new([SourceKind.Host], [], [PrimKind.Solid, PrimKind.Mesh], [], [], AcquisitionRequested: false);

    [Test]
    public void OverviewOnlySearchedBoxStrictMeshAskReportsAcquirableNeededBoxAndDetail() {
        var basis = new EvidenceBasis("host-doc", OpenFence, 1, [HostObs()]);
        var overviewSnap = new SpaceObservationSnapshot(
            SpaceReplayProtocol.SchemaVersion,
            "obs-overview-only",
            T0,
            SpaceReplayProtocol.DefaultRuleVersion,
            SpatialEvidence.HostInternalFt,
            basis,
            [new SpaceSearch([Reach], SpaceDetail.Outline, OverviewRules(), [])],
            [],
            [new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "host-doc", [])],
            []);

        var clearance = new SpaceReplayQuestion(
            SpaceReplayQuestionKind.Clearance,
            Clearance: new SweepClearanceRequest(
                Polyline: [[2, 5, 5], [18, 5, 5]],
                WidthFt: 1,
                HeightFt: 1,
                ClearanceFt: 0.25));

        var resp = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, overviewSnap, clearance),
            new Dictionary<string, byte[]>());

        Assert.That(resp.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(resp.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.BroaderRules));
        Assert.That(resp.Gap.NeededBox, Is.Not.Null,
            "Strict mesh query over overview-only evidence must name NeededBox so live dispatch can acquire mesh detail.");
        Assert.That(resp.Gap.NeededDetail, Is.EqualTo(SpaceDetail.Mesh),
            "Strict mesh query over overview-only evidence must name NeededDetail = Mesh.");

        // Curve2D asks cannot be satisfied by revit.detail.space-scene (includeCurves: false), so NeededBox stays null.
        var curveCorridor = new SpaceReplayQuestion(
            SpaceReplayQuestionKind.Corridor,
            Corridor: new CorridorQueryRequest([2, 2, 2, 10, 8, 8],
                Filter: new FilterRequest(Kinds: ["Solid", "Mesh", "Curve2D"])));
        var curveResp = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, overviewSnap, curveCorridor),
            new Dictionary<string, byte[]>());
        Assert.That(curveResp.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(curveResp.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.BroaderRules));
        Assert.That(curveResp.Gap.NeededBox, Is.Null,
            "MeshWithCurves cannot be acquired through revit.detail.space-scene; do not emit an unacquirable NeededBox.");
    }

    [Test]
    public void PriorPartialOverviewNeverPoisonsLaterCompleteOverviewWhenComposed() {
        var basis = new EvidenceBasis("host-doc", OpenFence, 1, [HostObs()]);
        const int totalElements = 120;
        const int partialCutoff = 64;

        var partialElements = new List<PlacedElementRef>(totalElements);
        var partialOmissions = new List<Omission> { new(HostPlacement, null, CoverageReason.Deferred, null) };
        var partialCoverage = new List<CoverageGap>();
        var completeElements = new List<PlacedElementRef>(totalElements);
        var completeCoverage = new List<CoverageGap>();

        for (var i = 0; i < totalElements; i++) {
            var uid = $"el-{i:D3}";
            var box = new Aabb(1 + (i % 30), 1 + (i / 30) * 3, 2, 1.5 + (i % 30), 1.5 + (i / 30) * 3, 3);
            var approxRef = new PlacedElementRef(1000 + i, uid, null, AcquisitionOutcome.Approximate,
                AcquisitionReason.Unsupported, box, "Generic Models");
            completeElements.Add(approxRef);
            completeCoverage.Add(new CoverageGap(HostPlacement, uid, CoverageReason.Approximate, 1));

            if (i < partialCutoff) {
                partialElements.Add(approxRef);
                partialCoverage.Add(new CoverageGap(HostPlacement, uid, CoverageReason.Approximate, 1));
            } else {
                partialElements.Add(new PlacedElementRef(1000 + i, uid, null, AcquisitionOutcome.Deferred,
                    AcquisitionReason.Budget, null, "Generic Models"));
                partialOmissions.Add(new Omission(HostPlacement, uid, CoverageReason.Deferred, null));
                partialCoverage.Add(new CoverageGap(HostPlacement, uid, CoverageReason.Deferred, 1));
            }
        }

        var partialSnap = new SpaceObservationSnapshot(
            SpaceReplayProtocol.SchemaVersion,
            "obs-ov-partial",
            T0,
            SpaceReplayProtocol.DefaultRuleVersion,
            SpatialEvidence.HostInternalFt,
            basis,
            [new SpaceSearch([Reach], SpaceDetail.Outline, OverviewRules(), partialOmissions)],
            partialCoverage,
            [new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "host-doc", partialElements)],
            []);

        var completeSnap = new SpaceObservationSnapshot(
            SpaceReplayProtocol.SchemaVersion,
            "obs-ov-complete",
            T0.AddSeconds(2),
            SpaceReplayProtocol.DefaultRuleVersion,
            SpatialEvidence.HostInternalFt,
            basis,
            [new SpaceSearch([Reach], SpaceDetail.Outline, OverviewRules(), [])],
            completeCoverage,
            [new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "host-doc", completeElements)],
            []);

        var composed = SpaceReplay.Compose([partialSnap, completeSnap]);
        Assert.That(composed.Gap, Is.Null);
        Assert.That(composed.Snapshot!.Sources[0].Elements.All(e => e.Outcome == AcquisitionOutcome.Approximate), Is.True,
            "A complete Overview element (Approximate) must dominate an earlier partial slice's Deferred placeholder.");
        Assert.That(composed.Snapshot.Coverage.Any(g => g.Reason == CoverageReason.Deferred), Is.False,
            "Stale Deferred coverage gaps must be dropped once every element is captured.");

        var sceneReq = new SceneReplayRequest([], 0, SceneContextRepresentation.Overview, Bounds: Reach);
        var resp = SpaceReplay.Execute(
            new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, composed.Snapshot,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Scene, Scene: sceneReq)),
            new Dictionary<string, byte[]>());

        Assert.That(resp.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(resp.Scene!.Artifact.Scene.Completeness.Complete, Is.True,
            "Complete Overview composed after an earlier partial must report Complete = true.");
        Assert.That(resp.Scene.Artifact.Scene.Completeness.DeferredCandidates, Is.EqualTo(0));
        Assert.That(resp.Scene.Artifact.Scene.Elements, Is.EqualTo(totalElements));
        Assert.That(resp.Scene.Omissions.Any(o => o.Reason == CoverageReason.Deferred), Is.False,
            "Clean Overview SearchedBox must not leak Deferred omissions from a superseded partial box.");
    }
}
