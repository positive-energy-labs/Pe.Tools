using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Space;
using Pe.Space;
using Pe.Space.Routing;
using static Pe.Shared.Portable.Tests.SpaceGeometryTests;

namespace Pe.Shared.Portable.Tests.PlacementBuild;

/// <summary>
///     Failure Exercise #4 (portable CorridorRouter proofs, zero mocks):
///     A route's mating terminal is exempt ONLY on the final straight run arriving along the connector's true outward
///     axis from outside, and ONLY behind the connector face plane. Every loop-back, bend intrusion, reversed approach,
///     front protrusion, or trunk/sibling pass-through is refused and never reads CLEAR.
/// </summary>
public sealed class PlacementTerminalLoopTests {
    private static readonly Pe.Shared.RevitData.Space.Placement Host = new("doc", null);
    private static readonly DocumentOpenFence Fence = new("inc-fe4", "open-1", 0);
    private static readonly SourceObservation Observation = new(Host, "doc",
        new(RevisionKind.Observed, 5, null, null, Fence, new("doc", "src", Fence, 5)),
        [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], SceneSourceState.Loaded, "1");

    private const double DuctDia = 8d / 12;
    private const double ClearanceFt = 2d / 12;

    // Tall upward-facing terminal (body-10) at x=10, y=10, z=[1.5, 6.0]; connector on top face at (10,10,6) facing +Z.
    private static readonly Aabb TopTerminalBox = new(9.5, 9.5, 1.5, 10.5, 10.5, 6.0);
    private static readonly SubjectExclusion TopTerminalSubject = new("doc", Host, "body-10");
    private static readonly double[] TopConnectorOrigin = [10, 10, 6.0];

    // Side-facing terminal (body-20) at x=[9.5, 10.5], y=[9.5, 10.5], z=[5.5, 6.5]; connector on +X face at (10.5,10,6) facing +X.
    private static readonly Aabb SideTerminalBox = new(9.5, 9.5, 5.5, 10.5, 10.5, 6.5);
    private static readonly SubjectExclusion SideTerminalSubject = new("doc", Host, "body-20");
    private static readonly double[] SideConnectorOrigin = [10.5, 10, 6.0];

    private sealed record Scene(SpatialEvidence Evidence, RouteSource<Triangle3> Source) {
        public RouteAnswer Check(RouteRequest request, SubjectExclusion? matingTerminal = null, double[]? connectorOrigin = null) =>
            matingTerminal is { } term && connectorOrigin is not null
                ? new CorridorRouter(request, [], new TerminalApproach(term, connectorOrigin))
                    .Solve(this.Evidence, [this.Source], () => this.Evidence.Sources)
                : new CorridorRouter(request)
                    .Solve(this.Evidence, [this.Source], () => this.Evidence.Sources);
    }

    private static Scene BuildScene(RouteRequest request, params (long Id, Aabb Box)[] bodies) {
        var triangles = new List<Triangle3>();
        var rows = new List<PrimRow>();
        foreach (var (id, b) in bodies) {
            var faces = Box(new(b.MinX, b.MinY, b.MinZ), new(b.MaxX, b.MaxY, b.MaxZ), rows.Count);
            triangles.AddRange(faces);
            var extent = faces.Aggregate(Aabb.Empty, (a, t) => a.Include(t.A).Include(t.B).Include(t.C));
            rows.Add(new(0, id, $"body-{id}", "Air Terminals", PrimKind.Solid, extent, faces.Length));
        }

        var region = new CorridorRouter(request).Corridor;
        double[] reach = (from x in new[] { region.MinX, region.MaxX }
                          from y in new[] { region.MinY, region.MaxY }
                          from z in new[] { region.MinZ, region.MaxZ }
                          from value in new[] { x, y, z }
                          select value).ToArray();
        var resolved = new Resolved([SourceKind.Host], ["Air Terminals"], [PrimKind.Solid, PrimKind.Mesh], [], [], region, [reach]);
        var evidence = new SpatialEvidence("doc", 5, DateTime.UtcNow, SpatialEvidence.HostInternalFt, resolved, [Observation],
            rows.Select(r => new Acquisition(Host, r.UniqueId, AcquisitionOutcome.Acquired, AcquisitionReason.None)).ToArray(), []) {
            SearchedRegion = new("doc", Fence, 5, region, resolved with { Categories = [] }, [], [Observation])
        };
        return new(evidence, new(0, SourceKind.Host, Host, "doc", [.. rows], [.. triangles]));
    }

    private static RouteRequest BranchRequest(double[][] polyline, double[] toOrigin, double[] toOutward) {
        var startAxis = UnitAxis(polyline[0], polyline[1]);
        var corridor = CorridorRouter.Around([.. polyline, toOrigin], DuctDia, ClearanceFt, 0.5);
        return new RouteRequest(
            corridor,
            new RoutePort(polyline[0], startAxis, 0.25),
            new RoutePort(toOrigin, toOutward, 0.25),
            DuctDia,
            DuctDia,
            ClearanceFt,
            0.5,
            1,
            CheckPolyline: polyline);
    }

    private static double[] UnitAxis(double[] a, double[] b) {
        var d = new[] { b[0] - a[0], b[1] - a[1], b[2] - a[2] };
        var i = Enumerable.Range(0, 3).OrderByDescending(k => Math.Abs(d[k])).First();
        var axis = new double[3];
        axis[i] = Math.Sign(d[i]);
        return axis;
    }

    [Test]
    public void FE4_1_EarlierBranchSegmentLoopingBackThroughConnectedTerminal_IsBlockedNamingTerminal() {
        // Segment 0 runs straight through the terminal's lower body at z=3 before rising and landing from above.
        double[][] loopThrough = [[10, 2, 3], [10, 14, 3], [10, 14, 9], [10, 10, 9], TopConnectorOrigin];
        var req = BranchRequest(loopThrough, TopConnectorOrigin, [0, 0, 1]);
        var answer = BuildScene(req, (10, TopTerminalBox)).Check(req, TopTerminalSubject, TopConnectorOrigin);

        Assert.That(answer.Certified, Is.Empty);
        var option = answer.Advisory.Single();
        Assert.That(option.Verdict, Is.EqualTo(RouteVerdict.Blocked));
        Assert.That(option.Obstacle, Is.EqualTo(TopTerminalSubject));
        Assert.That(option.Index, Is.Zero, "first segment passes through the terminal body");
    }

    [Test]
    public void FE4_2_BendBoxIntrudingIntoConnectedTerminalBody_IsBlockedNamingTerminal() {
        // Bend vertex at (10, 10, 7.3) satisfies straight-lead (1.3 >= 1.25 ft) while reserving an elbow box of
        // 2*D = 1.333 ft (reaching down to 5.967 < 6.0, plus 2 in clearance to 5.80) straight into the terminal body.
        double[][] shortDropBend = [[2, 10, 7.3], [10, 10, 7.3], TopConnectorOrigin];
        var req = BranchRequest(shortDropBend, TopConnectorOrigin, [0, 0, 1]);
        var answer = BuildScene(req, (10, TopTerminalBox)).Check(req, TopTerminalSubject, TopConnectorOrigin);

        Assert.That(answer.Certified, Is.Empty);
        var option = answer.Advisory.Single();
        Assert.That(option.Verdict, Is.EqualTo(RouteVerdict.Blocked));
        Assert.That(option.Obstacle, Is.EqualTo(TopTerminalSubject));
        Assert.That(option.Reason, Does.StartWith("Bend"));
    }

    [Test]
    public void FE4_3_ReversedApproachFromBehindTerminalFace_IsRefusedForBothVerticalAndSideFacingTerminals() {
        // Vertical upward-facing terminal approached from below through its body: last segment runs +Z (same sign as outward +Z).
        double[][] fromBelow = [[10, 10, 0.5], TopConnectorOrigin];
        var verticalReq = BranchRequest(fromBelow, TopConnectorOrigin, [0, 0, 1]);
        var verticalAnswer = BuildScene(verticalReq, (10, TopTerminalBox)).Check(verticalReq, TopTerminalSubject, TopConnectorOrigin);
        Assert.That(verticalAnswer.Certified, Is.Empty);
        Assert.That(verticalAnswer.Advisory.Single().Verdict, Is.Not.EqualTo(RouteVerdict.Clear));
        Assert.That(verticalAnswer.Advisory.Single().Reason, Does.Contain("wrong port direction"));

        // Side-facing +X terminal approached from -X behind its body (the exact Fluent.cs flip bug): last segment runs +X.
        double[][] fromBehindSide = [[4, 10, 6.0], SideConnectorOrigin];
        var sideReq = BranchRequest(fromBehindSide, SideConnectorOrigin, [1, 0, 0]);
        var sideAnswer = BuildScene(sideReq, (20, SideTerminalBox)).Check(sideReq, SideTerminalSubject, SideConnectorOrigin);
        Assert.That(sideAnswer.Certified, Is.Empty);
        Assert.That(sideAnswer.Advisory.Single().Verdict, Is.Not.EqualTo(RouteVerdict.Clear));
        Assert.That(sideAnswer.Advisory.Single().Reason, Does.Contain("wrong port direction"));
    }

    [Test]
    public void FE4_4_TerminalBodyProtrudingInFrontOfRecessedConnectorFace_IsBlockedNamingTerminal() {
        // Connector face is at z=6.0, but terminal housing protrudes up to z=6.6 (recessed connector).
        var recessedTerminal = TopTerminalBox with { MaxZ = 6.6 };
        double[][] cleanApproach = [[10, 2, 3], [10, 6, 3], [10, 6, 9], [10, 10, 9], TopConnectorOrigin];
        var req = BranchRequest(cleanApproach, TopConnectorOrigin, [0, 0, 1]);
        var answer = BuildScene(req, (10, recessedTerminal)).Check(req, TopTerminalSubject, TopConnectorOrigin);

        Assert.That(answer.Certified, Is.Empty);
        var option = answer.Advisory.Single();
        Assert.That(option.Verdict, Is.EqualTo(RouteVerdict.Blocked));
        Assert.That(option.Obstacle, Is.EqualTo(TopTerminalSubject));
        Assert.That(option.Reason, Does.Contain("in front of the connector face"));
    }

    [Test]
    public void FE4_5_TrunkOrSiblingBranchRoutingThroughAlreadyConnectedTerminal_IsBlockedNamingTerminal() {
        // (a) A trunk run passing straight through an already-connected terminal body is never exempt.
        double[][] trunkThroughTerminal = [[2, 10, 4], [18, 10, 4]];
        var trunkReq = new RouteRequest(
            CorridorRouter.Around(trunkThroughTerminal, 1.0, ClearanceFt, 0.5),
            new RoutePort([2, 10, 4], [1, 0, 0], 0.25),
            new RoutePort([18, 10, 4], [-1, 0, 0], 0.25),
            1.0, 8d / 12, ClearanceFt, 0.5, 1,
            CheckPolyline: trunkThroughTerminal);
        var trunkAnswer = BuildScene(trunkReq, (10, TopTerminalBox)).Check(trunkReq);
        Assert.That(trunkAnswer.Certified, Is.Empty);
        Assert.That(trunkAnswer.Advisory.Single().Verdict, Is.EqualTo(RouteVerdict.Blocked));
        Assert.That(trunkAnswer.Advisory.Single().Obstacle, Is.EqualTo(TopTerminalSubject));

        // (b) A sibling branch targeting terminal B (body-30 at x=18) routing through terminal A (body-10 at x=10) is blocked by terminal A.
        var terminalBBox = new Aabb(17.5, 9.5, 1.5, 18.5, 10.5, 6.0);
        var terminalBSubject = new SubjectExclusion("doc", Host, "body-30");
        double[] terminalBOrigin = [18, 10, 6.0];
        double[][] siblingThroughA = [[4, 10, 4], [14, 10, 4], [14, 10, 9], [18, 10, 9], terminalBOrigin];
        var siblingReq = BranchRequest(siblingThroughA, terminalBOrigin, [0, 0, 1]);
        var siblingAnswer = BuildScene(siblingReq, (10, TopTerminalBox), (30, terminalBBox))
            .Check(siblingReq, terminalBSubject, terminalBOrigin);

        Assert.That(siblingAnswer.Certified, Is.Empty);
        Assert.That(siblingAnswer.Advisory.Single().Verdict, Is.EqualTo(RouteVerdict.Blocked));
        Assert.That(siblingAnswer.Advisory.Single().Obstacle, Is.EqualTo(TopTerminalSubject));
    }

    [Test]
    public void FE4_Control_ValidExteriorApproachesOntoVerticalAndSideFacingConnectors_AreClear() {
        // Valid exterior approach down onto top-facing connector (+Z outward, final run moves -Z).
        double[][] validTop = [[10, 2, 3], [10, 6, 3], [10, 6, 9], [10, 10, 9], TopConnectorOrigin];
        var topReq = BranchRequest(validTop, TopConnectorOrigin, [0, 0, 1]);
        var topAnswer = BuildScene(topReq, (10, TopTerminalBox)).Check(topReq, TopTerminalSubject, TopConnectorOrigin);
        Assert.That(topAnswer.Certified, Has.Count.EqualTo(1));
        Assert.That(topAnswer.Certified.Single().Verdict, Is.EqualTo(RouteVerdict.Clear));

        // Valid exterior approach from +X onto side-facing connector (+X outward, final run moves -X).
        double[][] validSide = [[16, 10, 6.0], SideConnectorOrigin];
        var sideReq = BranchRequest(validSide, SideConnectorOrigin, [1, 0, 0]);
        var sideAnswer = BuildScene(sideReq, (20, SideTerminalBox)).Check(sideReq, SideTerminalSubject, SideConnectorOrigin);
        Assert.That(sideAnswer.Certified, Has.Count.EqualTo(1));
        Assert.That(sideAnswer.Certified.Single().Verdict, Is.EqualTo(RouteVerdict.Clear));
    }
}
