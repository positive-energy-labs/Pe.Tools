using Pe.App.Host;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.HostContracts.Scripting;

namespace Pe.Shared.Tests.Operations;

[TestFixture]
public sealed class ScheduleBatchApplyTests {
    private static readonly ScheduleSpecAppliedData Applied = new(7, "Schedule A", 2, [], [], "/runs/a/receipt.json");

    private static ScheduleSpecApplyItem Item(string path) =>
        new("{}", new(new("office", path, "abc", "e30=", PodRunOrigin.SavedMember), []));

    [TestCase(false)]
    [TestCase(true)]
    public void Cancellation_after_a_commit_keeps_the_receipt_and_reports_the_rest_as_not_run(bool cancelInsideSecondMember) {
        using var cancellation = new CancellationTokenSource();
        var first = Item("a.json");
        var second = Item("b.json");
        var invoked = new List<ScheduleSpecApplyItem>();
        var outcomes = ScheduleBatchApply.Run([first, second], (item, _) => {
            invoked.Add(item);
            if (item == second) {
                cancellation.Cancel();
                cancellation.Token.ThrowIfCancellationRequested();
            }
            if (!cancelInsideSecondMember) cancellation.Cancel();
            return Applied;
        }, cancellation.Token);

        Assert.That(invoked, Is.EqualTo(cancelInsideSecondMember ? new[] { first, second } : new[] { first }));
        Assert.That(outcomes, Is.EqualTo(new[] {
            new ScheduleSpecApplyOutcome(Applied: Applied),
            new ScheduleSpecApplyOutcome(Error: "Not run: cancelled before this member", NotRun: true)
        }));
    }

    [Test]
    public void A_commit_exception_keeps_prior_receipts_marks_the_current_member_uncertain_and_stops() {
        var first = Item("a.json");
        var second = Item("b.json");
        var invoked = new List<ScheduleSpecApplyItem>();
        var outcomes = ScheduleBatchApply.Run([first, second, Item("c.json")], (item, commitRisk) => {
            invoked.Add(item);
            if (item == first) return Applied;
            commitRisk(true);
            throw new InvalidOperationException("Receipt could not be read");
        }, CancellationToken.None);

        Assert.That(invoked, Is.EqualTo(new[] { first, second }));
        Assert.That(outcomes, Is.EqualTo(new[] {
            new ScheduleSpecApplyOutcome(Applied: Applied),
            new ScheduleSpecApplyOutcome(Error: "Receipt could not be read", Uncertain: true),
            new ScheduleSpecApplyOutcome(Error: "Not run: a previous member's commit could not be confirmed", NotRun: true)
        }));
    }

    [Test]
    public void Cancellation_without_any_possible_commit_still_throws() {
        Assert.Throws<OperationCanceledException>(() => ScheduleBatchApply.Run([Item("a.json")],
            (_, _) => throw new OperationCanceledException(), CancellationToken.None));
    }
}
