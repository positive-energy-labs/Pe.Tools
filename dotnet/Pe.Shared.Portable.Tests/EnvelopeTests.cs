using NUnit.Framework;
using Pe.Shared.RevitData.Takeoffs;
using Pe.Space;

namespace Pe.Shared.Portable.Tests;

public sealed class EnvelopeTests {
    private static double[] Box(double x0, double y0, double x1, double y1) => [x0, y0, x1, y0, x1, y1, x0, y1];
    private static List<double[]> Room(double x0, double y0, double x1, double y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
    private static Func<double, double, bool> In(double x0, double y0, double x1, double y1) => (x, y) => x > x0 && x < x1 && y > y0 && y < y1;

    private static OutdoorPlan House(double openingFt, params double[][] extra) {
        var south = openingFt > 0
            ? new[] { Box(0, 0, 10, 0.5), Box(10 + openingFt, 0, 40, 0.5) } : [Box(0, 0, 40, 0.5)];
        return new(-20, -20, 60, 50, new (int, IEnumerable<double[]>)[] {
            (0, south), (1, [Box(39.5, 0, 40, 30)]), (2, [Box(0, 29.5, 40, 30)]), (3, [Box(0, 0, 0.5, 30)]),
            (4, [Box(20, 0, 20.5, 30)]), (5, extra)
        }, (x, y) => !In(0, 0, 40, 30)(x, y));
    }

    [Test]
    public void Outdoors_stops_at_closed_walls() {
        var plan = House(0);
        Assert.Multiple(() => {
            Assert.That(plan.At(-10, 10), Is.EqualTo(PlanSide.Outdoors));
            Assert.That(plan.At(10, 15), Is.EqualTo(PlanSide.Enclosed));
            Assert.That(plan.At(0.25, 15), Is.EqualTo(PlanSide.Solid));
            Assert.That(plan.OwnerAt(39.75, 15), Is.EqualTo(1));
        });
    }

    [TestCase(0, 6, PlanSide.Enclosed)]
    [TestCase(4, 6, PlanSide.Unproven)]
    [TestCase(4, 3, PlanSide.Outdoors)]
    [TestCase(8, 6, PlanSide.Outdoors)]
    [TestCase(8, 9, PlanSide.Unproven)]
    public void A_gap_leaks_only_when_it_is_wider_than_the_one_closed(double opening, double closed, PlanSide inside) =>
        Assert.That(House(opening).At(5, 15, closed), Is.EqualTo(inside));

    [Test]
    public void An_opening_beside_a_wide_missing_wall_still_finds_its_outdoor_side() =>
        Assert.That(House(8).Sides(0.25, 15, 1, 0, 0.25), Is.EqualTo((PlanSide.Unproven, PlanSide.Outdoors)));

    [Test]
    public void A_known_room_counts_as_inside_even_when_the_walls_leak_everywhere() =>
        Assert.That(House(19).Sides(0.25, 15, 1, 0, 0.25, roomInFront: true), Is.EqualTo((PlanSide.Enclosed, PlanSide.Outdoors)));

    [Test]
    public void A_wall_cavity_is_not_a_space() {
        var plan = House(0, Box(20, 0, 20.1, 30), Box(21.3, 0, 21.4, 30));
        Assert.That(plan.At(20.9, 15), Is.EqualTo(PlanSide.Solid));
    }

    [Test]
    public void Faces_say_outdoors_region_and_enclosed_with_their_walls() {
        var inside = In(0.5, 0.5, 20, 29.5);
        var faces = Envelope.Faces(Room(0.5, 0.5, 20, 29.5), inside, (x, y) => In(20.5, 0.5, 39.5, 15)(x, y) ? 7 : null, House(0));
        var east = faces.Where(f => f.NormalX > 0.9).ToList();
        Assert.Multiple(() => {
            Assert.That(faces.Where(f => f.NormalX < 0.9).Select(f => f.Beyond), Is.All.EqualTo(Beyond.Outdoors));
            Assert.That(east.Select(f => (f.Beyond, f.Region)), Is.EquivalentTo(new[] { (Beyond.Region, (int?)7), (Beyond.Enclosed, null) }));
            Assert.That(east.Single(f => f.Region == 7).LengthFt, Is.EqualTo(14.5).Within(0.6));
            Assert.That(faces.Single(f => f.NormalY < -0.9).OwnerFt.Keys, Is.EqualTo(new[] { 0 }));
            Assert.That(faces.Sum(f => f.LengthFt), Is.EqualTo(97).Within(1e-6));
        });
    }

    private static Beyond EastOf(double[][] walls, Func<double, double, bool> covered) {
        var plan = new OutdoorPlan(-20, -20, 60, 60, new (int, IEnumerable<double[]>)[] { (0, walls) }, (x, y) => !covered(x, y));
        var face = Envelope.Faces(Room(0.5, 0.5, 10, 9.5), In(0.5, 0.5, 10, 9.5), (_, _) => null, plan).Where(f => f.NormalX > 0.9).MaxBy(f => f.LengthFt)!;
        return face.Beyond;
    }

    private static double[][] Shell(double x0, double y0, double x1, double y1) =>
        [Box(x0, y0, x1, y0 + 0.5), Box(x1 - 0.5, y0, x1, y1), Box(x0, y1 - 0.5, x1, y1), Box(x0, y0, x0 + 0.5, y1)];

    private static readonly double[][] Bedroom = Shell(0, 0, 10.5, 10);

    [Test]
    public void A_sunken_areaway_under_open_sky_is_outdoors_though_walls_ring_it() =>
        Assert.That(EastOf([.. Bedroom, .. Shell(10, 0, 15, 10)], In(0, 0, 10.5, 10)), Is.EqualTo(Beyond.Outdoors));

    [Test]
    public void A_sunken_areaway_with_sky_only_round_the_corner_is_not_called_enclosed() =>
        Assert.That(EastOf([.. Bedroom, .. Shell(10, 0, 15, 20)], In(0, 0, 15, 10)), Is.EqualTo(Beyond.Unresolved));

    [Test]
    public void A_deck_that_leaves_a_small_light_well_open_does_not_close_the_space() =>
        Assert.That(EastOf([.. Bedroom, .. Shell(10, 0, 15, 10)], (x, y) => In(0, 0, 15, 10)(x, y) && !In(12.4, 7, 14.5, 9.5)(x, y)), Is.EqualTo(Beyond.Unresolved));

    [Test]
    public void A_court_reached_only_sideways_is_not_called_enclosed() =>
        Assert.That(EastOf([.. Bedroom, Box(15, 0, 15.5, 30), Box(10, 0, 15.5, 0.5), Box(0, 29.5, 15.5, 30), Box(0, 10, 0.5, 30)], In(0, 0, 16, 10)), Is.EqualTo(Beyond.Unresolved));

    [Test]
    public void A_covered_terrace_between_two_rooms_is_not_called_enclosed() =>
        Assert.That(EastOf([.. Bedroom, .. Shell(15.5, 0, 26, 10), Box(10, 0, 16, 0.5)], In(0, 0, 26, 10)), Is.EqualTo(Beyond.Unresolved));

    [Test]
    public void A_garage_with_its_door_shut_is_enclosed() =>
        Assert.That(EastOf([.. Bedroom, .. Shell(10, 0, 32, 22)], In(0, 0, 32, 22)), Is.EqualTo(Beyond.Enclosed));

    [Test]
    public void A_garage_with_no_door_modelled_is_not_called_enclosed() =>
        Assert.That(EastOf([.. Bedroom, Box(10, 0, 32, 0.5), Box(10, 21.5, 32, 22)], In(0, 0, 32, 22)), Is.Not.EqualTo(Beyond.Enclosed));

    [TestCase(true, PlanSide.Enclosed)]
    [TestCase(false, PlanSide.Outdoors)]
    public void An_attic_is_enclosed_where_its_roof_and_gables_close_and_a_covered_balcony_is_not(bool roofComesDown, PlanSide expected) {
        double[][] gables = [Box(0, 0, 0.5, 20), Box(39.5, 0, 40, 20)], slopes = [Box(0, 4, 40, 4.4), Box(0, 15.6, 40, 16)];
        var plan = new OutdoorPlan(-20, -20, 60, 40, new (int, IEnumerable<double[]>)[] { (0, gables), (1, roofComesDown ? slopes : [slopes[0]]) }, (x, y) => !In(0, 0, 40, 20)(x, y));
        Assert.That(plan.At(20, 10), Is.EqualTo(expected));
    }

    [Test]
    public void A_face_with_no_wall_near_it_is_unresolved() {
        var faces = Envelope.Faces(Room(5, 5, 12, 12), In(5, 5, 12, 12), (_, _) => null, House(0));
        Assert.That(faces.Select(f => f.Beyond), Is.All.EqualTo(Beyond.Unresolved));
    }

    [TestCase(0, 1, 0, 0)]
    [TestCase(1, 0, 0, 90)]
    [TestCase(0, 1, 67.8, 67.8)]
    [TestCase(-1, 0, 30, 300)]
    [TestCase(0, -1, 200, 20)]
    public void Azimuth_turns_clockwise_from_plan_up(double x, double y, double planUp, double expected) =>
        Assert.That(Envelope.Azimuth(x, y, planUp), Is.EqualTo(expected).Within(1e-9));

    [Test]
    public void Overhang_is_the_unbroken_cover_from_the_wall_face() {
        double? Eave(double r) => r is < 2.6 or (> 4 and < 9) ? 1.5 : null;
        Assert.Multiple(() => {
            Assert.That(Envelope.Overhang(Eave, 0.5), Is.EqualTo((2.0, 1.5)));
            Assert.That(Envelope.Overhang(_ => null, 0.5), Is.Null);
        });
    }

    [Test]
    public void A_column_through_a_ceiling_and_a_roof_gives_two_assemblies() {
        Triangle3[] Slab(double z, int prim) => [new(new(0, 0, z), new(10, 0, z), new(0, 10, z), prim), new(new(0, 0, z + 0.05), new(10, 0, z + 0.05), new(0, 10, z + 0.05), prim)];
        var tree = Bvh<Triangle3>.Build([.. Slab(9, 1), .. Slab(12, 2), .. Slab(12.8, 3)]);
        var layers = Envelope.Layers(tree.Column(2, 2, 5, 1, 60, _ => true));
        Assert.Multiple(() => {
            Assert.That(layers.Select(l => l.Owners), Is.EqualTo(new[] { new[] { 1 }, new[] { 2, 3 } }));
            Assert.That(layers[1].FromZ - layers[0].ToZ, Is.EqualTo(2.95).Within(1e-4));
            Assert.That(tree.Column(2, 2, 5, 1, 60, p => p != 1)[0].Z, Is.EqualTo(12).Within(1e-4));
        });
    }

    [Test]
    public void Wall_direction_needs_a_clear_majority() {
        var turned = new double[] { 0, 0, 10, 10, 9.7, 10.3, -0.3, 0.3 };
        var across = Envelope.WallDirection([turned], 5, 5, 3)!;
        Assert.Multiple(() => {
            Assert.That(Math.Abs(across[0] + across[1]), Is.LessThan(0.05));
            Assert.That(Envelope.WallDirection([Box(0, 0, 4, 0.1), Box(0, 0, 0.1, 4)], 0, 0, 3), Is.Null);
            Assert.That(Envelope.WallDirection([], 0, 0, 3), Is.Null);
        });
    }

    [Test]
    public void A_flat_shape_measures_a_turned_window() {
        var n = new[] { Math.Sqrt(0.5), Math.Sqrt(0.5) };
        double[] P(double u, double depth, double z) => [(n[0] * depth) - (n[1] * u), (n[1] * depth) + (n[0] * u), z];
        var points = new[] { P(1, 5, 3), P(5, 5, 3), P(5, 5, 8), P(1, 5.2, 8) };
        var shape = Envelope.Flatten(points, n);
        Assert.Multiple(() => {
            Assert.That((shape.WidthFt, shape.HeightFt), Is.EqualTo((4.0, 5.0)).Within(1e-9));
            Assert.That(shape.AreaSqft, Is.EqualTo(20).Within(1e-9));
            Assert.That(shape.N, Is.EqualTo(5.1).Within(1e-9));
            Assert.That(Envelope.ThinDirection(points)[0], Is.EqualTo(n[0]).Within(0.05));
        });
    }

    [Test]
    public void Panels_join_across_a_mullion_but_not_across_a_wall_or_round_a_corner() {
        double[] y = [0, 1], x = [1, 0];
        FlatShape Pane(double u0, double u1) => new(u0, u1, 0, 8, 10, 0.1, (u1 - u0) * 8);
        var units = Envelope.Units([("a", y, Pane(0, 3)), ("a", y, Pane(3.2, 6)), ("a", y, Pane(9, 12)), ("a", x, Pane(0, 3)), ("b", y, Pane(0, 3))]);
        Assert.That(units.Select(u => u.Count).OrderByDescending(c => c), Is.EqualTo(new[] { 2, 1, 1, 1 }));
    }

    [Test]
    public void A_high_strip_beside_a_tall_pane_is_its_own_unit_but_a_stacked_grid_is_one() {
        double[] y = [0, 1];
        FlatShape Pane(double u0, double u1, double z0, double z1) => new(u0, u1, z0, z1, 10, 0.1, (u1 - u0) * (z1 - z0));
        var beside = Envelope.Units([("a", y, Pane(0, 10, 9, 11)), ("a", y, Pane(10.2, 20, 9, 11)), ("a", y, Pane(20.2, 23, 0, 11))]);
        var stacked = Envelope.Units([("a", y, Pane(0, 4, 0, 6)), ("a", y, Pane(4.2, 8, 0, 6)), ("a", y, Pane(0, 8, 6.2, 9))]);
        Assert.Multiple(() => {
            Assert.That(beside, Is.EqualTo(new[] { new[] { 0, 1 }, new[] { 2 } }));
            Assert.That(stacked.Single(), Has.Count.EqualTo(3));
        });
    }

    [Test]
    public void A_window_wall_and_the_door_cut_out_of_it_both_count() {
        Claim[] claims = [new(true, 84, [1]), new(true, 24, [])];
        Assert.That(Envelope.Repeats(claims, (_, _) => true), Is.Empty);
    }

    [Test]
    public void A_unit_with_nothing_left_round_its_door_repeats_the_door() {
        Claim[] claims = [new(true, 0, [1]), new(false, 24, [])];
        Assert.That(Envelope.Repeats(claims, (_, _) => true), Is.EquivalentTo(new Dictionary<int, int> { [0] = 1 }));
    }

    [Test]
    public void A_repeat_names_an_opening_that_is_itself_kept() {
        Claim[] claims = [new(true, 10, []), new(true, 20, []), new(true, 30, []), new(true, 40, [])];
        Assert.That(Envelope.Repeats(claims, (i, j) => Math.Abs(i - j) == 1), Is.EquivalentTo(new Dictionary<int, int> { [1] = 0, [3] = 2 }));
    }

    [Test]
    public void The_room_below_is_the_one_whose_floor_comes_next() {
        CoverLayer Layer(double from, double to) => new(from, to, [0]);
        CoverLayer slab = new(10, 9, [0]);
        Assert.Multiple(() => {
            Assert.That(Envelope.StandsOver([slab, Layer(0, -1)], 0, 6), Is.True);
            Assert.That(Envelope.StandsOver([slab, Layer(7.2, 7.1), Layer(0, -1)], 0, 6), Is.True, "a dropped ceiling is not a floor");
            Assert.That(Envelope.StandsOver([slab, Layer(0, -1), Layer(-10, -11)], -10, 6), Is.False, "a garage lies between");
            Assert.That(Envelope.StandsOver([slab], 0, 6), Is.True, "the lower floor is not modelled");
            Assert.That(Envelope.StandsOver([slab, Layer(-6, -7)], 0, 6), Is.True, "the lower room has a pit");
        });
    }

    [Test]
    public void An_opaque_panel_in_the_plan_closes_the_gap_in_a_wall() {
        OutdoorPlan Plan(params double[][] rings) => new(-10, -10, 30, 30, [(0, rings)], (_, _) => false);
        double[][] walls = [Box(0, 0, 20, 0.5), Box(0, 0, 0.5, 20), Box(19.5, 0, 20, 20), Box(0, 19.5, 6, 20), Box(14, 19.5, 20, 20)];
        Assert.Multiple(() => {
            Assert.That(Plan(walls).At(10, 10), Is.EqualTo(PlanSide.Outdoors));
            Assert.That(Plan([.. walls, Box(6, 19.7, 14, 19.8)]).At(10, 10), Is.EqualTo(PlanSide.Enclosed));
        });
    }

    [Test]
    public void Every_collected_element_must_be_in_exactly_one_list() {
        string[] collected = ["door", "window", "panel"];
        string Refusal(params (string, IEnumerable<string>)[] places) => Assert.Throws<InvalidOperationException>(() => Envelope.EachInOnePlace(collected, places))!.Message;
        Assert.Multiple(() => {
            Assert.That(Envelope.EachInOnePlace(collected, [("openings", ["door", "window"]), ("not read", ["panel"])]), Is.EqualTo(3));
            Assert.That(Refusal(("openings", ["door", "window"])), Does.Contain("panel is in no list"));
            Assert.That(Refusal(("openings", collected), ("not read", ["door"])), Does.Contain("door is in openings and not read"));
            Assert.That(Refusal(("openings", ["door", "door", "window", "panel"])), Does.Contain("door is in openings and openings"));
            Assert.That(Refusal(("openings", [.. collected, "stair"])), Does.Contain("stair is in openings but was never collected"));
        });
    }

    [Test]
    public void Roof_glass_faces_the_way_it_falls() {
        Vec3 a = new(0, 0, 10), b = new(4, 0, 10), c = new(4, 3, 14), d = new(0, 3, 14);
        var (normal, area) = Envelope.FacingUp([new(a, b, c), new(a, c, d), new(c, b, a), new(d, c, a)]);
        Assert.Multiple(() => {
            Assert.That(area, Is.EqualTo(20).Within(1e-9));
            Assert.That(normal, Is.EqualTo(new[] { 0, -0.8, 0.6 }).Within(1e-9));
        });
    }
}
