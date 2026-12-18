using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Space;
using Pe.Space;
using Pe.Space.Routing;
using static Pe.Shared.Portable.Tests.SpaceGeometryTests;

namespace Pe.Shared.Portable.Tests;

[TestFixture]
public sealed class SpaceNestedAndCompletenessTests {
    private static readonly Placement Host = new("host-doc", null);
    private static readonly DocumentOpenFence Fence = new("inc-1", "open-1", 0);
    private static readonly RouteRequest Corridor = new(
        [0, 0, 0.5, 32, 20, 11.5],
        new([2, 10, 6], [1, 0, 0], 1),
        new([30, 10, 6], [-1, 0, 0], 1),
        1, 1, 0.167, 0.25, 1);

    private sealed class DocGraphNode {
        public string Key { get; }
        public List<LinkPlacementNode<DocGraphNode>> Links { get; } = [];
        public DocGraphNode(string key) => this.Key = key;
    }

    private static SourceObservation LoadedObservation(Placement placement, string docKey, Frame3 toHost) => new(
        placement,
        docKey,
        new(RevisionKind.Observed, 9, "v1", null, Fence, new(docKey, "source", Fence, 9)),
        toHost.ToMatrix(),
        SceneSourceState.Loaded,
        "");

    private static (SpatialEvidence Evidence, RouteSource<Triangle3>[] Sources) BuildWorldFromGraph(DocGraphNode hostDoc) {
        var discovered = SourceInventory.Discover(hostDoc.Key, hostDoc, d => d.Links);
        var region = new CorridorRouter(Corridor).Corridor;
        double[] reach = (from x in new[] { region.MinX, region.MaxX }
                          from y in new[] { region.MinY, region.MaxY }
                          from z in new[] { region.MinZ, region.MaxZ }
                          from value in new[] { x, y, z } select value).ToArray();

        var observations = new List<SourceObservation> { LoadedObservation(Host, hostDoc.Key, Frame3.Identity) };
        var routeSources = new List<RouteSource<Triangle3>>();
        var acquisitions = new List<Acquisition>();

        var floor = Box(new(-5, -5, -1), new(45, 25, 0), 0);
        var ceiling = Box(new(-5, -5, 12), new(45, 25, 13), 1);
        var hostTris = floor.Concat(ceiling).ToArray();
        var hostRows = new PrimRow[] {
            new(0, 2, "host-floor", "Body", PrimKind.Solid, new(-5, -5, -1, 45, 25, 0), floor.Length),
            new(0, 3, "host-ceiling", "Body", PrimKind.Solid, new(-5, -5, 12, 45, 25, 13), ceiling.Length),
        };
        routeSources.Add(new(0, SourceKind.Host, Host, hostDoc.Key, hostRows, hostTris));
        acquisitions.AddRange(hostRows.Select(r => new Acquisition(Host, r.UniqueId, AcquisitionOutcome.Acquired, AcquisitionReason.None)));

        var sourceIndex = 1;
        foreach (var loaded in discovered.Loaded) {
            var placement = new Placement(hostDoc.Key, loaded.PlacementChainUniqueId);
            observations.Add(LoadedObservation(placement, loaded.DocumentKey, loaded.ToHost));
            routeSources.Add(new(sourceIndex++, SourceKind.RevitLink, placement, loaded.DocumentKey, [], []));
        }
        observations.AddRange(SourceInventory.UnreadObservations(hostDoc.Key, discovered.Unread));

        var omissions = SourceInventory.UnreadOmissions(observations).ToArray();
        var coverage = SourceInventory.UnreadCoverageGaps(observations).ToArray();
        var sourceKinds = routeSources.Select(s => s.Kind).Distinct().ToArray();
        var resolved = new Resolved(sourceKinds, ["Body"], [PrimKind.Solid, PrimKind.Mesh], [], [], region, [reach]);
        var evidence = new SpatialEvidence(hostDoc.Key, 9, DateTime.UtcNow, SpatialEvidence.HostInternalFt,
            resolved, observations, acquisitions, coverage) {
            SearchedRegion = new(hostDoc.Key, Fence, 9, region, resolved with { Categories = [] }, omissions, observations)
        };
        return (evidence, routeSources.ToArray());
    }

    [Test]
    public void NestedAttachedLinkInsideLoadedLinkCannotCertifyClearAndDisclosesNestedOmission() {
        var nested = new DocGraphNode("nested-doc");
        var middle = new DocGraphNode("middle-doc");
        var host = new DocGraphNode("host-doc");

        // 90-deg rotation around Z translated by (10, 5, 0) for middle in host.
        var middleToHost = new Frame3(new(10, 5, 0), new(0, 1, 0), new(-1, 0, 0), new(0, 0, 1));
        // Translation (3, 4, 2) for nested in middle.
        var nestedToMiddle = new Frame3(new(3, 4, 2), Vec3.UnitX, Vec3.UnitY, Vec3.UnitZ);

        middle.Links.Add(new LinkPlacementNode<DocGraphNode>(
            200, "nested-uid", "NestedUnit.rvt", SceneSourceState.Loaded,
            LinkAttachmentKind.Attachment, nestedToMiddle, nested, nested.Key));
        host.Links.Add(new LinkPlacementNode<DocGraphNode>(
            100, "middle-uid", "MiddleArch.rvt", SceneSourceState.Loaded,
            LinkAttachmentKind.Attachment, middleToHost, middle, middle.Key));

        var (evidence, sources) = BuildWorldFromGraph(host);
        var router = new CorridorRouter(Corridor);
        var answer = router.Solve(evidence, sources, () => evidence.Sources);

        Assert.That(answer.Certified, Is.Empty, "A nested attached link must never let a route certify CLEAR.");
        Assert.That(answer.Advisory, Is.Not.Empty);
        Assert.That(answer.Advisory.All(o => o.Verdict == RouteVerdict.Unknown), Is.True);
        Assert.That(answer.Advisory[0].Reason, Does.Contain("Nested"));

        var expectedPlacement = new Placement("host-doc", "middle-uid/nested-uid");
        var omission = evidence.SearchedRegion!.Omissions.Single(o => o.Placement == expectedPlacement);
        Assert.That(omission.Reason, Is.EqualTo(CoverageReason.Nested));
        Assert.That(omission.Box, Is.Null);

        var gap = evidence.Coverage.Single(g => g.Placement == expectedPlacement);
        Assert.That(gap.Reason, Is.EqualTo(CoverageReason.Nested));

        var nestedObs = evidence.Sources.Single(s => s.Placement == expectedPlacement);
        Assert.That(nestedObs.Availability, Is.EqualTo(SceneSourceState.Unavailable));
        Assert.That(nestedObs.Revision.Reason, Is.EqualTo(RevisionUnavailableReason.Nested));
        // Verify composed transform: middleToHost.Point(nestedToMiddle.Origin) = (10,5,0) + (0,3,0) + (-4,0,0) + (0,0,2) = (6, 8, 2).
        Assert.That(Frame3.TryFromMatrix(nestedObs.ToHost, out var composed), Is.True);
        Assert.That(composed.Origin, Is.EqualTo(new Vec3(6, 8, 2)));
        Assert.That(composed.Point(new(1, 0, 0)), Is.EqualTo(middleToHost.Point(nestedToMiddle.Point(new(1, 0, 0)))));

        // Picture completeness must also mark the scene Limited with reason "nested".
        var completeness = SceneCompleteness.From(evidence, 0, 0, null);
        Assert.That(completeness.Complete, Is.False);
        Assert.That(completeness.Class, Is.EqualTo(SceneCompletenessClass.Limited));
        Assert.That(completeness.LimitReason, Is.EqualTo("nested"));
    }

    [Test]
    public void NestedOverlayLinkInsideLoadedLinkIsNotBroughtIntoHostAndDoesNotWithholdClear() {
        var overlay = new DocGraphNode("overlay-doc");
        var middle = new DocGraphNode("middle-doc");
        var host = new DocGraphNode("host-doc");

        middle.Links.Add(new LinkPlacementNode<DocGraphNode>(
            200, "overlay-uid", "OverlayRef.rvt", SceneSourceState.Unloaded,
            LinkAttachmentKind.Overlay, Frame3.Identity, overlay, overlay.Key));
        host.Links.Add(new LinkPlacementNode<DocGraphNode>(
            100, "middle-uid", "MiddleArch.rvt", SceneSourceState.Loaded,
            LinkAttachmentKind.Attachment, Frame3.Identity, middle, middle.Key));

        var (evidence, sources) = BuildWorldFromGraph(host);
        Assert.That(evidence.Coverage, Is.Empty);
        Assert.That(evidence.SearchedRegion!.Omissions, Is.Empty);

        var answer = new CorridorRouter(Corridor).Solve(evidence, sources, () => evidence.Sources);
        Assert.That(answer.Certified, Has.Count.EqualTo(1));
        Assert.That(answer.Certified[0].Verdict, Is.EqualTo(RouteVerdict.Clear));
    }

    [Test]
    public void RecursiveDiscoveryGuardsCyclesDepthAndMultipleHostPlacements() {
        // Cycle: host -> A -> B -> A, plus host placing A twice (a1 and a2).
        var host = new DocGraphNode("host-doc");
        var a = new DocGraphNode("doc-a");
        var b = new DocGraphNode("doc-b");

        a.Links.Add(new LinkPlacementNode<DocGraphNode>(
            10, "b-in-a", "B.rvt", SceneSourceState.Loaded, LinkAttachmentKind.Attachment,
            new Frame3(new(2, 0, 0), Vec3.UnitX, Vec3.UnitY, Vec3.UnitZ), b, b.Key));
        b.Links.Add(new LinkPlacementNode<DocGraphNode>(
            20, "a-in-b", "A.rvt", SceneSourceState.Loaded, LinkAttachmentKind.Attachment,
            new Frame3(new(0, 3, 0), Vec3.UnitX, Vec3.UnitY, Vec3.UnitZ), a, a.Key));

        host.Links.Add(new LinkPlacementNode<DocGraphNode>(
            1, "a-1", "A.rvt", SceneSourceState.Loaded, LinkAttachmentKind.Attachment,
            new Frame3(new(10, 0, 0), Vec3.UnitX, Vec3.UnitY, Vec3.UnitZ), a, a.Key));
        host.Links.Add(new LinkPlacementNode<DocGraphNode>(
            2, "a-2", "A.rvt", SceneSourceState.Loaded, LinkAttachmentKind.Attachment,
            new Frame3(new(20, 0, 0), Vec3.UnitX, Vec3.UnitY, Vec3.UnitZ), a, a.Key));

        var discovered = SourceInventory.Discover(host.Key, host, d => d.Links);
        Assert.That(discovered.Loaded.Select(l => l.PlacementChainUniqueId), Is.EqualTo(new[] { "a-1", "a-2" }));
        Assert.That(discovered.Unread.Select(u => u.PlacementChainUniqueId), Is.EqualTo(new[] {
            "a-1/b-in-a", "a-1/b-in-a/a-in-b",
            "a-2/b-in-a", "a-2/b-in-a/a-in-b"
        }));
        Assert.That(discovered.Unread.All(u => u.Reason == CoverageReason.Nested && u.LinkInstanceId is null), Is.True);
        Assert.That(discovered.Unread.Single(u => u.PlacementChainUniqueId == "a-1/b-in-a").ToHost.Origin, Is.EqualTo(new Vec3(12, 0, 0)));
        Assert.That(discovered.Unread.Single(u => u.PlacementChainUniqueId == "a-2/b-in-a").ToHost.Origin, Is.EqualTo(new Vec3(22, 0, 0)));

        // Depth limit guard on an acyclic deep chain (depth 5 with maxDepth 2).
        var deepHost = new DocGraphNode("deep-host");
        var prev = deepHost;
        for (var i = 0; i < 5; i++) {
            var next = new DocGraphNode($"doc-{i}");
            prev.Links.Add(new LinkPlacementNode<DocGraphNode>(
                i + 1, $"u-{i}", $"L{i}.rvt", SceneSourceState.Loaded, LinkAttachmentKind.Attachment,
                Frame3.Identity, next, next.Key));
            prev = next;
        }
        var capped = SourceInventory.Discover(deepHost.Key, deepHost, d => d.Links, maxDepth: 2);
        Assert.That(capped.Loaded.Select(l => l.PlacementChainUniqueId), Is.EqualTo(new[] { "u-0" }));
        Assert.That(capped.Unread.Select(u => u.PlacementChainUniqueId), Is.EqualTo(new[] { "u-0/u-1", "u-0/u-1/u-2" }));
    }

    [Test]
    public void SceneCompletenessNamesApproximateAcquisitionsAsTheirOwnClassMatchingRouteUncertainty() {
        var host = new DocGraphNode("host-doc");
        var (exactEvidence, sources) = BuildWorldFromGraph(host);

        // 1. Exact native geometry: Class == Exact, Complete == true, Route == CLEAR.
        var exact = SceneCompleteness.From(exactEvidence, 0, 0, null);
        Assert.That(exact.Complete, Is.True);
        Assert.That(exact.Class, Is.EqualTo(SceneCompletenessClass.Exact));
        Assert.That(exact.ApproximateElements, Is.Zero);
        Assert.That(exact.LimitReason, Is.Null);
        Assert.That(new CorridorRouter(Corridor).Solve(exactEvidence, sources, () => exactEvidence.Sources).Certified, Has.Count.EqualTo(1));

        // 2. Approximate acquisitions (e.g. runs / oriented boxes / overview bounds):
        //    Picture classifies as Approximate (never Exact) with explicit count; Pea route treats as UNKNOWN.
        var approxEvidence = exactEvidence with {
            Acquisition = [
                exactEvidence.Acquisition[0] with { Outcome = AcquisitionOutcome.Approximate, Reason = AcquisitionReason.Unsupported },
                exactEvidence.Acquisition[1]
            ],
            Coverage = [new CoverageGap(Host, "host-floor", CoverageReason.Approximate, 1)]
        };
        var approx = SceneCompleteness.From(approxEvidence, 0, 0, null);
        Assert.That(approx.Complete, Is.True);
        Assert.That(approx.Class, Is.EqualTo(SceneCompletenessClass.Approximate));
        Assert.That(approx.ApproximateElements, Is.EqualTo(1));
        Assert.That(approx.LimitReason, Is.Null);

        var approxRoute = new CorridorRouter(Corridor).Solve(approxEvidence, sources, () => approxEvidence.Sources);
        Assert.That(approxRoute.Certified, Is.Empty, "Route treats Approximate as uncertain; picture completeness must not claim Exact.");
        Assert.That(approxRoute.Advisory.All(o => o.Verdict == RouteVerdict.Unknown), Is.True);

        // 3. Hard coverage gap (nested or budget limit) with approximate elements -> Class == Limited, keeps ApproximateElements count.
        var nestedApproxEvidence = approxEvidence with {
            Coverage = [
                new CoverageGap(Host, "host-floor", CoverageReason.Approximate, 1),
                new CoverageGap(new Placement("host-doc", "l1/n1"), null, CoverageReason.Nested, 1)
            ]
        };
        var nestedLimited = SceneCompleteness.From(nestedApproxEvidence, 0, 0, null);
        Assert.That(nestedLimited.Complete, Is.False);
        Assert.That(nestedLimited.Class, Is.EqualTo(SceneCompletenessClass.Limited));
        Assert.That(nestedLimited.LimitReason, Is.EqualTo("nested"));
        Assert.That(nestedLimited.ApproximateElements, Is.EqualTo(1));

        var budgetLimited = SceneCompleteness.From(approxEvidence, 4, 2, "output-budget");
        Assert.That(budgetLimited.Complete, Is.False);
        Assert.That(budgetLimited.Class, Is.EqualTo(SceneCompletenessClass.Limited));
        Assert.That(budgetLimited.LimitReason, Is.EqualTo("output-budget"));
        Assert.That(budgetLimited.ApproximateElements, Is.EqualTo(1));
        Assert.That(budgetLimited.DeferredCandidates, Is.EqualTo(4));
        Assert.That(budgetLimited.AcquisitionLimitedElements, Is.EqualTo(2));

        // SceneEvidence.From also counts Nested coverage gaps.
        var sceneEv = SceneEvidence.From(nestedApproxEvidence, new SceneArtifactReference("id", "/url", 100));
        Assert.That(sceneEv.Summary.Coverage.Approximate, Is.EqualTo(1));
        Assert.That(sceneEv.Summary.Coverage.Nested, Is.EqualTo(1));
    }

    [Test]
    public void NestedPlacementPassesBasisValidationButWithholdsRegionReuseAndOfflineReplay() {
        var nested = new DocGraphNode("nested-doc");
        var middle = new DocGraphNode("middle-doc");
        var host = new DocGraphNode("host-doc");
        middle.Links.Add(new LinkPlacementNode<DocGraphNode>(
            200, "nested-uid", "NestedUnit.rvt", SceneSourceState.Loaded,
            LinkAttachmentKind.Attachment, Frame3.Identity, nested, nested.Key));
        host.Links.Add(new LinkPlacementNode<DocGraphNode>(
            100, "middle-uid", "MiddleArch.rvt", SceneSourceState.Loaded,
            LinkAttachmentKind.Attachment, Frame3.Identity, middle, middle.Key));

        var (evidence, _) = BuildWorldFromGraph(host);
        var region = evidence.SearchedRegion!;
        Assert.That(SourceObservations.HasBasis(evidence.Sources, host.Key, 9, Fence), Is.True);
        Assert.DoesNotThrow(() => evidence.RequireBasis(host.Key, 9, Fence));

        // SpaceCoverage.Cover refuses any question over a region with a nested omission.
        var asked = region with { Omissions = [] };
        Assert.That(SpaceCoverage.Cover(region.ToBasis(), region.ToSearchedBoxes(), asked.ToCoverageAsk()).Gap?.RegionGap,
            Is.EqualTo(RegionGap.IncompleteInterval));

        // Offline replay refuses a snapshot with a nested attached link.
        var snapshot = new SpaceObservationSnapshot(
            SpaceReplayProtocol.SchemaVersion,
            "obs-nested",
            DateTime.UtcNow,
            SpaceReplayProtocol.DefaultRuleVersion,
            SpatialEvidence.HostInternalFt,
            region.ToBasis(),
            region.ToSearchedBoxes().Select(sb => new SpaceSearch([sb.Box], sb.Detail, sb.Rules, sb.Omissions)).ToArray(),
            evidence.Coverage,
            [
                new PlacedSourceSnapshot(0, SourceKind.Host, Host, host.Key, []),
                new PlacedSourceSnapshot(1, SourceKind.RevitLink, new Placement(host.Key, "middle-uid"), middle.Key, []),
                new PlacedSourceSnapshot(2, SourceKind.RevitLink, new Placement(host.Key, "middle-uid/nested-uid"), null, []),
            ],
            []);
        var replay = SpaceReplay.Execute(
            new SpaceReplayRequest(
                SpaceReplayProtocol.SchemaVersion,
                snapshot,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Route, Route: Corridor)),
            new Dictionary<string, byte[]>());
        Assert.That(replay.Status, Is.EqualTo(SpaceReplayStatus.Gap));
        Assert.That(replay.Gap, Is.Not.Null);
        Assert.That(replay.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.UnloadedSource));
        Assert.That(replay.Gap.Reason, Does.Contain("nested attached link"));
    }
}
