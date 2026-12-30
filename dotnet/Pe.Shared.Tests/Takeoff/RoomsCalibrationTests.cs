using Pe.Revit.Rooms;
using Pe.Revit.Takeoff;

namespace Pe.Takeoff.Tests;

public sealed class RoomsCalibrationTests {
    private static List<List<double[]>> Box(double widthFt, double heightFt) =>
        [[[0, 0], [widthFt, 0], [widthFt, heightFt], [0, heightFt]]];

    [TestCase(807, 661, TakeoffRecords.RoleZoningRegion)]
    [TestCase(213, 95, TakeoffRecords.RoleZoningRegion)]
    [TestCase(1004, 750, TakeoffRecords.RoleZoningRegion)]
    [TestCase(94, 30, TakeoffRecords.RoleZoningRegion)]
    [TestCase(17, 15, TakeoffRecords.RoleZoningRegion)]
    [TestCase(97, 0, TakeoffRecords.RoleRoomRegion)]
    public void Project_D_level_one_measured_lengths_separate_five_zones_from_the_pantry(
        double oneFootInset, double twoFootInset, string role) {
        var width = oneFootInset + 6;
        List<double[]> evidence = [[3, 1.5, 3 + oneFootInset - twoFootInset, 1.5]];
        if (twoFootInset > 0) evidence.Add([3, 2.5, 3 + twoFootInset, 2.5]);
        Assert.That(RoomRegions.Designate(evidence, Box(width, 10), width * 10), Is.EqualTo(role));
    }

    [TestCase(1.99, 5.0, TakeoffRecords.RoleRoomRegion)]
    [TestCase(2.01, 3.99, TakeoffRecords.RoleRoomRegion)]
    [TestCase(2.01, 4.0, TakeoffRecords.RoleZoningRegion)]
    public void Four_feet_of_wall_inside_the_two_foot_inset_divides_a_zone(double inset, double length, string role) {
        Assert.That(RoomRegions.Designate([[3, inset, 3 + length, inset]], Box(10, 10), 100), Is.EqualTo(role));
    }

    [TestCase(30, 1.01, TakeoffRecords.RoleRoomRegion)]
    [TestCase(31, 1.01, TakeoffRecords.RoleZoningRegion)]
    [TestCase(31, 1.00, TakeoffRecords.RoleRoomRegion)]
    public void Only_regions_without_ink_within_one_foot_use_the_300_square_foot_tiebreak(double width, double outside, string role) {
        Assert.That(RoomRegions.Designate([[3, -outside, 7, -outside]], Box(width, 10), width * 10), Is.EqualTo(role));
    }

    [TestCase(98.99, 100, false)]
    [TestCase(99, 100, true)]
    [TestCase(100, null, false)]
    public void Only_inferred_zones_with_a_99_percent_face_become_the_room_without_creating_a_child(
        double roomSqft, double? inferredZoneSqft, bool redesignate) {
        var room = new RoomResult { RawSqft = roomSqft };
        var plan = RoomsRerun.Plan([], [], [], [room], [], inferredZoneSqft);
        Assert.That(plan.Redesignate, Is.EqualTo(redesignate ? room : null));
        Assert.That(plan.Create.Count, Is.EqualTo(redesignate ? 0 : 1));
    }
}
