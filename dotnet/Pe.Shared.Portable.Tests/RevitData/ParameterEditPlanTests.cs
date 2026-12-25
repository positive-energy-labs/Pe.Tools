using Pe.Shared.RevitData;

namespace Pe.Shared.Portable.Tests.RevitData;

[TestFixture]
public sealed class ParameterEditPlanTests {
    private static readonly ParameterTarget Wrote = new(ElementId: 5840516, UniqueId: "fan-type-uid", ParameterId: 900,
        ParameterName: "ESP", StorageType: RequestedParameterStorageType.Double, IsReadOnly: false, HasValue: true,
        RawValue: "0.29999999999999999");

    private static ParameterEditPlan.Plan PutBack(ParameterTarget current) => ParameterEditPlan.Build([
        new(0, new ParameterValueEdit(Wrote.ElementId, Wrote.ParameterId, Value: "0.10000000000000001", RawInternal: true,
            Expected: Wrote, UniqueId: Wrote.UniqueId), current)
    ], ParameterEditPlan.Evidence.Required);

    [Test]
    public void A_value_goes_back_after_a_synchronize_renumbered_its_element() {
        var plan = PutBack(Wrote with { ElementId = 5840576 });
        Assert.That(plan.Refusals, Is.EqualTo(new ParameterEditPlan.Refusal?[] { null }));
        Assert.That(plan.Writes, Has.Count.EqualTo(1));
    }

    [Test]
    public void Another_element_that_took_the_old_number_is_refused() {
        var plan = PutBack(Wrote with { UniqueId = "someone-elses-uid" });
        Assert.That(plan.Writes, Is.Empty);
        Assert.That(plan.Refusals[0]!.Code, Is.EqualTo(EditRefusalCode.TargetEvidenceStale));
    }

    [TestCase("0.30000000000000004", true)]
    [TestCase(null, false)]
    public void A_value_changed_since_is_refused_and_both_values_are_named(string? raw, bool hasValue) {
        var plan = PutBack(Wrote with { RawValue = raw, HasValue = hasValue });
        Assert.That(plan.Writes, Is.Empty);
        Assert.That(plan.Refusals[0]!.Code, Is.EqualTo(EditRefusalCode.TargetEvidenceStale));
        Assert.That(plan.Refusals[0]!.Message, Does.Contain(Wrote.RawValue!).And.Contain(raw ?? "now null"));
    }

    [Test]
    public void Clearing_a_parameter_conflicts_with_writing_it() {
        var clear = new ParameterValueEdit(Wrote.ElementId, Wrote.ParameterId, Expected: Wrote, UniqueId: Wrote.UniqueId, Clear: true);
        var plan = ParameterEditPlan.Build([new(0, clear, Wrote), new(1, clear with { Clear = false }, Wrote)], ParameterEditPlan.Evidence.Required);
        Assert.That(plan.Writes, Is.Empty);
        Assert.That(plan.Refusals.Select(refusal => refusal!.Code), Is.All.EqualTo(EditRefusalCode.AliasConflict));
    }
}
