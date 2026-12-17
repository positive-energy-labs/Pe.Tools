using System.Numerics;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Space;
using Pe.Space;
using Pe.Space.Routing;
using static Pe.Shared.Portable.Tests.SpaceGeometryTests;

namespace Pe.Shared.Portable.Tests;

public sealed class SpaceRouteTests {
    private static readonly Placement Host = new("doc", null);
    private static readonly DocumentOpenFence Fence = new("incarnation", "open-1", 0);
    private static readonly SourceObservation Observation = new(Host, "doc",
        new(RevisionKind.Observed, 9, null, null, Fence, new("doc", "source", Fence, 9)),
        [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], SceneSourceState.Loaded, "1,3");
    private static SourceObservation Linked(Placement placement) => Observation with {
        Placement = placement, DocumentKey = "link-doc",
        Revision = Observation.Revision with { Basis = new("link-doc", "link-source", Fence, 9) }
    };
    private static readonly Aabb LeadBox = new(2.3, 9.7, 5.7, 2.6, 10.3, 6.3);
    private static readonly Aabb Beam = new(15, -5, 5.5, 16, 25, 12);
    private static readonly RouteRequest Corridor = new([0, 0, .5, 32, 20, 11.5],
        new([2, 10, 6], [1, 0, 0], 1), new([30, 10, 6], [-1, 0, 0], 1), 1, 1, .167, .25, 1);
    private static double[] Bounds(Aabb b) => [b.MinX, b.MinY, b.MinZ, b.MaxX, b.MaxY, b.MaxZ];
    private static double[][] Straight => [Corridor.From.Point, Corridor.To.Point];
    private static double[][] Offset => [Corridor.From.Point, [7,10,6], [7,14,6], [24,14,6], [24,10,6], Corridor.To.Point];

    private sealed record Read(SpatialEvidence Evidence, RouteSource<Triangle3> Source) {
        public RouteAnswer Solve(RouteRequest request, Func<IReadOnlyList<SourceObservation>>? now = null) =>
            new CorridorRouter(request).Solve(this.Evidence, [this.Source], now ?? (() => this.Evidence.Sources));

        // The in-process seam Placement's Commit uses; no wire request can name self members.
        public RouteAnswer Solve(RouteRequest request, params SubjectExclusion[] self) =>
            new CorridorRouter(request, self).Solve(this.Evidence, [this.Source], () => this.Evidence.Sources);

        // Placement's terminal leg (Engine.Solve, Clearance.Check): the route's own members plus its mating terminal
        // and its real connector origin (Clearance.Mating).
        public RouteAnswer Approach(RouteRequest request, SubjectExclusion terminal, double[] connector) =>
            new CorridorRouter(request, [], new(terminal, connector)).Solve(this.Evidence, [this.Source], () => this.Evidence.Sources);

        public Read WithoutBodies() => new(
            this.Evidence with { Acquisition = [], Resolved = this.Evidence.Resolved with { Categories = [] } },
            this.Source with { Rows = [], Triangles = [] });
    }

    private static Read Capture(Aabb? obstacle = null, Func<Triangle3[], Triangle3[]>? change = null,
        RouteRequest? request = null, bool slabs = true, IReadOnlyList<Aabb>? more = null) {
        var triangles = new List<Triangle3>();
        var rows = new List<PrimRow>();
        if (slabs) {
            Add(2, new(-5, -5, -1, 45, 25, 0));
            Add(3, new(-5, -5, 12, 45, 25, 13));
        }
        if (obstacle is { } box) Add(7, box);
        foreach (var (extra, i) in (more ?? []).Select((b, i) => (b, i))) Add(8 + i, extra);
        var region = new CorridorRouter(request ?? Corridor).Corridor;
        double[] reach = (from x in new[] { region.MinX, region.MaxX }
                          from y in new[] { region.MinY, region.MaxY }
                          from z in new[] { region.MinZ, region.MaxZ }
                          from value in new[] { x, y, z } select value).ToArray();
        var resolved = new Resolved([SourceKind.Host], ["Body"], [PrimKind.Solid, PrimKind.Mesh], [], [], region, [reach]);
        var evidence = new SpatialEvidence("doc", 9, DateTime.UtcNow, SpatialEvidence.HostInternalFt, resolved, [Observation],
            rows.Select(r => new Acquisition(Host, r.UniqueId, AcquisitionOutcome.Acquired, AcquisitionReason.None)).ToArray(), []) {
            SearchedRegion = new("doc", Fence, 9, region, resolved with { Categories = [] }, [], [Observation])
        };
        return new(evidence, new(0, SourceKind.Host, Host, "doc", [..rows], [..triangles]));

        void Add(long id, Aabb b) {
            var faces = Box(new(b.MinX, b.MinY, b.MinZ), new(b.MaxX, b.MaxY, b.MaxZ), rows.Count);
            if (id == 7 && change != null) faces = change(faces);
            triangles.AddRange(faces);
            var extent = faces.Aggregate(Aabb.Empty, (a, t) => a.Include(t.A).Include(t.B).Include(t.C));
            rows.Add(new(0, id, $"body-{id}", "Body", PrimKind.Solid, extent, faces.Length));
        }
    }

    private static void Unknown(RouteAnswer answer) {
        Assert.That(answer.Certified, Is.Empty);
        Assert.That(answer.Advisory.All(o => o.Verdict == RouteVerdict.Unknown && !string.IsNullOrEmpty(o.Reason)), Is.True);
        Assert.That(answer.Advisory.Count > 0 || !string.IsNullOrEmpty(answer.Refusal), Is.True);
    }

    private static void Blocked(RouteAnswer answer) {
        Assert.That(answer.Certified, Is.Empty);
        Assert.That(answer.Advisory.Single().Verdict, Is.EqualTo(RouteVerdict.Blocked));
        Assert.That(answer.Advisory.Single().Reason, Is.Not.Null.And.Not.Empty);
    }

    [Test]
    public void FirstFootControlsUseExactlyOneOption() {
        var read = Capture();
        var empty = read.Solve(Corridor).Certified.Single();
        Assert.That(empty.Verdict, Is.EqualTo(RouteVerdict.Clear));
        Assert.That(empty.LengthFt, Is.EqualTo(28));
        Assert.That(empty.Polyline, Is.EqualTo(Straight));
        var forbidden = read.Solve(Corridor with { KeepOuts = [Bounds(LeadBox)] });
        var solid = Capture(LeadBox).Solve(Corridor);
        Blocked(forbidden);
        Blocked(solid);
        Assert.That(forbidden.Advisory.Single().KeepOutIndex, Is.Zero);
        Assert.That(solid.Advisory.Single().Obstacle, Is.EqualTo(new SubjectExclusion("doc", Host, "body-7")));
        TestContext.WriteLine($"empty {empty.Verdict} {empty.LengthFt} ft, keep-out {forbidden.Advisory.Single()}, solid {solid.Advisory.Single()}");
    }

    [TestCase(false)]
    [TestCase(true)]
    public void ShortStraightSearchMatchesEditWithoutRoomForBendExits(bool firstFootKeepOut) {
        var request = Corridor with {
            Corridor = [1.75, 0, .5, 4.25, 20, 11.5],
            To = Corridor.To with { Point = [4, 10, 6] },
            KeepOuts = firstFootKeepOut ? [Bounds(LeadBox)] : null
        };
        var read = Capture(request: request).WithoutBodies();
        double[][] straight = [request.From.Point, request.To.Point];
        var edit = read.Solve(request with { CheckPolyline = straight });
        var search = read.Solve(request);
        var expected = firstFootKeepOut ? edit.Advisory.Single() : edit.Certified.Single();
        Assert.That(expected.Verdict, Is.EqualTo(firstFootKeepOut ? RouteVerdict.Blocked : RouteVerdict.Clear));
        Assert.That(search.Refusal, Is.Null, $"CheckPolyline returned {expected.Verdict} for the same two-foot run.");
        if (firstFootKeepOut) {
            Blocked(edit);
            Blocked(search);
            Assert.That(expected.KeepOutIndex, Is.Zero);
        }
        var actual = firstFootKeepOut ? search.Advisory.Single() : search.Certified.Single();
        Assert.That(actual.Polyline, Is.EqualTo(straight));
        Assert.That(expected.Polyline, Is.EqualTo(straight));
        Assert.That(actual with { Polyline = expected.Polyline }, Is.EqualTo(expected));
    }

    [TestCase(false)]
    [TestCase(true)]
    public void BendOrWaypointWithLeadExitsOutsideTheCorridorIsRefusedButTheStraightRunIsNot(bool waypoint) {
        // Both lead exits (x = 4.5 and 1.5 ft) fall outside this 1.75 to 4.25 ft corridor.
        var straightOnly = Corridor with {
            Corridor = [1.75, 0, .5, 4.25, 20, 11.5],
            To = Corridor.To with { Point = [4, 10, 6] }
        };
        var bent = waypoint
            ? straightOnly with { Waypoints = [[3, 10, 6]] }
            : straightOnly with { To = straightOnly.To with { Point = [4, 12, 6] } };
        var read = Capture(request: straightOnly).WithoutBodies();
        var refused = read.Solve(bent);
        Assert.That(refused.Refusal, Is.EqualTo("A lead exit or steering point is outside the corridor."));
        Assert.That(refused.Certified, Is.Empty);
        Assert.That(refused.Advisory, Is.Empty);
        // The straight exception: no bend, no waypoint, so the exits never need corridor room.
        var straight = read.Solve(straightOnly);
        Assert.That(straight.Refusal, Is.Null);
        Assert.That(straight.Certified.Single().Polyline,
            Is.EqualTo(new[] { straightOnly.From.Point, straightOnly.To.Point }));
    }

    [Test]
    public void DistinctOptionsChangeBothElevationAndPlanAndCheckAgain() {
        var read = Capture();
        var routes = read.Solve(Corridor with { MaxOptions = 5 }).Certified;
        Assert.That(routes.Count, Is.EqualTo(5));
        Assert.That(routes.SelectMany(o => o.Polyline).Any(p => p[2] != 6), Is.True);
        Assert.That(routes.SelectMany(o => o.Polyline).Any(p => p[1] != 10), Is.True);
        foreach (var route in routes) {
            Assert.That(routes.Count(o => o.Polyline.Select(Vec3.Of).SequenceEqual(route.Polyline.Select(Vec3.Of))), Is.EqualTo(1));
            Assert.That(read.Solve(Corridor with { CheckPolyline = route.Polyline }).Certified.Single().Polyline, Is.EqualTo(route.Polyline));
            TestContext.WriteLine(string.Join(" -> ", route.Polyline.Select(Vec3.Of)));
        }
    }

    [TestCase(false)]
    [TestCase(true)]
    public void FullWidthBeamForcesARealDuckAndBlocksTheEditedStraightRun(bool model) {
        var read = Capture(model ? Beam : null);
        var request = model ? Corridor : Corridor with { KeepOuts = [Bounds(Beam)] };
        var answer = read.Solve(request);
        var route = answer.Certified.Single();
        var crossings = route.Polyline.Zip(route.Polyline.Skip(1)).Where(p => p.First[0] <= 15.5 && p.Second[0] >= 15.5);
        Assert.That(crossings.Single().First[2] + .5 + request.ClearanceFt, Is.LessThan(Beam.MinZ));
        Blocked(read.Solve(request with { CheckPolyline = Straight }));
    }

    [Test]
    public void EditsCheckLeadsReversalsClearanceAndTheOuterElbowCorner() {
        var read = Capture();
        var edit = Corridor with { CheckPolyline = Offset };
        Assert.That(read.Solve(edit).Certified, Has.Count.EqualTo(1));
        Unknown(read.Solve(edit with { From = edit.From with { LeadFt = 4 } }));
        Unknown(read.Solve(edit with { To = edit.To with { LeadFt = 5 } }));
        Unknown(read.Solve(edit with { To = edit.To with { Direction = [1, 0, 0] } }));
        Unknown(read.Solve(edit with { CheckPolyline = [edit.From.Point, [12,10,6], [7,10,6], edit.To.Point] }));
        Unknown(read.Solve(edit with { CheckPolyline = [[3,10,6], edit.To.Point] }));
        Blocked(read.Solve(edit with { KeepOuts = [[13,14.6,6,13.01,14.61,6.01]] }));
        Blocked(read.Solve(edit with { KeepOuts = [[13,14.49,6,13.01,14.51,6.01]] }));
        var corner = new Aabb(7.9, 8.9, 6, 8, 9, 6.1);
        foreach (var answer in new[] { read.Solve(edit with { KeepOuts = [Bounds(corner)] }), Capture(corner).Solve(edit) }) {
            Blocked(answer);
            Assert.That(answer.Advisory.Single().Reason, Does.StartWith("Bend"));
        }
    }

    [Test]
    public void SteeringKeepsOffGridPointsInOrderAndNeverSnapsBlockedOnes() {
        var read = Capture();
        var request = Corridor with { Waypoints = [[8.03,14.1,6], [23.6,14.1,6]] };
        var route = read.Solve(request).Certified.Single();
        Assert.That(route.Polyline.Any(p => p[1] == 14.1), Is.True);
        Unknown(read.Solve(request with { CheckPolyline = Straight }));
        Unknown(read.Solve(request with { Waypoints = [[22,10,6], [9,10,6]], CheckPolyline = Straight }));
        // A steering point inside a keep-out boxes the search in. The proposal still passes through the exact,
        // unsnapped point, and Verify names the keep-out that holds it.
        var boxed = read.Solve(request with { KeepOuts = [[8,14,5,9,15,7]] });
        Blocked(boxed);
        Assert.That(boxed.Advisory.Single().KeepOutIndex, Is.Zero);
        Assert.That(boxed.Advisory.Single().Polyline, Has.Some.EqualTo(new[] { 8.03, 14.1, 6 }));
    }

    [Test]
    public void ExemptionIsQualifiedByPlacementAndAppliesOnlyAtTheOutwardFace() {
        var subject = new SubjectExclusion("doc", Host, "body-7");
        var read = Capture(new(0, 9, 5, 2, 11, 7));
        var request = Corridor with { From = Corridor.From with { Connection = subject } };
        Assert.That(read.Solve(request).Certified, Has.Count.EqualTo(1));
        Blocked(read.Solve(Corridor));
        Unknown(read.Solve(request with { From = request.From with { Connection = subject with { Placement = new("doc", "other") } } }));
        Blocked(read.Solve(request with { KeepOuts = [Bounds(LeadBox)] }));
        Unknown(Capture(LeadBox).Solve(request));
        Unknown(Capture(new(0, 8, 5, 5, 12, 7)).Solve(request));
        Unknown(Capture(new(0, 9, 5, 2, 11, 7), Packed).Solve(request));
        // A flush connection cannot waive clearance where a later leg returns to the same subject.
        double[][] returning = [Corridor.From.Point, [10,10,6], [10,15,6], [2,15,6],
            [2,15,9], [24,15,9], [24,10,9], [24,10,6], Corridor.To.Point];
        var conflict = Capture(new(0, 9, 5, 2, 16, 7)).Solve(request with { CheckPolyline = returning });
        Blocked(conflict);
        Assert.That(conflict.Advisory.Single().Obstacle, Is.EqualTo(subject));
    }

    [Test]
    public void FreshObservationWithdrawsStaleClearanceAndAnAddedBodyBlocksTheSamePath() {
        var read = Capture();
        var path = read.Solve(Corridor).Certified.Single().Polyline;
        var edit = Corridor with { CheckPolyline = path };
        var next = Observation with { Revision = Observation.Revision with { ChangeRevision = 10 } };
        var stale = read.Solve(edit, () => [next]);
        Unknown(stale);
        Assert.That(stale.Advisory.Single().Reason, Does.Contain("changed"));
        Unknown(read.Solve(edit, () => []));
        var translated = Observation.ToHost.ToArray();
        translated[12] = 1;
        Unknown(read.Solve(edit, () => [Observation with { ToHost = translated }]));
        Blocked(Capture(LeadBox).Solve(edit));
        Unknown(Capture(LeadBox).Solve(edit, () => [next]));
    }

    [TestCase("missing")]
    [TestCase("lost basis")]
    [TestCase("duplicate host")]
    [TestCase("duplicate placement")]
    [TestCase("omitted")]
    [TestCase("stale")]
    [TestCase("worksets")]
    [TestCase("rules")]
    [TestCase("reach")]
    public void InvalidSearchWitnessCannotCertify(string defect) {
        var read = Capture();
        var e = read.Evidence;
        var region = e.SearchedRegion!;
        var lost = Observation with { Revision = Observation.Revision with { Basis = null } };
        var evidence = defect switch {
            "missing" => e with { SearchedRegion = null },
            "lost basis" => e with { Sources = [lost], SearchedRegion = region with { Sources = [lost] } },
            "duplicate host" => e with { Sources = [Observation, Observation] },
            "duplicate placement" => e with { SearchedRegion = region with { Sources = [Observation, Observation] } },
            "omitted" => e with { SearchedRegion = region with { Omissions = [new(Host, "lost", CoverageReason.PartialGeometry)] } },
            "stale" => e with { SearchedRegion = region with { Revision = 8 } },
            "worksets" => e with { SearchedRegion = region with { Sources = [Observation with { OpenWorksets = "1" }] } },
            "rules" => e with { SearchedRegion = region with { Rules = region.Rules with { Categories = ["Body"] } } },
            "reach" => e with { SearchedRegion = region with { Reach = region.Reach.Expand(1) } },
            _ => throw new ArgumentOutOfRangeException(nameof(defect))
        };
        Unknown((read with { Evidence = evidence }).Solve(Corridor with { CheckPolyline = Straight }));
    }

    [Test]
    public void MissingCoverageRowsSourcesOrScopeNeverCertify() {
        var read = Capture();
        var e = read.Evidence;
        var missing = new Placement("doc", "unloaded");
        foreach (var basis in new[] {
            e with { Coverage = [new(Host, "body-2", CoverageReason.PartialGeometry, 1)] },
            e with { Acquisition = [e.Acquisition[0]] },
            e with { Acquisition = [..e.Acquisition, new(Host, "lost", AcquisitionOutcome.Acquired, AcquisitionReason.None)] },
            e with { Acquisition = [e.Acquisition[0] with { Outcome = AcquisitionOutcome.Approximate }, e.Acquisition[1]] },
            e with { Sources = [] },
            e with { Sources = [Observation, Observation with { Placement = missing, Availability = SceneSourceState.Unloaded }] },
            e with { Sources = [Observation, Observation with { Placement = missing }] },
            e with { Revision = null },
            e with { Resolved = e.Resolved with { Detail = SpaceDetail.Outline } },
            e with { Resolved = e.Resolved with { Categories = ["Subset"] } },
            e with { Resolved = e.Resolved with { Reach = [] } },
            e with { Resolved = e.Resolved with { Scope = new(0,0,0,5,5,5) } }
        }) Unknown((read with { Evidence = basis }).Solve(Corridor));
        Unknown((read with { Source = read.Source with { Triangles = read.Source.Triangles[..^1] } }).Solve(Corridor));
        Unknown(new CorridorRouter(Corridor).Solve(e, Array.Empty<RouteSource<Triangle3>>(), () => e.Sources));
    }

    [Test]
    public void OpenFoldedMultiSolidMeshAndFullyEnclosingBodiesNeverClear() {
        var b = new Aabb(10, 2, 3, 14, 5, 7);
        var mesh = Capture(b);
        mesh.Source.Rows[2] = mesh.Source.Rows[2] with { Kind = PrimKind.Mesh };
        Unknown(mesh.Solve(Corridor));
        Unknown(Capture(b, faces => faces[..^1]).Solve(Corridor));
        Unknown(Capture(b, faces => [..faces, ..Box(new(11,3,4), new(13,4,5), 2)]).Solve(Corridor));
        // Fold a corner through the opposite side, keeping every directed edge paired.
        static Vec3 Fold(Vec3 v) => v == new Vec3(14,5,7) ? new(11,3,2) : v;
        Unknown(Capture(b, faces => faces.Select(t => new Triangle3(Fold(t.A), Fold(t.B), Fold(t.C), 2)).ToArray()).Solve(Corridor));
        Blocked(Capture(new(-5,-5,-1,45,25,13)).Solve(Corridor));
    }

    [Test]
    public void ClosedObliqueConvexShellSteersAndIsCheckedAtTheEnd() {
        // A skew tetrahedron has no axis-aligned faces. Reverse every face as on a mirror placement.
        static Triangle3[] Tetra(Triangle3[] original) {
            var i = original[0].Prim;
            Vec3 a = new(12, 9, 5), b = new(16, 9.5, 5.5), c = new(13, 12, 5.25), d = new(13.5, 10, 8);
            return [new(a,b,c,i), new(c,b,d,i), new(a,c,d,i), new(b,a,d,i)];
        }
        foreach (var mirror in new[] { false, true }) {
            var read = Capture(Beam, original => Tetra(original)
                .Select(t => mirror ? new Triangle3(t.A, t.C, t.B, t.Prim) : t).ToArray());
            var route = read.Solve(Corridor).Certified.Single();
            Assert.That(route.LengthFt, Is.GreaterThan(28));
            Blocked(read.Solve(Corridor with { CheckPolyline = Straight }));
        }
    }

    [Test]
    public void PlacedSourceIdentityAndTransformBelongToTheFinalObservation() {
        var host = Capture();
        var placed = new Placement("doc", "instance-a");
        var link = Linked(placed);
        var other = Capture(LeadBox);
        var basis = host.Evidence with {
            Sources = [Observation, link],
            SearchedRegion = host.Evidence.SearchedRegion! with {
                Sources = [Observation, link],
                Rules = host.Evidence.SearchedRegion.Rules with { Sources = [SourceKind.Host, SourceKind.RevitLink] }
            },
            Acquisition = [..host.Evidence.Acquisition, ..other.Evidence.Acquisition.Select(a => a with { Placement = placed })],
            Resolved = host.Evidence.Resolved with { Sources = [SourceKind.Host, SourceKind.RevitLink] }
        };
        var source = other.Source with { Index = 1, Placement = placed, DocumentKey = "link-doc", Kind = SourceKind.RevitLink,
            Rows = other.Source.Rows.Select(r => r with { Source = 1 }).ToArray() };
        RouteSource<Triangle3>[] sources = [host.Source, source];
        var router = new CorridorRouter(Corridor);
        var hit = router.Solve(basis, sources, () => basis.Sources);
        Blocked(hit);
        Assert.That(hit.Advisory.Single().Obstacle, Is.EqualTo(new SubjectExclusion("link-doc", placed, "body-7")));

        var clearSource = source with { Rows = source.Rows[..2], Triangles = source.Triangles[..24] };
        var clearBasis = basis with { Acquisition = basis.Acquisition.Take(4).ToArray() };
        RouteSource<Triangle3>[] clearSources = [host.Source, clearSource];
        Assert.That(router.Solve(clearBasis, clearSources, () => clearBasis.Sources).Certified, Has.Count.EqualTo(1));
        var lost = link with { Revision = link.Revision with { Basis = null } };
        foreach (SourceObservation[] invalid in new[] {
            new[] { Observation, link, link },
            [Observation, lost],
            [Observation, link with { Availability = SceneSourceState.Unloaded }]
        }) {
            var damaged = clearBasis with {
                Sources = invalid, SearchedRegion = clearBasis.SearchedRegion! with { Sources = invalid }
            };
            Unknown(router.Solve(damaged, clearSources, () => invalid));
        }
        var moved = link.ToHost.ToArray();
        moved[12] = 1;
        Unknown(router.Solve(clearBasis, clearSources, () => [Observation, link with { ToHost = moved }]));
        Unknown(router.Solve(clearBasis, clearSources, () => [Observation, link with { Placement = new("doc", "instance-b") }]));
    }

    [Test]
    public void UncertainDetourRanksAheadOfShorterBlockedRouteBeforeTruncation() {
        // The direct path hits the keep-out. Detours have only a precision-limited gap on the lead.
        var read = Capture(new(2.03,10.667,5.5,2.2,11.5,6.5), Packed);
        var request = Corridor with { KeepOuts = [[15,9,5,16,11,7]] };
        Blocked(read.Solve(request with { CheckPolyline = Straight }));
        var options = read.Solve(request with { MaxOptions = 5 }).Advisory;
        Assert.That(options.Any(o => o.Verdict == RouteVerdict.Unknown && o.LengthFt > 28), Is.True);
        Assert.That(options.First().Verdict, Is.EqualTo(RouteVerdict.Unknown));
        Assert.That(read.Solve(request).Advisory.Single().Verdict, Is.EqualTo(RouteVerdict.Unknown));
        // A stale model obstruction also becomes UNKNOWN before the one-option cut.
        var stale = Capture(new(2.03,10.5,5.5,2.2,11.5,6.5)).Solve(request, () => []);
        Assert.That(stale.Advisory.Single().Verdict, Is.EqualTo(RouteVerdict.Unknown));
    }

    [Test]
    public void RouteCannotCrossItselfOrLeaveItsAcquiredClearance() {
        var read = Capture();
        var crossing = new double[][] { Corridor.From.Point, [15,10,6], [15,15,6], [9,15,6],
            [9,5,6], [24,5,6], [24,10,6], Corridor.To.Point };
        var answer = read.Solve(Corridor with { CheckPolyline = crossing });
        Blocked(answer);
        Assert.That(answer.Advisory.Single().Reason, Does.Contain("itself"));
        var narrow = Corridor with { Corridor = [0,9.4,.5,32,20,11.5], CheckPolyline = Straight };
        Unknown(Capture(request: narrow).Solve(narrow));
    }

    [Test]
    public void RiserAfterAYRunKeepsItsWidthAlongX() {
        var request = new RouteRequest([0,0,.5,32,20,11.5], new([10,2,5],[0,1,0],1), new([10,8,11.3],[0,0,-1],1),
            2, .5, .1, .25, 1, CheckPolyline: [[10,2,5],[10,8,5],[10,8,11.3]]);
        var read = Capture(new(10.6,7.9,9.5,11,8.1,10.5));
        Blocked(read.Solve(request));
        Assert.That(Capture(new(9.9,8.6,9.5,10.1,9,10.5)).Solve(request).Certified, Has.Count.EqualTo(1));
    }

    [Test]
    public void VerticalStartReservesBothPossibleWidthAxes() {
        var request = new RouteRequest([0,0,.5,32,20,11.5], new([10,8,2],[0,0,1],1), new([10,8,11.3],[0,0,-1],1),
            2, .5, .1, .25, 1, CheckPolyline: [[10,8,2],[10,8,11.3]]);
        Blocked(Capture(new(10.6,7.9,9.5,11,8.1,10.5)).Solve(request));
        Blocked(Capture(new(9.9,8.6,9.5,10.1,9,10.5)).Solve(request));
        Assert.That(Capture().Solve(request).Certified, Has.Count.EqualTo(1));
    }

    [Test]
    public void LinkLocalFloatRoundingCannotHidePenetrationAfterPlacement() {
        const double offset = 100_000;
        Vector3 Placed(Vec3 host) => new((float)host.X, (float)((float)(host.Y + offset) - offset), (float)host.Z);
        var box = new Aabb(15,10.5045,5.5,16,11.5,6.5);
        var other = Capture(box, faces => faces.Select(t =>
            Triangle3.FromPacked(Placed(t.A), Placed(t.B), Placed(t.C), t.Prim)).ToArray());
        var host = Capture();
        var placed = new Placement("doc", "instance-a");
        var link = Linked(placed) with {
            ToHost = [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,-offset,0,1] };
        var basis = host.Evidence with {
            Sources = [Observation, link],
            SearchedRegion = host.Evidence.SearchedRegion! with {
                Sources = [Observation, link],
                Rules = host.Evidence.SearchedRegion.Rules with { Sources = [SourceKind.Host, SourceKind.RevitLink] }
            },
            Acquisition = [..host.Evidence.Acquisition, new(placed, "body-7", AcquisitionOutcome.Acquired, AcquisitionReason.None)],
            Resolved = host.Evidence.Resolved with { Sources = [SourceKind.Host, SourceKind.RevitLink] }
        };
        var source = new RouteSource<Triangle3>(1, SourceKind.RevitLink, placed, "link-doc",
            [other.Source.Rows[2] with { Source = 1 }], other.Source.Triangles[24..].Select(t => t with { Prim = 0 }).ToArray());
        var request = Corridor with { WidthFt = 1.014, ClearanceFt = 0, CheckPolyline = Straight };
        Assert.That(box.MinY, Is.LessThan(10 + request.WidthFt / 2));
        Assert.That(source.Rows.Single().Box.MinY, Is.GreaterThan(10 + request.WidthFt / 2));
        var answer = new CorridorRouter(request).Solve(basis, [host.Source, source], () => basis.Sources);
        Unknown(answer);
        Assert.That(answer.Advisory.Single().Obstacle, Is.EqualTo(new SubjectExclusion("link-doc", placed, "body-7")));
    }

    [Test]
    public void SelfMembersLeaveTheRouteOutWithoutNarrowingTheAcquisition() {
        var mine = new SubjectExclusion("doc", Host, "body-7");
        var read = Capture(LeadBox);
        var edit = Corridor with { CheckPolyline = Straight };
        Blocked(read.Solve(edit));
        Assert.That(read.Solve(edit, mine).Certified.Single().Polyline, Is.EqualTo(Straight));
        // Identity is qualified by placement: the same id through another placement is not the route.
        Blocked(read.Solve(edit, mine with { Placement = new("doc", "other") }));
        // Naming some other real element as self leaves the real obstacle blocking.
        var other = read.Solve(edit, new SubjectExclusion("doc", Host, "body-2"));
        Blocked(other);
        Assert.That(other.Advisory.Single().Obstacle, Is.EqualTo(mine));
        // An acquisition that left anything out stays untrusted, even when it left out the route itself.
        var filtered = read with { Evidence = read.Evidence with {
            Resolved = read.Evidence.Resolved with { Exclusions = [mine] } } };
        Unknown(filtered.Solve(edit, mine));
        // A self member is still acquired honestly: its lost triangles withdraw every CLEAR.
        Unknown((read with { Source = read.Source with { Triangles = read.Source.Triangles[..^1] } }).Solve(edit, mine));
    }

    // The live route op and offline replay bind RouteRequest straight from the wire, so a self set there would let any
    // caller clear a path by naming a real obstacle. Self members are an in-process constructor argument only.
    [Test]
    public void NoWireRouteRequestCanNameSelfMembers() {
        Assert.That(typeof(RouteRequest).GetProperties().Where(p => p.PropertyType.IsAssignableTo(typeof(IEnumerable<SubjectExclusion>)))
            .Select(p => p.Name), Is.Empty);
        Assert.That(typeof(RouteRequest).GetProperty("SelfMembers"), Is.Null);
        Assert.That(typeof(CorridorRouter).GetConstructors().Select(c => c.GetParameters().Length), Is.EqualTo(new[] { 1 }),
            "the only public constructor takes the wire request alone");
    }

    private static readonly double[] Trunk = [4, 2.5, 5.5, 28, 3.5, 6.5];
    private static readonly RouteRequest Branch = new([0, 0, .5, 32, 20, 11.5],
        new([16, 3.5, 6], [0, 1, 0], 1, ConnectionKeepOut: 0), new([16, 15, 6], [0, -1, 0], 1), .5, .5, .167, .25, 1,
        KeepOuts: [Trunk]);

    [Test]
    public void BranchLeavesItsPlannedTrunkFaceWithoutFalseClearOrFalseBlock() {
        var read = Capture(request: Branch);
        double[][] straight = [Branch.From.Point, Branch.To.Point];
        Assert.That(read.Solve(Branch).Certified.Single().Polyline, Is.EqualTo(straight));
        Assert.That(read.Solve(Branch with { CheckPolyline = straight }).Certified, Has.Count.EqualTo(1));
        // Without the named face the trunk's own keep-out blocks the port it feeds.
        var unnamed = read.Solve(Branch with { From = Branch.From with { ConnectionKeepOut = null }, CheckPolyline = straight });
        Blocked(unnamed);
        Assert.That(unnamed.Advisory.Single().KeepOutIndex, Is.Zero);
        // The exemption needs exact flush contact at the outward face, never near it or inside it.
        foreach (var y in new[] { 3.6, 3.4 }) {
            var off = Branch with { From = Branch.From with { Point = [16, y, 6] } };
            Unknown(read.Solve(off with { CheckPolyline = [off.From.Point, off.To.Point] }));
        }
        Unknown(read.Solve(Branch with { From = Branch.From with { ConnectionKeepOut = 1 }, CheckPolyline = straight }));
        // Only the first straight run is exempt: a branch that turns back through its trunk is blocked.
        var back = Branch with { To = new([8, .8, 6], [0, 1, 0], 1) };
        var crossing = read.Solve(back with { CheckPolyline = [back.From.Point, [16, 8, 6], [8, 8, 6], back.To.Point] });
        Blocked(crossing);
        Assert.That(crossing.Advisory.Single().KeepOutIndex, Is.Zero);
        // Another planned trunk segment beside the branch is not exempt.
        var beside = read.Solve(Branch with { KeepOuts = [Trunk, [16.3, 5, 5.5, 17, 6, 6.5]], CheckPolyline = straight });
        Blocked(beside);
        Assert.That(beside.Advisory.Single().KeepOutIndex, Is.EqualTo(1));
    }

    // Placement plans every accepted sibling branch's envelope after the trunk's (Engine.Solve, Clearance.Check). The
    // port leaves only its tapped trunk run, so a sibling that shares the tap point or runs 0.5 ft beside it blocks.
    [Test]
    public void ASiblingBranchEnvelopeBlocksTheNextBranchEvenAtItsTrunkFace() {
        var read = Capture(request: Branch);
        double[][] first = [Branch.From.Point, Branch.To.Point];
        var sibling = new CorridorRouter(Branch with { CheckPolyline = first }).Envelope(first).Select(b => b.Box).ToArray();
        Assert.That(read.Solve(Branch with { CheckPolyline = first }).Certified, Has.Count.EqualTo(1));
        foreach (var x in new[] { 16, 16.5 }) {
            var next = Branch with {
                From = Branch.From with { Point = [x, 3.5, 6] }, To = Branch.To with { Point = [x, 15, 6] },
                KeepOuts = [Trunk, ..sibling]
            };
            double[][] straight = [next.From.Point, next.To.Point];
            // Without the sibling planned, the trunk alone clears it: the false CLEAR this rule removes.
            Assert.That(read.Solve(next with { KeepOuts = [Trunk], CheckPolyline = straight }).Certified, Has.Count.EqualTo(1));
            var checkedNext = read.Solve(next with { CheckPolyline = straight });
            Blocked(checkedNext);
            Assert.That(checkedNext.Advisory.Single().KeepOutIndex, Is.EqualTo(1), $"branch at x={x} meets its sibling");
            Assert.That(read.Solve(next).Certified.Select(o => o.Polyline), Has.None.EqualTo(straight),
                $"search never certifies the run through its sibling at x={x}");
        }
    }

    [Test]
    public void DiagonalHandDragIsUnknownWithANamedReason() {
        var read = Capture();
        var answer = read.Solve(Corridor with { CheckPolyline = [Corridor.From.Point, [16, 12, 6], Corridor.To.Point] });
        Unknown(answer);
        Assert.That(answer.Advisory.Single().Reason, Does.StartWith("Non-orthogonal run"));
        Assert.That(answer.Advisory.Single().Index, Is.Zero);
    }

    [Test]
    public void EnvelopeIsTheVerifiedBodiesIncludingTheElbowBox() {
        var router = new CorridorRouter(Corridor);
        var bodies = router.Envelope(Offset);
        Assert.That(bodies.Count(b => b.Bend), Is.EqualTo(4));
        Assert.That(bodies.Count(b => !b.Bend), Is.EqualTo(5));
        // The bend box at (7,10,6) reserves two outside sizes around the vertex.
        Assert.That(bodies.First(b => b.Bend).Box, Is.EqualTo(new double[] { 5, 8, 4, 9, 12, 8 }));
        Assert.That(bodies.First().Box, Is.EqualTo(new double[] { 2, 9.5, 5.5, 7, 10.5, 6.5 }));
    }

    // The native J7 placement fixtures, in host feet: a 12x8 in trunk (0,0,9) -> (20,0,9), a 1 ft terminal box whose
    // round 8 in connector faces up at (10,10,6), 2 in clearance, 0.5 ft cells, and the shared corridor around them.
    private static readonly Aabb Trunk12x8 = new(0, -.5, 9 - 4d / 12, 20, .5, 9 + 4d / 12);
    private const double J7Clearance = 2d / 12;

    // Lead plus setback (1.25 ft) is shorter than a bend box (1.5 ft), so the run must leave the trunk face and land on
    // the terminal stand-off straight, turning once where neither body is near. Both exits sit inside a bend box's
    // reach of the body behind them; neither carries a bend.
    [TestCase(false)]
    [TestCase(true)]
    public void BranchRunsStraightOffItsTrunkFaceAndOntoTheTerminalStandOff(bool model) {
        var terminal = new Aabb(9.5, 9.5, 5, 10.5, 10.5, 6);
        var request = new RouteRequest(CorridorRouter.Around([[0, 0, 9], [20, 0, 9], [10, 10, 6]], 1, J7Clearance, .5),
            new([10, .5, 9], [0, 1, 0], .25, ConnectionKeepOut: 0), new([10, 10, 6 + J7Clearance + .01], [0, 0, 1], .25),
            8d / 12, 8d / 12, J7Clearance, .5, 3,
            KeepOuts: model ? [Bounds(Trunk12x8)] : [Bounds(Trunk12x8), Bounds(terminal)]);
        var read = model ? Capture(terminal, request: request, slabs: false) : Capture(request: request).WithoutBodies();
        var answer = read.Solve(request);
        Assert.That(answer.Refusal, Is.Null);
        var route = answer.Certified.First();
        Assert.That(route.Polyline, Is.EqualTo(new[] { request.From.Point, [10, 10, 9], request.To.Point }));
        Assert.That(read.Solve(request with { CheckPolyline = route.Polyline }).Certified.Single().Polyline, Is.EqualTo(route.Polyline));
        TestContext.WriteLine(string.Join(" -> ", route.Polyline.Select(Vec3.Of)));
    }

    // B5: a branch's own terminal is exempt only on the confirmed final approach: the last straight run, arriving
    // along the connector axis from its outward side, and only for the part of the terminal behind the connector face.
    // A 4.5 ft tall terminal (body-7) whose 8 in connector faces up at (10,10,6) on its top face.
    private static readonly Aabb TallTerminal = new(9.5, 9.5, 1.5, 10.5, 10.5, 6);
    private static readonly SubjectExclusion Terminal7 = new("doc", Host, "body-7");
    private static readonly double[] Connector7 = [10, 10, 6];
    private static readonly double[][] Crossing = [[10, 2, 3], [10, 14, 3], [10, 14, 9], [10, 10, 9], [10, 10, 6]];
    private static readonly double[][] AroundIt = [[10, 2, 3], [10, 6, 3], [10, 6, 9], [10, 10, 9], [10, 10, 6]];
    private static readonly double[][] ShortDrop = [[2, 10, 7.3], [10, 10, 7.3], [10, 10, 6]];
    private static readonly double[][] Sideways = [[2, 10, 6], [10, 10, 6]];

    private static RouteRequest Approach(double[][] polyline) => new(
        CorridorRouter.Around([..Crossing, ..AroundIt, ..ShortDrop], 8d / 12, J7Clearance, .5),
        new(polyline[0], Axis(polyline[0], polyline[1]), .25), new(Connector7, [0, 0, 1], .25),
        8d / 12, 8d / 12, J7Clearance, .5, 1, CheckPolyline: polyline);

    private static double[] Axis(double[] a, double[] b) =>
        Enumerable.Range(0, 3).Select(i => (double)Math.Sign(b[i] - a[i])).ToArray();

    [Test]
    public void AnEditedBranchThroughItsOwnTallTerminalIsBlockedAndOnlyTheFinalApproachIsExempt() {
        var read = Capture(TallTerminal, request: Approach(Crossing), slabs: false);
        // Through the terminal's lower body, up past it, back over it and down onto its upward connector.
        var crossing = read.Approach(Approach(Crossing), Terminal7, Connector7);
        Blocked(crossing);
        Assert.That(crossing.Advisory.Single().Obstacle, Is.EqualTo(Terminal7), "the terminal blocks its own branch");
        Assert.That(crossing.Advisory.Single().Index, Is.Zero, "the first run, through the terminal's lower body");
        // The same terminal-free route around it lands on the connector: only the final approach is exempt.
        Assert.That(read.Approach(Approach(AroundIt), Terminal7, Connector7).Certified.Single().Polyline, Is.EqualTo(AroundIt));
        var unexempt = read.Solve(Approach(AroundIt));
        Blocked(unexempt);
        Assert.That(unexempt.Advisory.Single().Index, Is.EqualTo(3), "without the exemption only the final approach meets it");
        // A bend is never exempt: a turn at the top of a short drop reaches into the terminal's clearance.
        var shortDrop = read.Approach(Approach(ShortDrop), Terminal7, Connector7);
        Blocked(shortDrop);
        Assert.That(shortDrop.Advisory.Single().Obstacle, Is.EqualTo(Terminal7));
        Assert.That(shortDrop.Advisory.Single().Index, Is.EqualTo(1), "the bend above the connector");
        // A run grazing the connector face sideways is no approach along the connector axis: never clear.
        var sideways = read.Approach(Approach(Sideways), Terminal7, Connector7);
        Assert.That(sideways.Certified, Is.Empty);
        Assert.That(sideways.Advisory.Single().Reason, Does.StartWith("Insufficient straight lead, wrong port direction"));
        // Terminal geometry in front of its connector face (a connector recessed 0.5 ft) blocks even the final approach.
        var recessed = Capture(TallTerminal with { MaxZ = 6.5 }, request: Approach(AroundIt), slabs: false)
            .Approach(Approach(AroundIt), Terminal7, Connector7);
        Blocked(recessed);
        Assert.That(recessed.Advisory.Single().Obstacle, Is.EqualTo(Terminal7));
        Assert.That(recessed.Advisory.Single().Index, Is.EqualTo(3));
        // Search (Engine.Solve) still lands on the connector, and no searched run or bend before that lands in it.
        var searched = read.Approach(Approach(Crossing) with { CheckPolyline = null, MaxOptions = 3 }, Terminal7, Connector7);
        Assert.That(searched.Certified, Is.Not.Empty, searched.Refusal ?? string.Join("; ", searched.Advisory.Select(o => o.Reason)));
        foreach (var route in searched.Certified) {
            Assert.That(route.Polyline[^1], Is.EqualTo((double[])[10, 10, 6]));
            var bodies = new CorridorRouter(Approach(route.Polyline)).Envelope(route.Polyline);
            var final = bodies.Select((b, i) => (b, i)).Last(x => !x.b.Bend).i;
            Assert.That(bodies.Where((b, i) => i != final && new Aabb(b.Box[0], b.Box[1], b.Box[2], b.Box[3], b.Box[4], b.Box[5])
                .Expand(J7Clearance).Overlaps(TallTerminal)), Is.Empty, string.Join(" -> ", route.Polyline.Select(Vec3.Of)));
        }
        TestContext.WriteLine($"crossing: {crossing.Advisory.Single().Reason}; shortDrop: {shortDrop.Advisory.Single().Reason}; " +
            $"recessed: {recessed.Advisory.Single().Reason}");
    }

    // B5 near-connect: connect=false or an occupied terminal ends the leg Draft.Setback (0.15 ft) out along the
    // connector axis, so the duct end (To, z=6.15) and the connector face (z=6) are two planes. Only the terminal
    // behind the connector face is exempt; a body protruding between them, inside the requested 1 in clearance, is not.
    private const double Inch = 1d / 12;
    private static readonly double[] NearEnd = [10, 10, 6.15];
    private static readonly double[][] NearConnect = [[10, 2, 3], [10, 6, 3], [10, 6, 9], [10, 10, 9], NearEnd];

    private static RouteRequest NearApproach(double[][]? polyline) => new(
        CorridorRouter.Around([..AroundIt, NearEnd], 8d / 12, Inch, .5),
        new(NearConnect[0], [0, 1, 0], .25), new(NearEnd, [0, 0, 1], .25),
        8d / 12, 8d / 12, Inch, .5, polyline == null ? 3 : 1, CheckPolyline: polyline);

    // The edited leg (Clearance.Check at Commit) and the searched leg (Engine.Solve) onto a terminal topped at `top`.
    private static (RouteAnswer Edited, RouteAnswer Searched) NearConnectLeg(double top) {
        var read = Capture(TallTerminal with { MaxZ = top }, request: NearApproach(NearConnect), slabs: false);
        return (read.Approach(NearApproach(NearConnect), Terminal7, Connector7),
            read.Approach(NearApproach(null), Terminal7, Connector7));
    }

    [Test]
    public void ANearConnectLegIsBlockedByItsTerminalProtrudingPastTheConnectorFaceInsideItsClearance() {
        // Top at 6.125: 0.3 in below the duct end, so the 1 in clearance (down to ~6.067) reaches into it.
        var (edited, searched) = NearConnectLeg(6.125);
        Blocked(edited);
        Assert.That(edited.Advisory.Single().Obstacle, Is.EqualTo(Terminal7), "the protrusion is the terminal's");
        Assert.That(edited.Advisory.Single().Index, Is.EqualTo(3), "the final approach");
        Assert.That(searched.Certified, Is.Empty, "no searched leg lands past the protrusion either");
        Assert.That(searched.Advisory, Is.Not.Empty, searched.Refusal);
        Assert.That(searched.Advisory.Where(o => o.Verdict == RouteVerdict.Blocked).Select(o => o.Obstacle),
            Is.Not.Empty.And.All.EqualTo(Terminal7), string.Join("; ", searched.Advisory.Select(o => $"{o.Verdict} {o.Reason}")));
        // A connector origin named past the duct end never widens the exemption beyond To: a body the run sweeps
        // through (top 6.2, above To at 6.15) still blocks.
        var past = Capture(TallTerminal with { MaxZ = 6.2 }, request: NearApproach(NearConnect), slabs: false)
            .Approach(NearApproach(NearConnect), Terminal7, [10, 10, 6.25]);
        Blocked(past);
        Assert.That(past.Advisory.Single().Obstacle, Is.EqualTo(Terminal7));
        // A connector origin that is no finite host point, or a terminal named as self, fails fast.
        Assert.Throws<ArgumentException>(() => _ = new CorridorRouter(NearApproach(NearConnect), [], new(Terminal7, [10, 10])));
        Assert.Throws<ArgumentException>(() => _ = new CorridorRouter(NearApproach(NearConnect), [], new(Terminal7, [10, 10, double.NaN])));
        Assert.Throws<ArgumentException>(() => _ = new CorridorRouter(NearApproach(NearConnect), [Terminal7], new(Terminal7, Connector7)));
        TestContext.WriteLine($"edited: {edited.Advisory.Single().Reason}; searched: " +
            string.Join("; ", searched.Advisory.Select(o => $"{o.Verdict} {o.Reason}")));
    }

    [Test]
    public void ANearConnectLegOverAFlushTerminalClears() {
        // Flush at the connector face (6.0) leaves 1.8 in; a protrusion to 6.05 still leaves 1.2 in. Both clear.
        foreach (var top in new[] { 6.0, 6.05 }) {
            var (edited, searched) = NearConnectLeg(top);
            Assert.That(edited.Certified.Single().Polyline, Is.EqualTo(NearConnect), $"top {top}: {edited.Advisory.FirstOrDefault()?.Reason}");
            Assert.That(searched.Certified, Is.Not.Empty, $"top {top}: {searched.Refusal}");
            Assert.That(searched.Certified.Select(o => o.Polyline[^1]), Is.All.EqualTo(NearEnd));
        }
    }

    // The native sibling fixture (Engine.Solve): terminals at x=25 and x=30 lie past the trunk end, so both takeoffs
    // clamp to one tap on the trunk face. The first branch certifies and becomes a planned body; every route of the
    // second leaves through it, so the search finds nothing. Space must still name that body (the keep-out after the
    // trunk's) by verifying a proposal, never answer with a bare "No path found".
    [Test]
    public void ABranchBoxedInAtASharedTapNamesItsSiblingAsTheBlocker() {
        double[][] terminals = [[25, 10, 6], [30, 10, 6]];
        var corridor = CorridorRouter.Around([[0, 0, 9], [20, 0, 9], ..terminals], 1, J7Clearance, .5);
        var trunkRequest = new RouteRequest(corridor, new([0, 0, 9], [1, 0, 0], .25), new([20, 0, 9], [-1, 0, 0], .25),
            1, 8d / 12, J7Clearance, .5, 3, KeepOuts: []);
        var boxes = terminals.Select(t => new Aabb(t[0] - .5, t[1] - .5, t[2] - 1, t[0] + .5, t[1] + .5, t[2])).ToArray();
        var read = Capture(request: trunkRequest, slabs: false, more: boxes);
        var trunk = read.Solve(trunkRequest).Certified.First();
        Assert.That(trunk.Polyline, Is.EqualTo(new[] { trunkRequest.From.Point, trunkRequest.To.Point }));
        var bodies = new CorridorRouter(trunkRequest).Envelope(trunk.Polyline).Select(b => b.Box).ToArray();
        // Engine.TakeoffOn keeps the tap 2 trunk sizes + a branch + clearance from the run end; Clearance.Tap puts the
        // port on the trunk's outward face.
        double[] tap = [20 - (2 + 8d / 12 + J7Clearance), .5, 9];
        RouteRequest Branch(double[] t, double[][] planned) => new(corridor, new(tap, [0, 1, 0], .25, ConnectionKeepOut: 0),
            new([t[0], t[1], t[2] + J7Clearance + .01], [0, 0, 1], .25), 8d / 12, 8d / 12, J7Clearance, .5, 3,
            KeepOuts: [..bodies, ..planned]);

        var near = Branch(terminals[0], []);
        var leg = read.Solve(near).Certified.First();
        Assert.That(leg.Polyline, Is.EqualTo(new[] { tap, [tap[0], 10, 9], [25, 10, 9], near.To.Point }));
        var sibling = new CorridorRouter(near).Envelope(leg.Polyline).Select(b => b.Box).ToArray();

        var farRequest = Branch(terminals[1], sibling);
        var far = read.Solve(farRequest);
        // Alone, the far branch clears: only its planned sibling can refuse it.
        Assert.That(read.Solve(Branch(terminals[1], [])).Certified, Is.Not.Empty);
        Assert.That(far.Certified, Is.Empty, "two branches through one tap are never both clear");
        Assert.That(far.Refusal, Is.Null, "a boxed-in search still verifies a proposal");
        var blocked = far.Advisory.Single();
        Assert.That(blocked.Verdict, Is.EqualTo(RouteVerdict.Blocked));
        Assert.That(blocked.KeepOutIndex, Is.EqualTo(bodies.Length), "the first sibling body, after the trunk's");
        Assert.That(blocked.Index, Is.Zero, "the shared first run off the tap");
        Assert.That(blocked.Polyline, Is.EqualTo(new[] { tap, [tap[0], 10, 9], [30, 10, 9], farRequest.To.Point }));
        TestContext.WriteLine($"far: {blocked.Verdict} {blocked.Reason} keepOut={blocked.KeepOutIndex} " +
            string.Join(" -> ", blocked.Polyline.Select(Vec3.Of)));
    }

    // Every searched proposal must hold both bend setbacks between its turns, as Verify requires. With no bodies in
    // the corridor the search once dropped 1.57 ft between two bends (2 ft owed), and every option came back UNKNOWN.
    [Test]
    public void SearchedBendsHoldBothSetbacksBetweenThem() {
        var request = new RouteRequest(CorridorRouter.Around([[0, 0, 9], [20, 0, 9], [25, 10, 6]], 1, J7Clearance, .5),
            new([20 - (2 + 8d / 12 + J7Clearance), .5, 9], [0, 1, 0], .25, ConnectionKeepOut: 0),
            new([25, 10, 6 + J7Clearance + .01], [0, 0, 1], .25), 8d / 12, 8d / 12, J7Clearance, .5, 3,
            KeepOuts: [Bounds(Trunk12x8)]);
        var answer = Capture(request: request).WithoutBodies().Solve(request);
        Assert.That(answer.Advisory.Select(o => o.Reason), Has.None.StartWith("Insufficient straight lead"));
        Assert.That(answer.Certified, Is.Not.Empty);
    }

    // A new 12x8 run crosses a kept 12x8 duct at its own elevation, and the duct spans the corridor's plan room. The
    // shared corridor must leave height for the hop over or under it, within the native maxBends default of 8.
    [Test]
    public void ACrossingRunHopsOverOrUnderAKeptDuctAtItsOwnElevation() {
        var request = new RouteRequest(CorridorRouter.Around([[10, -6, 9], [10, 6, 9]], 1, J7Clearance, .5),
            new([10, -6, 9], [0, 1, 0], .25), new([10, 6, 9], [0, -1, 0], .25), 1, 8d / 12, J7Clearance, .5, 3);
        var read = Capture(Trunk12x8, request: request, slabs: false);
        Blocked(read.Solve(request with { CheckPolyline = [request.From.Point, request.To.Point] }));
        var answer = read.Solve(request);
        var route = answer.Certified.FirstOrDefault();
        Assert.That(route, Is.Not.Null, answer.Refusal ?? string.Join("; ", answer.Advisory.Select(o => o.Reason)));
        Assert.That(route!.Polyline.Length - 2, Is.InRange(2, 4));
        var crossing = route.Polyline.Zip(route.Polyline.Skip(1)).Single(s => s.First[1] < Trunk12x8.MinY && s.Second[1] > Trunk12x8.MaxY);
        Assert.That(crossing.First[2], Is.EqualTo(crossing.Second[2]));
        Assert.That(crossing.First[2] - .5 - J7Clearance > Trunk12x8.MaxZ || crossing.First[2] + .5 + J7Clearance < Trunk12x8.MinZ, Is.True);
        Assert.That(read.Solve(request with { CheckPolyline = route.Polyline }).Certified.Single().Polyline, Is.EqualTo(route.Polyline));
        TestContext.WriteLine(string.Join(" -> ", route.Polyline.Select(Vec3.Of)));
    }

    private static Triangle3[] Packed(Triangle3[] faces) {
        static Vector3 Pack(Vec3 v) => new((float)v.X, (float)v.Y, (float)v.Z);
        return faces.Select(t => Triangle3.FromPacked(Pack(t.A), Pack(t.B), Pack(t.C), t.Prim)).ToArray();
    }

    // Placement's converted-fitting check (Clearance.Fittings): a fitting's real bounds become one straight run whose
    // reserved body is exactly that box, along its longer plan axis. Only clearance-deep bodies past a face block it,
    // and the fitting's own acquired body blocks unless it is named self.
    [TestCase(10, 9.5, 5.6, 11.2, 10.3, 6.2, 0)]
    [TestCase(10, 9, 5.6, 10.8, 11, 6.3, 1)]
    public void AFittingBodyRunReservesExactlyItsBoundsPlusClearance(double x0, double y0, double z0, double x1, double y1,
        double z1, int run) {
        double[] min = [x0, y0, z0], max = [x1, y1, z1];
        var (from, to, width, height) = CorridorRouter.BodyRun(min, max);
        Assert.That(from.Direction[run], Is.EqualTo(1), "the run follows the longer plan axis");
        Assert.That((width, height), Is.EqualTo((max[1 - run] - min[1 - run], max[2] - min[2])));
        var request = Corridor with { From = from, To = to, WidthFt = width, HeightFt = height,
            CheckPolyline = [from.Point, to.Point] };
        var body = new CorridorRouter(request).Envelope(request.CheckPolyline!).Single();
        Assert.That(body.Bend, Is.False);
        Assert.That(body.Box, Is.EqualTo((double[])[..min, ..max]).Within(1e-12), "the reserved body is the fitting's box");
        var (cx, cy) = ((x0 + x1) / 2, (y0 + y1) / 2);
        Assert.That(Capture(request: request).Solve(request).Certified, Has.Count.EqualTo(1));
        Blocked(Capture(new(cx, cy, z1 + .05, cx + .1, cy + .1, z1 + .1), request: request).Solve(request));
        Blocked(Capture(new(x1 + .1, cy, z0, x1 + .15, cy + .1, z1), request: request).Solve(request));
        Assert.That(Capture(new(cx, cy, z1 + .2, cx + .1, cy + .1, z1 + .3), request: request).Solve(request).Certified,
            Has.Count.EqualTo(1), "a body beyond the clearance leaves the fitting clear");
        var own = Capture(new(x0 + .01, y0 + .01, z0 + .01, x1 - .01, y1 - .01, z1 - .01), request: request);
        Blocked(own.Solve(request));
        Assert.That(own.Solve(request, new SubjectExclusion("doc", Host, "body-7")).Certified, Has.Count.EqualTo(1),
            "the fitting itself is left out only as self");
    }

    [Test]
    public void CompletePackedSlabsAndVerifiedEmptyCoverageCanCertify() {
        var read = Capture();
        var packed = read.Source with { Triangles = Packed(read.Source.Triangles) };
        Assert.That((read with { Source = packed }).Solve(Corridor).Certified, Has.Count.EqualTo(1));
        Assert.That(read.WithoutBodies().Solve(Corridor).Certified, Has.Count.EqualTo(1));
        var withEmptyElement = read with {
            Evidence = read.Evidence with {
                Acquisition = [..read.Evidence.Acquisition, new(Host, "empty-model-element", AcquisitionOutcome.Empty, AcquisitionReason.None)]
            }
        };
        Assert.That(withEmptyElement.Solve(Corridor).Certified, Has.Count.EqualTo(1));
        var emptyWithReason = read with {
            Evidence = read.Evidence with {
                Acquisition = [..read.Evidence.Acquisition, new(Host, "empty-model-element", AcquisitionOutcome.Empty, AcquisitionReason.GeometryRead)]
            }
        };
        Unknown(emptyWithReason.Solve(Corridor));
    }
}
