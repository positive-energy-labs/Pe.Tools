using System.Diagnostics;
using System.Numerics;
using Pe.Shared.RevitData.Space;
using Pe.Space;
using static Pe.Shared.Portable.Tests.SpaceGeometryTests;

namespace Pe.Shared.Portable.Tests;

public sealed class SpaceRouteTests {
    private static readonly Placement Host = new("doc", null);
    private static readonly SourceObservation Observation = new(Host, "doc", new(RevisionKind.Observed, 9, null, null),
        [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], SceneSourceState.Loaded);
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

        public Read WithoutBodies() => new(
            this.Evidence with { Acquisition = [], Resolved = this.Evidence.Resolved with { Categories = [] } },
            this.Source with { Rows = [], Triangles = [] });
    }

    private static Read Capture(Aabb? obstacle = null, Func<Triangle3[], Triangle3[]>? change = null,
        RouteRequest? request = null) {
        var triangles = new List<Triangle3>();
        var rows = new List<PrimRow>();
        Add(2, new(-5, -5, -1, 45, 25, 0));
        Add(3, new(-5, -5, 12, 45, 25, 13));
        if (obstacle is { } box) Add(7, box);
        var region = new CorridorRouter(request ?? Corridor).Corridor;
        double[] reach = (from x in new[] { region.MinX, region.MaxX }
                          from y in new[] { region.MinY, region.MaxY }
                          from z in new[] { region.MinZ, region.MaxZ }
                          from value in new[] { x, y, z } select value).ToArray();
        var resolved = new Resolved([SourceKind.Host], ["Body"], [PrimKind.Solid, PrimKind.Mesh], [], [], region, [reach]);
        var evidence = new SpatialEvidence("doc", 9, DateTime.UtcNow, SpatialEvidence.HostInternalFt, resolved, [Observation],
            rows.Select(r => new Acquisition(Host, r.UniqueId, AcquisitionOutcome.Acquired, AcquisitionReason.None)).ToArray(), []);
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
        Unknown(read.Solve(request with { KeepOuts = [[8,14,5,9,15,7]] }));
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
        var next = Observation with { Revision = Observation.Revision with { Epoch = 10 } };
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
            e with { Resolved = e.Resolved with { Representation = "proxy" } },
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
        var link = Observation with { Placement = placed, DocumentKey = "link-doc" };
        var other = Capture(LeadBox);
        var basis = host.Evidence with {
            Sources = [Observation, link],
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
    public void OverlappingReservedBendEnvelopesAreBlockedEvenAtThePrecisionLimit() {
        const double next = 7 + 4 + .167 + 5e-9;
        var answer = Capture().Solve(Corridor with { CheckPolyline =
            [Corridor.From.Point, [7,10,6], [7,14,6], [next,14,6], [next,10,6], Corridor.To.Point] });
        Assert.That(answer.Advisory.Single().Reason, Does.Contain("itself"));
        Blocked(answer);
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
    public void TurnFromRiserIntoXRotatesWidthFromXToZ() {
        var request = new RouteRequest([0,0,.5,32,20,20], new([10,2,5],[0,1,0],1), new([25,8,12],[-1,0,0],1),
            2, .5, .1, .25, 1, CheckPolyline: [[10,2,5],[10,8,5],[10,8,12],[25,8,12]]);
        var read = Capture(request: request);
        // Keep the floor and leave the upper story open.
        read = new(read.Evidence with { Acquisition = [read.Evidence.Acquisition[0]] },
            read.Source with { Rows = read.Source.Rows[..1], Triangles = read.Source.Triangles[..12] });
        Blocked(read.Solve(request with { KeepOuts = [[20,7.9,12.7,21,8.1,12.9]] }));
        Assert.That(read.Solve(request with { KeepOuts = [[20,8.7,11.9,21,8.9,12.1]] }).Certified, Has.Count.EqualTo(1));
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
        var link = Observation with { Placement = placed, DocumentKey = "link-doc",
            ToHost = [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,-offset,0,1] };
        var basis = host.Evidence with {
            Sources = [Observation, link],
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

    private static Triangle3[] Packed(Triangle3[] faces) {
        static Vector3 Pack(Vec3 v) => new((float)v.X, (float)v.Y, (float)v.Z);
        return faces.Select(t => Triangle3.FromPacked(Pack(t.A), Pack(t.B), Pack(t.C), t.Prim)).ToArray();
    }

    [Test]
    public void CompletePackedSlabsAndVerifiedEmptyCoverageCanCertify() {
        var read = Capture();
        var packed = read.Source with { Triangles = Packed(read.Source.Triangles) };
        Assert.That((read with { Source = packed }).Solve(Corridor).Certified, Has.Count.EqualTo(1));
        Assert.That(read.WithoutBodies().Solve(Corridor).Certified, Has.Count.EqualTo(1));
    }

    [Test]
    public void PackedRoundingCannotCertifyAnApparentGapNear1300Feet() {
        var request = Corridor with { Corridor = [0,1290,.5,32,1310,11.5],
            From = Corridor.From with { Point = [2,1300,6] }, To = Corridor.To with { Point = [30,1300,6] },
            ClearanceFt = .16697, CheckPolyline = [[2,1300,6], [30,1300,6]] };
        var box = new Aabb(15,1300.666965,5,16,1302,7);
        var read = Capture(box, Packed, request);
        Assert.That(box.MinY, Is.LessThan(1300.5 + request.ClearanceFt));
        Assert.That(read.Source.Rows[2].Box.MinY, Is.GreaterThan(1300.5 + request.ClearanceFt));
        Unknown(read.Solve(request));
    }

    [Test]
    public void PortableTimingSeparatesCaptureLoadedSearchAndEditedRecheck() {
        var request = Corridor with { Waypoints = [[8,14,6], [22,14,6]] };
        var read = Capture();
        var route = read.Solve(request).Certified.Single();
        var edit = request with { CheckPolyline = route.Polyline };
        const int n = 100;
        Measure("portable input construction", () => Capture());
        Measure("loaded search and verification", () => read.Solve(request).Certified.Single());
        Measure("loaded edited verification", () => read.Solve(edit).Certified.Single());
        Measure("steering including input construction", () => Capture().Solve(request).Certified.Single());
        static void Measure(string name, Action action) {
            action();
            var clock = Stopwatch.StartNew();
            for (var i = 0; i < n; i++) action();
            TestContext.WriteLine($"{name}: {clock.Elapsed.TotalMilliseconds / n:F4} ms/call over {n}");
        }
    }
}
