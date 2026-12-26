using Newtonsoft.Json;
using Pe.Shared.RevitData;

namespace Pe.Shared.Portable.Tests.RevitData;

[TestFixture]
public sealed class ParameterEditPlanTests {
    private static readonly ParameterTarget Wrote = new(ElementId: 5840516, UniqueId: "fan-type-uid", ParameterId: 900,
        ParameterName: "ESP", StorageType: RequestedParameterStorageType.Double, IsReadOnly: false, HasValue: true,
        RawValue: "0.29999999999999999", Scope: "type", DocumentKey: "project-a",
        Identity: new("parameter-element:900", ParameterIdentityKind.ParameterElement, "ESP", null, null, 900));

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
    public void Aliases_follow_the_owner_across_renumbering_but_not_number_reuse() {
        ParameterTarget[] targets = [
            Wrote, Wrote with { ElementId = 42 }, Wrote with { UniqueId = "other" },
            Wrote with { ParameterId = 901 }, Wrote with { UniqueId = "" }, Wrote with { UniqueId = "", ElementId = 42 }
        ];
        var edits = targets.Select((target, i) => new ParameterEditPlan.Edit(i,
            new ParameterValueEdit(target.ElementId, target.ParameterId, Value: "1", Expected: target), target));
        var plan = ParameterEditPlan.Build(edits.ToList(), ParameterEditPlan.Evidence.Required);
        Assert.That(plan.Writes.Select(write => write.Edits), Is.EqualTo(new int[][] { [0, 1], [2], [3], [4], [5] }));
    }

    [TestCase("scope")]
    [TestCase("documentKey")]
    [TestCase("identity")]
    public void Changed_owner_evidence_is_named_and_refused(string field) {
        var plan = PutBack(field switch {
            "scope" => Wrote with { Scope = "instance" },
            "documentKey" => Wrote with { DocumentKey = "project-b" },
            _ => Wrote with { Identity = Wrote.Identity! with { Key = "parameter-element:901" } }
        });
        Assert.That(plan.Writes, Is.Empty);
        Assert.That(plan.Refusals[0]!.Code, Is.EqualTo(EditRefusalCode.TargetEvidenceStale));
        Assert.That(plan.Refusals[0]!.Message, Does.Contain(field));
    }

    [TestCase(EditRefusalCode.ReadOnly, "read-only")]
    [TestCase(EditRefusalCode.AmbiguousParameterName, "ambiguous-parameter-name")]
    [TestCase(EditRefusalCode.ElementReferenceMismatch, "element-reference-mismatch")]
    [TestCase(EditRefusalCode.LockedGroup, "locked-group")]
    [TestCase(EditRefusalCode.InvalidValue, "invalid-value")]
    [TestCase(EditRefusalCode.InvalidUnit, "invalid-unit")]
    [TestCase(EditRefusalCode.AmbiguousBareNumber, "ambiguous-bare-number")]
    [TestCase(EditRefusalCode.CannotClear, "cannot-clear")]
    [TestCase(EditRefusalCode.RevitRejected, "revit-rejected")]
    [TestCase(EditRefusalCode.DocumentMismatch, "document-mismatch")]
    public void Refusal_codes_round_trip_on_the_wire(EditRefusalCode code, string token) {
        var json = JsonConvert.SerializeObject(code);
        Assert.That(json, Is.EqualTo($"\"{token}\""));
        Assert.That(JsonConvert.DeserializeObject<EditRefusalCode>(json), Is.EqualTo(code));
    }

    [Test]
    public void Clearing_a_parameter_conflicts_with_writing_it() {
        var clear = new ParameterValueEdit(Wrote.ElementId, Wrote.ParameterId, Expected: Wrote, UniqueId: Wrote.UniqueId, Clear: true);
        var plan = ParameterEditPlan.Build([new(0, clear, Wrote), new(1, clear with { Clear = false }, Wrote)], ParameterEditPlan.Evidence.Required);
        Assert.That(plan.Writes, Is.Empty);
        Assert.That(plan.Refusals.Select(refusal => refusal!.Code), Is.All.EqualTo(EditRefusalCode.AliasConflict));
    }
}
