using NetTopologySuite.Geometries;
using Pe.Revit.Partition;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;

namespace Pe.Partition.Tests;

public sealed class RailNetworkTests {
    private static readonly Handle H = new("doc", 1, "u", null, "Walls", PrimKind.Solid);

    private static Rail R(double x0, double y0, double x1, double y1, double t = 0.5) => new([x0, y0], [x1, y1], t, "synthetic", H);

    private static double[] Box(double x0, double y0, double x1, double y1) => [x0, y0, x1, y0, x1, y1, x0, y1];

    private static (RailNetwork Net, IReadOnlyList<Polygon> Faces) Solve(double[] zone, OpeningEvidence? ev, params Rail[] rails) {
        var net = Rails.Network(rails, [zone], ev ?? OpeningEvidence.None);
        var (faces, bands) = Rails.Faces(net);
        var domain = Pe.Revit.Partition.Solve.GeometryOf([zone]);
        Assert.That(faces.Sum(f => f.Area) + bands.Sum(b => b.Area), Is.EqualTo(domain.Area).Within(1e-6), "rooms and bands must tile the zone");
        for (var i = 0; i < faces.Count; i++)
            for (var j = i + 1; j < faces.Count; j++)
                Assert.That(faces[i].Intersection(faces[j]).Area, Is.LessThan(1e-6), $"overlap {i}/{j}");
        return (net, faces);
    }

    private static void AllOrthogonal(IEnumerable<Polygon> faces) {
        foreach (var f in faces) {
            var c = f.ExteriorRing.Coordinates;
            for (var k = 1; k < c.Length; k++)
                Assert.That(Math.Min(Math.Abs(c[k].X - c[k - 1].X), Math.Abs(c[k].Y - c[k - 1].Y)), Is.LessThan(1e-6), $"diagonal edge {c[k - 1]} {c[k]}");
        }
    }

    private static Polygon At(IReadOnlyList<Polygon> faces, double x, double y) =>
        faces.Single(f => f.Contains(new Point(x, y)));

    [Test]
    public void L_of_rooms_door_separates_and_cased_opening_joins() {
        var zone = new double[] { 0, 0, 30, 0, 30, 10, 10, 10, 10, 30, 0, 30 };
        var door = new OpeningEvidence([[10.1, 3.2, 12.5, 3.2]], [], [], []);
        var (net, faces) = Solve(zone, door,
            R(0.25, 0.25, 29.75, 0.25), R(29.75, 0.25, 29.75, 9.75), R(29.75, 9.75, 10.25, 9.75),
            R(10.25, 9.75, 10.25, 29.75), R(10.25, 29.75, 0.25, 29.75), R(0.25, 29.75, 0.25, 0.25),
            R(10, 0.5, 10, 3), R(10, 6, 10, 9.5),
            R(0.5, 10, 3, 10), R(6, 10, 9.75, 10),
            R(20, 0.5, 20, 9.5));
        Assert.That(net.Openings.Count(o => o.Kind == SegKind.Door), Is.EqualTo(1));
        Assert.That(net.Openings.Count(o => o.Kind == SegKind.Cased), Is.EqualTo(1));
        Assert.That(net.Openings.All(o => Math.Abs(o.WidthFt - 3) < 1e-9), Is.True);
        Assert.That(faces, Has.Count.EqualTo(3));
        Assert.That(At(faces, 5, 5), Is.SameAs(At(faces, 5, 20)), "cased opening joins the corner and the arm");
        Assert.That(At(faces, 5, 5), Is.Not.SameAs(At(faces, 15, 5)), "door separates");
        Assert.That(At(faces, 15, 5), Is.Not.SameAs(At(faces, 25, 5)));
        Assert.That(At(faces, 15, 5).Area, Is.EqualTo(10 * 10).Within(1e-6), "rooms run to the rail axis and the zone edge");
        AllOrthogonal(faces);
    }

    [Test]
    public void T_junction_meets_the_axis_square() {
        var (_, faces) = Solve(Box(0, 0, 20, 10), null, R(0, 5, 20, 5), R(10, 5.25, 10, 10));
        Assert.That(faces, Has.Count.EqualTo(3));
        AllOrthogonal(faces);
        Assert.That(At(faces, 5, 8).Area, Is.EqualTo(50).Within(1e-6));
        Assert.That(At(faces, 5, 8).Coordinates.Any(c => c.Distance(new Coordinate(10, 5)) < 1e-6), Is.True);
    }

    [Test]
    public void Bent_wall_corner_closes_on_both_extensions() {
        var (_, faces) = Solve(Box(0, 0, 20, 10), null, R(0, 5, 9.75, 5), R(10, 5.25, 10, 10));
        Assert.That(faces, Has.Count.EqualTo(2));
        AllOrthogonal(faces);
        Assert.That(At(faces, 5, 8).Area, Is.EqualTo(50).Within(1e-6));
    }

    [Test]
    public void One_foot_gap_closes() {
        var (net, faces) = Solve(Box(0, 0, 20, 10), null, R(10, 0, 10, 4.5), R(10, 5.5, 10, 10));
        Assert.That(net.Openings, Is.Empty);
        Assert.That(net.Segments.Count(s => s.Kind == SegKind.Closed), Is.EqualTo(1));
        Assert.That(faces, Has.Count.EqualTo(2));
    }

    [TestCase(false, false, SegKind.Cased, 1)]
    [TestCase(true, false, SegKind.Door, 2)]
    [TestCase(false, true, SegKind.Headed, 1)]
    public void Three_foot_gap_is_an_opening_not_a_wall(bool doorInk, bool headerInk, SegKind kind, int faceCount) {
        var ev = new OpeningEvidence(doorInk ? [[10, 3.6, 12.5, 3.6]] : [],
            headerInk ? [[9.75, 3, 9.75, 7], [10.25, 3, 10.25, 7]] : [], [], []);
        var (net, faces) = Solve(Box(0, 0, 20, 10), ev, R(10, 0, 10, 3.5), R(10, 6.5, 10, 10));
        Assert.That(net.Openings, Has.Count.EqualTo(1));
        Assert.That(net.Openings[0].Kind, Is.EqualTo(kind));
        Assert.That(net.Openings[0].WidthFt, Is.EqualTo(3).Within(1e-9));
        Assert.That(faces, Has.Count.EqualTo(faceCount));
    }

    [TestCase(0.5)]
    [TestCase(1.0)]
    public void Door_panel_standing_off_the_wall_face_is_still_a_door(double clear) {
        var x = 10.25 + clear;
        var panel = new[] { x, 3.5, x + 0.2, 3.5, x + 0.2, 6.5, x, 6.5 };
        var (net, faces) = Solve(Box(0, 0, 20, 10), new OpeningEvidence([panel], [], [], [panel]), R(10, 0, 10, 3.5), R(10, 6.5, 10, 10));
        Assert.That(net.Openings.Single().Kind, Is.EqualTo(SegKind.Door));
        Assert.That(faces, Has.Count.EqualTo(2));
    }

    [TestCase(2.99, 3.0)]
    [TestCase(3.01, 2.75)]
    public void Beyond_three_degrees_the_gap_ends_at_the_cross_wall_face_instead_of_the_axis(double angle, double widthFt) {
        var offset = 12 * Math.Tan(angle * Math.PI / 180);
        var network = Rails.Network([R(10, 0, 10, 12), R(10, 15, 10 + offset, 27)], [Box(0, 0, 20, 27)], OpeningEvidence.None);
        Assert.That(network.Openings.Single().WidthFt, Is.EqualTo(widthFt));
    }

    [TestCase(0.50, SegKind.Door)]
    [TestCase(0.51, SegKind.Cased)]
    public void Door_ink_is_sought_half_a_foot_past_the_wall_face(double clear, SegKind expected) {
        var x = 10.25 + clear;
        var evidence = new OpeningEvidence([[x, 4, x, 6]], [], [], []);
        var (net, _) = Solve(Box(0, 0, 20, 10), evidence, R(10, 0, 10, 3.5), R(10, 6.5, 10, 10));
        Assert.That(net.Openings.Single().Kind, Is.EqualTo(expected));
    }

    [TestCase(1.50, 1)]
    [TestCase(1.51, 0)]
    public void Envelope_wall_faces_must_be_within_one_and_a_half_feet_of_the_edge(double distance, int bands) {
        var axis = distance + 0.25;
        var (net, _) = Solve(Box(0, 0, 20, 10), null, R(axis, 0, axis, 10));
        Assert.That(Rails.Faces(net).Bands, Has.Count.EqualTo(bands));
    }

    [TestCase(0.99, 2)]
    [TestCase(1.01, 3)]
    public void A_strip_too_narrow_for_a_one_foot_circle_merges_into_its_neighbour(double width, int rooms) {
        var (_, faces) = Solve(Box(0, 0, 20, 10), null, R(8, 0, 8, 10), R(8 + width, 0, 8 + width, 10));
        Assert.That(faces, Has.Count.EqualTo(rooms));
    }

    [TestCase(1.24, SegKind.Door)]
    [TestCase(1.59, SegKind.Cased)]
    public void Project_D_IFC_door_1310394_spans_the_gap_away_from_its_wall_axis(double offsetFt, SegKind expected) {
        var x = 10 + offsetFt;
        var panel = new[] { x, 3.5, x + 0.2, 3.5, x + 0.2, 6.5, x, 6.5 };
        var evidence = new OpeningEvidence([panel], [], [], [panel]);
        var (net, _) = Solve(Box(0, 0, 20, 10), evidence, R(10, 0, 10, 3.5, 0.58), R(10, 6.5, 10, 10, 0.58));
        Assert.That(net.Openings.Single().Kind, Is.EqualTo(expected));
    }

    [TestCase(10.0, 1)]
    [TestCase(10.01, 0)]
    public void Open_plan_beyond_ten_feet_does_not_get_an_opening(double gapFt, int openings) {
        var (net, _) = Solve(Box(0, 0, 20, 20), null, R(10, 0, 10, 5), R(10, 5 + gapFt, 10, 20));
        Assert.That(net.Openings, Has.Count.EqualTo(openings));
    }

    [TestCase(12.65, 0.0, SegKind.Headed)]
    [TestCase(12.40, 0.0, SegKind.Cased)]
    [TestCase(12.65, 10.65, SegKind.Closed)]
    [TestCase(12.65, 10.40, SegKind.Headed)]
    public void Header_requires_80_percent_but_knee_wall_over_60_percent_of_the_middle_takes_precedence(
        double headerEnd, double wallEnd, SegKind expected) {
        var evidence = new OpeningEvidence([], [[10, 5, 10, headerEnd]], wallEnd == 0 ? [] : [[10, 5, 10, wallEnd]], []);
        var (net, _) = Solve(Box(0, 0, 20, 20), evidence, R(10, 0, 10, 5), R(10, 15, 10, 20));
        Assert.That(net.Openings.Single().Kind, Is.EqualTo(expected));
    }

    [Test]
    public void Gap_filled_by_wall_ink_without_a_rail_is_wall_not_opening() {
        var ev = new OpeningEvidence([], [], [[9.75, 3.5, 9.75, 6.5], [10.25, 3.5, 10.25, 6.5]], []);
        var (net, faces) = Solve(Box(0, 0, 20, 10), ev, R(10, 0, 10, 3.5), R(10, 6.5, 10, 10));
        Assert.That(net.Openings.Single().Kind, Is.EqualTo(SegKind.Closed));
        Assert.That(faces, Has.Count.EqualTo(2));
    }

    [Test]
    public void Wall_stopping_short_of_a_cross_wall_is_an_opening() {
        var ev = new OpeningEvidence([[10, 5, 12, 5]], [], [], []);
        var (net, faces) = Solve(Box(0, 0, 20, 10), ev, R(0, 7, 20, 7), R(10, 0, 10, 3.75));
        Assert.That(net.Openings.Single().Kind, Is.EqualTo(SegKind.Door));
        Assert.That(net.Openings.Single().WidthFt, Is.EqualTo(3).Within(1e-9));
        Assert.That(faces, Has.Count.EqualTo(3));
        AllOrthogonal(faces);
    }

    [Test]
    public void Envelope_rail_bounds_rooms_at_its_outer_face_and_the_band_is_set_aside() {
        var net = Rails.Network([R(1.0, 0, 1.0, 10), R(1.25, 5, 20, 5)], [Box(0, 0, 20, 10)], OpeningEvidence.None);
        var (rooms, bands) = Rails.Faces(net);
        Assert.That(rooms, Has.Count.EqualTo(2));
        Assert.That(bands, Has.Count.EqualTo(1));
        Assert.That(bands[0].Area, Is.EqualTo(0.75 * 10).Within(1e-6), "band runs from the outer face to the zone edge");
        Assert.That(Rails.Width(bands[0]), Is.EqualTo(0.75).Within(0.02));
        Assert.That(At(rooms, 5, 2).Area, Is.EqualTo(19.25 * 5).Within(1e-6), "room runs to the outer face, wall thickness included");
        Assert.That(At(rooms, 5, 2).Coordinates.Any(c => c.Distance(new Coordinate(0.75, 5)) < 1e-6), Is.True, "cross wall runs on to the outer face");
        AllOrthogonal(rooms);
    }

    [Test]
    public void Collinear_envelope_rails_with_a_gap_keep_the_band_out_of_the_room() {
        var net = Rails.Network([R(1.0, 0, 1.0, 3.5), R(1.0, 6.5, 1.0, 10)], [Box(0, 0, 20, 10)], OpeningEvidence.None);
        var (rooms, bands) = Rails.Faces(net);
        Assert.That(net.Openings.Single().Kind, Is.EqualTo(SegKind.Cased));
        Assert.That(rooms.Single().Area, Is.EqualTo((19.25 * 10) + (0.75 * 3)).Within(1e-6));
        Assert.That(bands.Sum(b => b.Area), Is.EqualTo(0.75 * 7).Within(1e-6));
    }

    [Test]
    public void Cased_bar_joins_every_face_along_it_not_only_at_its_midpoint() {
        var zone = Box(0, 0, 20, 20);
        var z = Enumerable.Range(0, 4).Select(k => new RailSegment([zone[2 * k], zone[(2 * k) + 1]], [zone[(2 * k + 2) % 8], zone[(2 * k + 3) % 8]], SegKind.Zone));
        var bar = new Opening([4, 10], [12, 10], 8, SegKind.Cased, 0, 0, 0);
        var net = new RailNetwork([.. z,
            new RailSegment([0, 10], [4, 10], SegKind.Wall), new RailSegment([12, 10], [20, 10], SegKind.Wall),
            new RailSegment([6, 0], [6, 10], SegKind.Wall), new RailSegment(bar.A, bar.B, SegKind.Cased)], [bar], [zone]);
        var (rooms, bands) = Rails.Faces(net);
        Assert.That(bands, Is.Empty);
        Assert.That(rooms.Single().Area, Is.EqualTo(400).Within(1e-6), "alcove, midpoint room and hall are one room");
    }

    [Test]
    public void Cased_bar_is_a_floating_edge_and_a_wall_is_not() {
        var net = Rails.Network([R(10, 0, 10, 3.5), R(10, 6.5, 10, 10)], [Box(0, 0, 20, 10)], OpeningEvidence.None);
        var floating = Rails.Floating(net);
        var f = new GeometryFactory();
        Polygon Rect(double x0, double y0, double x1, double y1) => f.CreatePolygon([new(x0, y0), new(x1, y0), new(x1, y1), new(x0, y1), new(x0, y0)]);
        Assert.That(floating(Rect(0, 0, 10, 10)), Is.EqualTo(3).Within(0.01), "the 3 ft cased bar floats");
        Assert.That(floating(Rect(0, 0, 10, 3.5)), Is.EqualTo(10).Within(0.01), "a cut across the room floats");
    }


    private static double[][] Slab(double x0, double y0, double x1, double y1) => [
        [x0, y0, x1, y0, x1, y0, x0, y0], [x0, y1, x1, y1, x1, y1, x0, y1],
        [x0, y0, x0, y1, x0, y1, x0, y0], [x1, y0, x1, y1, x1, y1, x1, y0]];

    private static PartitionAnswer RunRails(double[] zone, params double[][][] walls) => RunRails(zone, [], walls);

    private static PartitionAnswer RunRails(double[] zone, RoomProposal[] proposals, params double[][][] walls) {
        return RunRailsWithRejections(zone, proposals, [], walls);
    }

    private static PartitionAnswer RunRailsWithRejections(double[] zone, RoomProposal[] proposals, double[][] rejected, params double[][][] walls) {
        var stamp = new SpatialEvidence("doc", 0, DateTime.UnixEpoch, SpatialEvidence.HostInternalFt, new Resolved([], [], [], [], []), [], [], []);
        var elements = walls.Select((w, k) => new SliceElement(new Handle("doc", k + 1, "u" + (k + 1), null, "Walls", PrimKind.Solid), w)).ToList();
        var knee = new SliceAnswer(stamp, new Searched(0, 0, 0, 0, 0), elements, elements.Sum(e => e.Pieces.Count), 0);
        var input = new PartitionInput(knee, knee with { Elements = [] }, [zone], 0, Knobs.Default, [], "test", proposals, Rejected: rejected);
        var answer = Pe.Revit.Partition.Solve.RunRails(input, (_, _) => new ProbeAnswer(stamp, knee.Searched,
            new ProbeHit(H, 0, 0), new ProbeHit(H, 9, 9), 20, 0));
        var acc = answer.Accounting;
        Assert.That(acc.Accepted + acc.Held + acc.Void + acc.Excluded, Is.EqualTo(acc.ZoneSqft).Within(1e-6), "accounting closes");
        return answer;
    }

    [TestCase(0.23, Disposition.Excluded)]
    [TestCase(1.0, Disposition.Excluded)]
    [TestCase(1.26, Disposition.Excluded)]
    [TestCase(1.46, Disposition.Excluded)]
    [TestCase(2.5, Disposition.Excluded)]
    [TestCase(2.51, Disposition.Held)]
    public void Project_D_and_A_envelope_bands_are_wall_until_the_zone_is_over_2_5_ft_off(double widthFt, Disposition expected) {
        var shape = new GeometryFactory().CreatePolygon([new(0, 0), new(widthFt, 0), new(widthFt, 10), new(0, 10), new(0, 0)]);
        var band = new FaceFacts(shape, null, FaceKind.Band, widthFt, false, null, null, null, false, 0, widthFt / 2, 5, []);
        Assert.That(Judge.Dispose(band, 0, Knobs.Default, []).Disposition, Is.EqualTo(expected));
    }

    [TestCase(11.0)]
    [TestCase(20.0)]
    [TestCase(22.0)]
    [TestCase(6.0)]
    public void Project_D_rail_bounded_closets_survive_below_the_floating_face_minimum(double areaSqft) {
        var side = Math.Sqrt(areaSqft);
        var height = areaSqft / side;
        var shape = new GeometryFactory().CreatePolygon([new(0, 0), new(side, 0), new(side, height), new(0, height), new(0, 0)]);
        var closet = new FaceFacts(shape, null, FaceKind.Room, null, false, 0, 9, 0, false, 1, side / 2, height / 2, []);
        Assert.That(Judge.Dispose(closet, 0, Knobs.Default, []).Disposition, Is.EqualTo(Disposition.Accepted));
        Assert.That(Judge.Dispose(closet with { FloatingFt = 1 }, 0, Knobs.Default, []).Reason, Is.EqualTo(Reasons.TooSmallFloating));
    }

    [Test]
    public void Envelope_band_under_the_hold_width_is_excluded_wall() {
        var answer = RunRails(Box(0, 0, 20, 10), Slab(0.5, 0, 1.0, 10), Slab(9.75, 0, 10.25, 10));
        var band = answer.Rooms.Single(r => r.Disposition == Disposition.Excluded);
        Assert.That(band.Reason, Is.EqualTo(Reasons.Wall));
        Assert.That(band.AreaSqft, Is.EqualTo(0.5 * 10).Within(1e-6));
        Assert.That(answer.Rooms.Where(r => r.Disposition == Disposition.Accepted).Select(r => r.AreaSqft), Is.EquivalentTo(new[] { 95.0, 100.0 }).Using<double>((a, b) => Math.Abs(a - b) < 1e-6));
    }

    [Test]
    public void Envelope_band_wider_than_the_hold_width_is_held_with_its_width() {
        var zone = new double[] { 0, 0, 20, 0, 20, 10, 0, 10, 0, 6.5, -3, 6.5, -3, 3.5, 0, 3.5 };
        var answer = RunRails(zone, Slab(0.5, 0, 1.0, 10), Slab(9.75, 0, 10.25, 10));
        var held = answer.Rooms.Single(r => r.Disposition == Disposition.Held);
        Assert.That(held.Reason, Is.EqualTo("envelope-band-3.0ft"));
        Assert.That(held.AreaSqft, Is.EqualTo((0.5 * 10) + (3 * 3)).Within(1e-6));
        Assert.That(answer.Rooms.Where(r => r.Disposition == Disposition.Accepted).Sum(r => r.AreaSqft), Is.EqualTo(19.5 * 10).Within(1e-6));
    }

    [Test]
    public void Locked_room_survives_the_rails_solve_and_an_architect_room_is_adopted_whole() {
        var locked = new RoomProposal(RoomProposal.LockedPrefix + "g", "Closet", "", [Box(6, 0, 10, 4)]);
        var architect = new RoomProposal("host|Room|1", "Bed", "1", [Box(12, 2, 18, 8)]);
        var answer = RunRails(Box(0, 0, 20, 10), [locked, architect], Slab(9.75, 0, 10.25, 10));
        var kept = answer.Rooms.Single(r => ReferenceEquals(r.Proposal, locked));
        var bed = answer.Rooms.Single(r => ReferenceEquals(r.Proposal, architect));
        Assert.Multiple(() => {
            Assert.That(kept.Disposition, Is.EqualTo(Disposition.Accepted), "a locked edge is a person's wall: never floating, always backed");
            Assert.That(kept.AreaSqft, Is.EqualTo(16).Within(1e-6));
            Assert.That(bed.Disposition, Is.EqualTo(Disposition.Accepted));
            Assert.That(bed.AreaSqft, Is.EqualTo(36).Within(1e-6));
            Assert.That(answer.Rooms.Where(r => r.Proposal is null).Select(r => (r.Disposition, r.Reason, Math.Round(r.AreaSqft, 6))),
                Is.EquivalentTo(new[] { (Disposition.Accepted, (string?)null, 84.0), (Disposition.Held, Reasons.TooNarrow, 64.0) }),
                "the rails fill the rest; the 2 ft ring round the bed is too narrow to be a room");
        });
    }

    [Test]
    public void Scrap_cut_off_between_a_locked_edge_and_a_rail_goes_to_the_locked_room() {
        var locked = new RoomProposal(RoomProposal.LockedPrefix + "g", "West", "", [Box(0, 0, 9.8, 10)]);
        var answer = RunRails(Box(0, 0, 20, 10), [locked], Slab(9.75, 0, 10.25, 10));
        Assert.That(answer.Rooms.Single(r => r.Proposal is { IsLocked: true }).AreaSqft, Is.EqualTo(100).Within(1e-6));
        Assert.That(answer.Rooms.Where(r => r.Proposal is null).Select(r => r.AreaSqft), Is.EquivalentTo(new[] { 100.0 }).Using<double>((a, b) => Math.Abs(a - b) < 1e-6));
    }

    [TestCase(0, false)]
    [TestCase(10, false)]
    [TestCase(20, false)]
    [TestCase(30, false)]
    [TestCase(0, true)]
    [TestCase(10, true)]
    [TestCase(20, true)]
    [TestCase(30, true)]
    public void Locked_or_merged_rooms_leave_the_other_rooms_whole(int lockedWidth, bool reverseCapture) {
        RoomProposal[] proposals = lockedWidth == 0 ? [] :
            [new(RoomProposal.LockedPrefix + "west", "Person's room", "", [Box(0, 0, lockedWidth, 10)])];
        var walls = new[] { Slab(9.75, 0, 10.25, 10), Slab(19.75, 0, 20.25, 10) };
        if (reverseCapture) walls = Enumerable.Reverse(walls).Select(w => Enumerable.Reverse(w).ToArray()).ToArray();
        var answer = RunRails(Box(0, 0, 30, 10), proposals, walls);
        var factory = new GeometryFactory();
        Polygon Polygon(double[] loop) => factory.CreatePolygon([
            .. Enumerable.Range(0, loop.Length / 2).Select(i => new Coordinate(loop[2 * i], loop[2 * i + 1])),
            new Coordinate(loop[0], loop[1])]);
        var expectedWestEdges = Enumerable.Range(lockedWidth / 10, (30 - lockedWidth) / 10).Select(i => i * 10).ToArray();
        var machine = answer.Rooms.Where(r => r.Proposal is null).OrderBy(r => r.LabelX).ToArray();
        Assert.Multiple(() => {
            Assert.That(answer.Accounting, Is.EqualTo(new Accounting(300, 300, 0, 0, 0)));
            Assert.That(answer.Rooms.All(r => r.Disposition == Disposition.Accepted), Is.True);
            Assert.That(machine, Has.Length.EqualTo(expectedWestEdges.Length));
            Assert.That(answer.Rooms.Count(r => r.Proposal is not null), Is.EqualTo(proposals.Length));
            Assert.That(answer.Trace.Rails, Has.Count.EqualTo(2));
            Assert.That(answer.Trace.Faces.Select(f => f.Index), Is.EqualTo(answer.Rooms.Select(r => r.Index)));
        });
        for (var i = 0; i < expectedWestEdges.Length; i++) {
            var x = expectedWestEdges[i];
            Assert.That(Polygon(machine[i].Loop).SymmetricDifference(Polygon(Box(x, 0, x + 10, 10))).Area,
                Is.LessThan(1e-6), "neighbour geometry survives the lock/merge");
            Assert.That(machine[i].AreaSqft, Is.EqualTo(100).Within(1e-6));
            Assert.That(machine[i].Holes, Is.Empty);
            Assert.That(Polygon(Box(x, 0, x + 10, 10)).Contains(factory.CreatePoint(
                new Coordinate(machine[i].LabelX, machine[i].LabelY))), Is.True, "label stays inside its room");
        }
        if (lockedWidth > 0) {
            var kept = answer.Rooms.Single(r => r.Proposal is not null);
            Assert.That(kept.Proposal, Is.SameAs(proposals[0]));
            Assert.That(kept.AreaSqft, Is.EqualTo(lockedWidth * 10).Within(1e-6));
            Assert.That(Polygon(kept.Loop).SymmetricDifference(Polygon(Box(0, 0, lockedWidth, 10))).Area,
                Is.LessThan(1e-6), "merged room returns whole across the old divider");
            Assert.That(kept.Holes, Is.Empty);
        }
    }

    [TestCase(0, 10, true)]
    [TestCase(1.5, 8.5, true)]
    [TestCase(2.0, 8.0, true)]
    [TestCase(2.01, 7.99, false)]
    [TestCase(3.5, 6.5, false)]
    public void Rejection_holds_only_the_overlapping_room(double x0, double x1, bool rejected) {
        var answer = RunRailsWithRejections(Box(0, 0, 20, 10), [], [Box(x0, 0, x1, 10)], Slab(9.75, 0, 10.25, 10));
        var west = answer.Rooms.Single(r => r.LabelX < 10);
        var east = answer.Rooms.Single(r => r.LabelX > 10);
        Assert.Multiple(() => {
            Assert.That(west.Disposition, Is.EqualTo(rejected ? Disposition.Held : Disposition.Accepted));
            Assert.That(west.Reason, Is.EqualTo(rejected ? Reasons.Rejected : null));
            Assert.That(east.Disposition, Is.EqualTo(Disposition.Accepted));
            Assert.That(east.Reason, Is.Null);
            Assert.That(answer.Accounting, Is.EqualTo(new Accounting(200, rejected ? 100 : 200, rejected ? 100 : 0, 0, 0)));
        });
    }

    [Test]
    public void Rejection_replaces_an_engineering_hold_and_repeats_the_same_partition() {
        var zone = Box(0, 0, 20, 10);
        var baseline = RunRails(zone);
        Assert.That(baseline.Rooms.Single().Reason, Is.EqualTo(Reasons.ZoneEdgeOnly));

        var answer = RunRailsWithRejections(zone, [], [zone]);
        var rerun = RunRailsWithRejections(zone, [], [zone]);
        var held = answer.Rooms.Single();
        Assert.Multiple(() => {
            Assert.That((held.Disposition, held.Reason), Is.EqualTo((Disposition.Held, Reasons.Rejected)));
            Assert.That(answer.Trace.Faces.Single().OwnEdgeEmpty, Is.True);
            Assert.That(answer.Accounting, Is.EqualTo(baseline.Accounting));
            Assert.That(Newtonsoft.Json.Linq.JToken.FromObject(rerun with { Ms = 0 }),
                Is.EqualTo(Newtonsoft.Json.Linq.JToken.FromObject(answer with { Ms = 0 })));
        });
    }

    [Test]
    public void Rejection_leaves_a_matching_locked_room_accepted() {
        var zone = Box(0, 0, 20, 10);
        var locked = new RoomProposal(RoomProposal.LockedPrefix + "g", "Kept room", "", [zone]);
        var baseline = RunRails(zone, [locked]).Rooms.Single();
        var room = RunRailsWithRejections(zone, [locked], [zone]).Rooms.Single();
        Assert.Multiple(() => {
            Assert.That(room.Disposition, Is.EqualTo(Disposition.Accepted));
            Assert.That(room.Reason, Is.Null);
            Assert.That(room.Proposal, Is.SameAs(locked));
            Assert.That(room.Loop, Is.EqualTo(baseline.Loop));
        });
    }

    [TestCase(3.0, 4.0, Disposition.Accepted, null)]
    [TestCase(2.0, 2.5, Disposition.Held, Reasons.TooSmallTiny)]
    public void Rail_bounded_closet_is_a_room_down_to_six_square_feet(double w, double h, Disposition expected, string? reason) {
        var answer = RunRails(Box(0, 0, 20, 10),
            Slab(7.75, 0, 8.25, h + 0.25), Slab(7.75 + w, 0, 8.25 + w, h + 0.25), Slab(8.25, h - 0.25, 7.75 + w, h + 0.25));
        var closet = answer.Rooms.Single(r => Math.Abs(r.AreaSqft - (w * h)) < 1e-6);
        Assert.That(closet.Disposition, Is.EqualTo(expected));
        Assert.That(closet.Reason, Is.EqualTo(reason));
    }
}
