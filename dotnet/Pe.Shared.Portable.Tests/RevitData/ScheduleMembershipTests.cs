using Pe.Shared.RevitData.Schedules;

namespace Pe.Shared.Portable.Tests.RevitData;

[TestFixture]
public sealed class ScheduleMembershipTests {
    private static ScheduleRenderedRow Row(int number, params long[] ids) =>
        new(number, ScheduleRenderedRowKind.Data, [], ScheduleRenderedRowBindingKind.None,
            ScheduleRenderedRowSubjectResolutionStatus.Unbound, ScheduleRenderedRowSubjectResolutionReason.None, [.. ids]);

    [Test]
    public void Rounded_group_collisions_leave_independent_groups_intact() {
        var proven = ScheduleMembership.Prove([Row(1, 10, 11), Row(2, 10, 11), Row(3, 12, 13), Row(4)], false);
        Assert.That(proven.Keys, Is.EqualTo(new[] { 3 }));
        Assert.That(proven[3], Is.EqualTo(new long[] { 12, 13 }));
    }

    [Test]
    public void Complete_coverage_cannot_assign_twins_but_a_unique_number_can_identify_one_row() {
        ScheduleRenderedRow[] rows = [Row(1, 10, 11, 12), Row(2, 10, 11, 12), Row(3, 10, 11, 12), Row(4, 13)];
        Assert.That(ScheduleMembership.Prove(rows, true).Keys, Is.EqualTo(new[] { 4 }));
        var proven = ScheduleMembership.Prove(rows, true, new Dictionary<int, long> { [2] = 11 });
        Assert.That(proven.Keys, Is.EquivalentTo(new[] { 2, 4 }));
        Assert.That(proven[2], Is.EqualTo(new long[] { 11 }));
    }

    [Test]
    public void Conflicting_or_repeated_identity_cannot_authorize_a_write() {
        var proven = ScheduleMembership.Prove([Row(1, 10), Row(2), Row(3)], true,
            new Dictionary<int, long> { [1] = 11, [2] = 12, [3] = 12 });
        Assert.That(proven, Is.Empty);
    }
}
