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

        public RouteAnswer Solve(RouteRequest request, params SubjectExclusion[] self) =>
            new CorridorRouter(request, self).Solve(this.Evidence, [this.Source], () => this.Evidence.Sources);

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
    public void OpenMeshesAndFullyEnclosingBodiesNeverClear() {
        var b = new Aabb(10, 2, 3, 14, 5, 7);
        var mesh = Capture(b);
        mesh.Source.Rows[2] = mesh.Source.Rows[2] with { Kind = PrimKind.Mesh };
        Unknown(mesh.Solve(Corridor));
        Unknown(Capture(b, faces => faces[..^1]).Solve(Corridor));
        Unknown(Capture(b, faces => [..faces, ..Box(new(11,3,4), new(13,4,5), 2)[1..]]).Solve(Corridor));
        Unknown(Capture(b, faces => [..faces[1..], new(faces[0].A, faces[0].C, faces[0].B, 2)]).Solve(Corridor));
        Unknown(Capture(b, _ => IBeam(12, 0, 3)[1..]).Solve(Corridor));
        Blocked(Capture(new(-5,-5,-1,45,25,13)).Solve(Corridor));
    }

    private static Read Open(Aabb box, Aabb? extent, PrimKind kind = PrimKind.Solid, IReadOnlyList<Aabb>? more = null) {
        var read = Capture(box, faces => faces[..^1], more: more);
        read.Source.Rows[2] = read.Source.Rows[2] with { Kind = kind, Extent = extent };
        return read;
    }

    private static void UnknownAt(SubjectExclusion subject, RouteAnswer answer) {
        Unknown(answer);
        Assert.That(answer.Advisory.Single().Obstacle, Is.EqualTo(subject));
    }

    [TestCase(PrimKind.Solid)]
    [TestCase(PrimKind.Mesh)]
    public void AnOpenShapeDoubtsOnlyTheRoutesThatMeetItsExtent(PrimKind kind) {
        var drawn = new Aabb(14, 2, 3, 15, 3, 4);
        var check = Corridor with { CheckPolyline = Straight };
        var off = Open(drawn, new(12, 1, 2, 18, 9, 8), kind);
        Assert.That(off.Solve(check).Certified, Has.Count.EqualTo(1), "one off the path changes nothing");
        var across = Open(drawn, new(12, 1, 2, 18, 11, 8), kind);
        UnknownAt(Body7, across.Solve(check));
        Assert.That(across.Solve(Corridor).Certified.Single().LengthFt, Is.GreaterThan(28), "the search goes around the extent");
        UnknownAt(Body7, Open(drawn, new(12, 1, 2, 18, 10 - .5 - .167 - 1e-6, 8), kind).Solve(check));
        var blind = Open(drawn, null, kind).Solve(check);
        Unknown(blind);
        Assert.That(blind.Advisory.Single().Reason, Is.EqualTo("Unverified solid for body-7."));
    }

    [Test]
    public void AProvenHitBeatsAnOpenShapeMetEarlierOnTheRoute() {
        var read = Open(new(8, 9, 5, 9, 11, 7), new(8, 9, 5, 10, 11, 7), more: [Beam]);
        var hit = read.Solve(Corridor with { CheckPolyline = Straight });
        Blocked(hit);
        Assert.That(hit.Advisory.Single().Obstacle, Is.EqualTo(new SubjectExclusion("doc", Host, "body-8")));
    }

    [Test]
    public void APortOnAnOpenBodyIsUnknownWhereAClosedOneClears() {
        var unit = new Aabb(.5, 9, 5, 2, 11, 7);
        var leaves = Corridor with { From = Corridor.From with { Connection = Body7 }, CheckPolyline = Straight };
        Assert.That(Capture(unit).Solve(leaves).Certified, Has.Count.EqualTo(1));
        UnknownAt(Body7, Open(unit, unit).Solve(leaves));
        UnknownAt(Body7, Open(unit, unit with { MaxX = 2.5 }).Solve(leaves));
        UnknownAt(Body7, Open(new(.5, 2, 5, 1, 3, 7), new(.5, 2, 5, 1, 4, 7)).Solve(leaves));
        var terminal = new Aabb(30, 9, 5, 31.5, 11, 7);
        var lands = Corridor with { CheckPolyline = Straight };
        Assert.That(Capture(terminal).Approach(lands, Body7, lands.To.Point).Certified, Has.Count.EqualTo(1));
        UnknownAt(Body7, Open(terminal, terminal).Approach(lands, Body7, lands.To.Point));
    }

    [Test]
    public void AnExtentNeverStandsInForAFailedReadOrBoundsItDoesNotHold() {
        var drawn = new Aabb(14, 2, 3, 15, 3, 4);
        var check = Corridor with { CheckPolyline = Straight };
        foreach (var extent in new Aabb?[] { null, drawn }) {
            var read = Open(drawn, extent);
            var partial = read.Evidence.Acquisition.Select(a => a.SubjectUniqueId == "body-7"
                ? a with { Outcome = AcquisitionOutcome.Partial, Reason = AcquisitionReason.Triangulate } : a).ToArray();
            Unknown((read with { Evidence = read.Evidence with { Acquisition = partial } }).Solve(check));
        }
        foreach (var bad in new[] { drawn with { MaxX = 14.5 }, drawn with { MinY = double.NaN }, Aabb.Empty }) {
            var answer = Open(drawn, bad).Solve(check);
            Unknown(answer);
            Assert.That(answer.Advisory.Single().Reason, Is.EqualTo("Invalid model bounds."));
        }
    }

    private static Triangle3[] Prism((double U, double V)[] outline, (int A, int B, int C)[] cap, double from, double to,
        Func<double, double, double, Vec3> at) {
        Vec3 P(int i, double s) => at(outline[i].U, outline[i].V, s);
        return [
            ..cap.Select(t => new Triangle3(P(t.A, from), P(t.C, from), P(t.B, from), 2)),
            ..cap.Select(t => new Triangle3(P(t.A, to), P(t.B, to), P(t.C, to), 2)),
            ..Enumerable.Range(0, outline.Length).SelectMany(i => {
                var j = (i + 1) % outline.Length;
                return new Triangle3[] { new(P(i, from), P(j, from), P(j, to), 2), new(P(i, from), P(j, to), P(i, to), 2) };
            })
        ];
    }

    private static Triangle3[] IBeam(double x, double y, double z, double length = 25) => Prism(
        [(-.5, 0), (.5, 0), (.5, .1), (.05, .1), (.05, 1.4), (.5, 1.4), (.5, 1.5), (-.5, 1.5), (-.5, 1.4), (-.05, 1.4), (-.05, .1), (-.5, .1)],
        [(0, 1, 2), (0, 2, 3), (0, 3, 10), (0, 10, 11), (10, 3, 4), (10, 4, 9), (7, 8, 9), (7, 9, 4), (7, 4, 5), (7, 5, 6)],
        y, y + length, (u, v, s) => new(x + u, s, z + v));

    private static Triangle3[] Ell(double x, double y, double leg, double thick, double z0, double z1) => Prism(
        [(0, 0), (leg, 0), (leg, thick), (thick, thick), (thick, leg), (0, leg)],
        [(0, 1, 2), (0, 2, 3), (0, 3, 4), (0, 4, 5)], z0, z1, (u, v, s) => new(x + u, y + v, s));

    private static Triangle3[] Hollow(Aabb outer, Aabb inner) => [
        ..Box(new(outer.MinX, outer.MinY, outer.MinZ), new(outer.MaxX, outer.MaxY, outer.MaxZ), 2),
        ..Box(new(inner.MinX, inner.MinY, inner.MinZ), new(inner.MaxX, inner.MaxY, inner.MaxZ), 2)
            .Select(t => new Triangle3(t.A, t.C, t.B, 2))
    ];

    private static readonly SubjectExclusion Body7 = new("doc", Host, "body-7");

    [TestCase("I-beam")]
    [TestCase("elbow")]
    [TestCase("hollow insulation")]
    [TestCase("two solids")]
    public void AClosedNonConvexSolidBlocksThePathItCrossesAndNoOther(string shape) {
        Triangle3[] Shape(double lift) => shape switch {
            "I-beam" => IBeam(15.5, -3, 5.25 + lift),
            "elbow" => Ell(15, 9, 3, 1, 5.5 + lift, 6.5 + lift),
            "hollow insulation" => Hollow(new(13, 9, 5 + lift, 18, 11, 7 + lift), new(13.1, 9.1, 5.1 + lift, 17.9, 10.9, 6.9 + lift)),
            _ => [..Box(new(12, 9, 5 + lift), new(13, 11, 7 + lift), 2), ..Box(new(17, 9, 5 + lift), new(18, 11, 7 + lift), 2)]
        };
        var across = Capture(Beam, _ => Shape(0));
        var hit = across.Solve(Corridor with { CheckPolyline = Straight });
        Blocked(hit);
        Assert.That(hit.Advisory.Single().Obstacle, Is.EqualTo(Body7));
        var around = across.Solve(Corridor);
        Assert.That(around.Certified.Single().LengthFt, Is.GreaterThan(28), "the search goes around it");
        var above = Capture(Beam, _ => Shape(3));
        Assert.That(above.Solve(Corridor).Certified.Single().Polyline, Is.EqualTo(Straight), "one off the path changes nothing");
    }

    private static IEnumerable<TestCaseData> ThinHits() =>
        from place in new[] { "bend", "offset leg", "straight run" }
        from part in new[] { "flange tip", "elbow arm", "web" }
        from axis in Enumerable.Range(0, 3)
        where part != "web" || axis == 1 || axis == 0 && place == "bend"
        select new TestCaseData(place, part, axis);

    [TestCaseSource(nameof(ThinHits))]
    public void AThinPartThatReachesTheDuctBlocksItWhereverItHitsAndHoweverTheShapeIsTurned(string place, string part, int axis) {
        Vec3 tip = place switch { "bend" => new(6.6, 14.4, 6), "offset leg" => new(15, 14.4, 6), _ => new(15, 10.4, 6) };
        Vec3 Turn(double outward, double across, double along) => axis switch {
            0 => new(tip.X - along, tip.Y + outward, tip.Z + across),
            1 when part == "web" => new(tip.X - outward, tip.Y + along, tip.Z + across),
            1 => new(tip.X - across, tip.Y + along, tip.Z + outward),
            _ => new(tip.X - across, tip.Y + outward, tip.Z + along)
        };
        Vec3 Set(Vec3 v) => part switch {
            "flange tip" => Turn(v.X + .45, v.Z - .05, v.Y - .05),
            "web" => Turn(v.X, v.Z - .75, v.Y - .05),
            _ => Turn(2.95 - v.X, v.Y - .05, v.Z - .05)
        };
        var solid = (part == "elbow arm" ? Ell(0, 0, 3, .1, 0, 5) : IBeam(0, 0, 0, 5))
            .Select(t => new Triangle3(Set(t.A), Set(t.B), Set(t.C), 2)).ToArray();

        var duct = place == "straight run"
            ? new Dictionary<string, Obb> { [place] = Obb.FromSegment(new(2, 10, 6), new(30, 10, 6), 1, 1) }
            : new Dictionary<string, Obb> {
                ["first leg"] = Obb.FromSegment(new(7, 10.5, 6), new(7, 13.5, 6), 1, 1),
                ["bend"] = Obb.FromSegment(new(6.5, 14, 6), new(7.5, 14, 6), 1, 1),
                ["offset leg"] = Obb.FromSegment(new(7.5, 14, 6), new(23.5, 14, 6), 1, 1)
            };
        Assert.That(duct.Where(d => solid.Any(t => Geom.BoxTriangle(d.Value, t, 1, out _) < 0)).Select(d => d.Key),
            Is.EqualTo(new[] { place }), "its material crosses the duct there and nowhere else");
        var box = solid.Aggregate(Aabb.Empty, (b, t) => b.Include(t.A).Include(t.B).Include(t.C));
        Vec3 centre = new((box.MinX + box.MaxX) / 2, (box.MinY + box.MaxY) / 2, (box.MinZ + box.MaxZ) / 2);
        Assert.That(new[] { new Aabb(6.5, 10, 5.5, 7.5, 14.5, 6.5), new Aabb(6.5, 13.5, 5.5, 24.5, 14.5, 6.5), new Aabb(2, 9.5, 5.5, 30, 10.5, 6.5) }
            .Any(b => b.Contains(centre)), Is.False, "the shape is centred outside the duct");

        var answer = Capture(Beam, _ => solid).Solve(Corridor with { CheckPolyline = place == "straight run" ? Straight : Offset });
        Blocked(answer);
        Assert.That(answer.Advisory.Single().Obstacle, Is.EqualTo(Body7));
        if (part != "web") Assert.That(answer.Advisory.Single().Reason, Does.StartWith(place == "bend" ? "Bend" : "Segment"));
    }

    [Test]
    public void ARouteBuriedInASolidOrSealedInItsVoidIsBlockedThoughItTouchesNoFace() {
        var buried = Capture(Beam, _ => Ell(-20, -20, 90, 45, -20, 30));
        var sealedIn = Capture(Beam, _ => Hollow(new(-20, -20, -20, 60, 50, 30), new(-10, -10, -10, 50, 40, 20)));
        foreach (var read in new[] { buried, sealedIn }) {
            Blocked(read.Solve(Corridor with { CheckPolyline = Straight }));
            Blocked(read.Solve(Corridor with { CheckPolyline = Offset }));
            var searched = read.Solve(Corridor);
            Blocked(searched);
            Assert.That(searched.Advisory.Single().Obstacle, Is.EqualTo(Body7));
        }
    }

    private const double Duct22 = 22d / 12, Duct10 = 10d / 12;

    private static (Read Read, RouteRequest Request) UnderSlab(double above) {
        double[][] ports = [[0, 0, 9], [30, 0, 9]];
        var request = new RouteRequest(CorridorRouter.Around(ports, Duct22, J7Clearance, .5), new(ports[0], [1, 0, 0], .25),
            new(ports[1], [-1, 0, 0], .25), Duct22, Duct10, J7Clearance, .5, 5);
        return (Capture(new(14.75, -.25, 0, 15.25, .25, 9 + above), request: request, slabs: false,
            more: [new(-40, -40, 9 + above, 70, 40, 10 + above)]), request);
    }

    [Test]
    public void AFlatBendFitsUnderALowSlabAndStillNeedsTheDuctsOwnHeight() {
        double[][] sidestep = [[0, 0, 9], [4, 0, 9], [4, 6, 9], [26, 6, 9], [26, 0, 9], [30, 0, 9]];
        foreach (var above in new[] { 2.0, Duct10 / 2 + J7Clearance + .01 }) {
            var (read, request) = UnderSlab(above);
            Assert.That(read.Solve(request with { CheckPolyline = sidestep }).Certified, Has.Count.EqualTo(1));
            var searched = read.Solve(request).Certified;
            Assert.That(searched, Is.Not.Empty, $"slab {above} ft above the centreline");
            Assert.That(searched.All(o => o.Polyline.Length > 2), Is.True, "the column stands on the straight run");
        }
        var (tight, low) = UnderSlab(Duct10 / 2 + J7Clearance - .01);
        Blocked(tight.Solve(low with { CheckPolyline = sidestep }));
        Assert.That(tight.Solve(low).Certified, Is.Empty);
    }

    [Test]
    public void ARisingBendKeepsItsFullTurnRoomUnderTheSlab() {
        var (read, request) = UnderSlab(2);
        double[][] dip = [[0, 0, 9], [4, 0, 9], [4, 0, 3], [4, 6, 3]];
        var rising = read.Solve(request with { To = new(dip[^1], [0, -1, 0], .25), CheckPolyline = dip });
        Blocked(rising);
        Assert.That(rising.Advisory.Single().Reason, Does.StartWith("Bend"));
        var column = Capture(new(6, 1.5, 8.9, 6.1, 1.6, 9.1), request: request, slabs: false);
        var corner = column.Solve(request with { To = new([4, 10, 9], [0, -1, 0], .25), CheckPolyline = [[0, 0, 9], [4, 0, 9], [4, 10, 9]] });
        Blocked(corner);
        Assert.That(corner.Advisory.Single().Reason, Does.StartWith("Bend"), "a flat bend keeps its turn room in its own plane");
    }

    [Test]
    public void ClosedObliqueConvexShellSteersAndIsCheckedAtTheEnd() {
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
        var read = Capture(new(2.03,10.667,5.5,2.2,11.5,6.5), Packed);
        var request = Corridor with { KeepOuts = [[15,9,5,16,11,7]] };
        Blocked(read.Solve(request with { CheckPolyline = Straight }));
        var options = read.Solve(request with { MaxOptions = 5 }).Advisory;
        Assert.That(options.Any(o => o.Verdict == RouteVerdict.Unknown && o.LengthFt > 28), Is.True);
        Assert.That(options.First().Verdict, Is.EqualTo(RouteVerdict.Unknown));
        Assert.That(read.Solve(request).Advisory.Single().Verdict, Is.EqualTo(RouteVerdict.Unknown));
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
        Blocked(read.Solve(edit, mine with { Placement = new("doc", "other") }));
        var other = read.Solve(edit, new SubjectExclusion("doc", Host, "body-2"));
        Blocked(other);
        Assert.That(other.Advisory.Single().Obstacle, Is.EqualTo(mine));
        var filtered = read with { Evidence = read.Evidence with {
            Resolved = read.Evidence.Resolved with { Exclusions = [mine] } } };
        Unknown(filtered.Solve(edit, mine));
        Unknown((read with { Source = read.Source with { Triangles = read.Source.Triangles[..^1] } }).Solve(edit, mine));
    }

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
        var unnamed = read.Solve(Branch with { From = Branch.From with { ConnectionKeepOut = null }, CheckPolyline = straight });
        Blocked(unnamed);
        Assert.That(unnamed.Advisory.Single().KeepOutIndex, Is.Zero);
        foreach (var y in new[] { 3.6, 3.4 }) {
            var off = Branch with { From = Branch.From with { Point = [16, y, 6] } };
            Unknown(read.Solve(off with { CheckPolyline = [off.From.Point, off.To.Point] }));
        }
        Unknown(read.Solve(Branch with { From = Branch.From with { ConnectionKeepOut = 1 }, CheckPolyline = straight }));
        var back = Branch with { To = new([8, .8, 6], [0, 1, 0], 1) };
        var crossing = read.Solve(back with { CheckPolyline = [back.From.Point, [16, 8, 6], [8, 8, 6], back.To.Point] });
        Blocked(crossing);
        Assert.That(crossing.Advisory.Single().KeepOutIndex, Is.Zero);
        var beside = read.Solve(Branch with { KeepOuts = [Trunk, [16.3, 5, 5.5, 17, 6, 6.5]], CheckPolyline = straight });
        Blocked(beside);
        Assert.That(beside.Advisory.Single().KeepOutIndex, Is.EqualTo(1));
    }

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
        Assert.That(bodies.First(b => b.Bend).Box, Is.EqualTo(new double[] { 5, 8, 5.5, 9, 12, 6.5 }));
        Assert.That(bodies.First().Box, Is.EqualTo(new double[] { 2, 9.5, 5.5, 7, 10.5, 6.5 }));
    }

    private static readonly Aabb Trunk12x8 = new(0, -.5, 9 - 4d / 12, 20, .5, 9 + 4d / 12);
    private const double J7Clearance = 2d / 12;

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
        var crossing = read.Approach(Approach(Crossing), Terminal7, Connector7);
        Blocked(crossing);
        Assert.That(crossing.Advisory.Single().Obstacle, Is.EqualTo(Terminal7), "the terminal blocks its own branch");
        Assert.That(crossing.Advisory.Single().Index, Is.Zero, "the first run, through the terminal's lower body");
        Assert.That(read.Approach(Approach(AroundIt), Terminal7, Connector7).Certified.Single().Polyline, Is.EqualTo(AroundIt));
        var unexempt = read.Solve(Approach(AroundIt));
        Blocked(unexempt);
        Assert.That(unexempt.Advisory.Single().Index, Is.EqualTo(3), "without the exemption only the final approach meets it");
        var shortDrop = read.Approach(Approach(ShortDrop), Terminal7, Connector7);
        Blocked(shortDrop);
        Assert.That(shortDrop.Advisory.Single().Obstacle, Is.EqualTo(Terminal7));
        Assert.That(shortDrop.Advisory.Single().Index, Is.EqualTo(1), "the bend above the connector");
        var sideways = read.Approach(Approach(Sideways), Terminal7, Connector7);
        Assert.That(sideways.Certified, Is.Empty);
        Assert.That(sideways.Advisory.Single().Reason, Does.StartWith("Insufficient straight lead, wrong port direction"));
        var recessed = Capture(TallTerminal with { MaxZ = 6.5 }, request: Approach(AroundIt), slabs: false)
            .Approach(Approach(AroundIt), Terminal7, Connector7);
        Blocked(recessed);
        Assert.That(recessed.Advisory.Single().Obstacle, Is.EqualTo(Terminal7));
        Assert.That(recessed.Advisory.Single().Index, Is.EqualTo(3));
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

    private const double Inch = 1d / 12;
    private static readonly double[] NearEnd = [10, 10, 6.15];
    private static readonly double[][] NearConnect = [[10, 2, 3], [10, 6, 3], [10, 6, 9], [10, 10, 9], NearEnd];

    private static RouteRequest NearApproach(double[][]? polyline) => new(
        CorridorRouter.Around([..AroundIt, NearEnd], 8d / 12, Inch, .5),
        new(NearConnect[0], [0, 1, 0], .25), new(NearEnd, [0, 0, 1], .25),
        8d / 12, 8d / 12, Inch, .5, polyline == null ? 3 : 1, CheckPolyline: polyline);

    private static (RouteAnswer Edited, RouteAnswer Searched) NearConnectLeg(double top) {
        var read = Capture(TallTerminal with { MaxZ = top }, request: NearApproach(NearConnect), slabs: false);
        return (read.Approach(NearApproach(NearConnect), Terminal7, Connector7),
            read.Approach(NearApproach(null), Terminal7, Connector7));
    }

    [Test]
    public void ANearConnectLegIsBlockedByItsTerminalProtrudingPastTheConnectorFaceInsideItsClearance() {
        var (edited, searched) = NearConnectLeg(6.125);
        Blocked(edited);
        Assert.That(edited.Advisory.Single().Obstacle, Is.EqualTo(Terminal7), "the protrusion is the terminal's");
        Assert.That(edited.Advisory.Single().Index, Is.EqualTo(3), "the final approach");
        Assert.That(searched.Certified, Is.Empty, "no searched leg lands past the protrusion either");
        Assert.That(searched.Advisory, Is.Not.Empty, searched.Refusal);
        Assert.That(searched.Advisory.Where(o => o.Verdict == RouteVerdict.Blocked).Select(o => o.Obstacle),
            Is.Not.Empty.And.All.EqualTo(Terminal7), string.Join("; ", searched.Advisory.Select(o => $"{o.Verdict} {o.Reason}")));
        var past = Capture(TallTerminal with { MaxZ = 6.2 }, request: NearApproach(NearConnect), slabs: false)
            .Approach(NearApproach(NearConnect), Terminal7, [10, 10, 6.25]);
        Blocked(past);
        Assert.That(past.Advisory.Single().Obstacle, Is.EqualTo(Terminal7));
        Assert.Throws<ArgumentException>(() => _ = new CorridorRouter(NearApproach(NearConnect), [], new(Terminal7, [10, 10])));
        Assert.Throws<ArgumentException>(() => _ = new CorridorRouter(NearApproach(NearConnect), [], new(Terminal7, [10, 10, double.NaN])));
        Assert.Throws<ArgumentException>(() => _ = new CorridorRouter(NearApproach(NearConnect), [Terminal7], new(Terminal7, Connector7)));
        TestContext.WriteLine($"edited: {edited.Advisory.Single().Reason}; searched: " +
            string.Join("; ", searched.Advisory.Select(o => $"{o.Verdict} {o.Reason}")));
    }

    [Test]
    public void ANearConnectLegOverAFlushTerminalClears() {
        foreach (var top in new[] { 6.0, 6.05 }) {
            var (edited, searched) = NearConnectLeg(top);
            Assert.That(edited.Certified.Single().Polyline, Is.EqualTo(NearConnect), $"top {top}: {edited.Advisory.FirstOrDefault()?.Reason}");
            Assert.That(searched.Certified, Is.Not.Empty, $"top {top}: {searched.Refusal}");
            Assert.That(searched.Certified.Select(o => o.Polyline[^1]), Is.All.EqualTo(NearEnd));
        }
    }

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
