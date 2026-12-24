using Pe.Shared.HostContracts.Operations;
using Pe.Shared.HostContracts.Scripting;

namespace Pe.Shared.Portable.Tests;

[TestFixture]
public sealed class FamilyRunSettlementTests {
    private static FamilyFoundryApplyReceipt Receipt(string name, bool success, string? error = null) =>
        new(1, name, success, success, error, "hash", [], [], null);

    [Test]
    public void A_half_failed_run_settles_failed_and_counts_the_families_that_failed() {
        var settled = FamilyRunSettlement.Of(new([Receipt("Pump", true), Receipt("Fan", false, "InvalidOperationException: Can't keep elements joined.")], []));
        Assert.Multiple(() => {
            Assert.That(settled.Outcome, Is.EqualTo(PodRunOutcome.Failed));
            Assert.That(settled.Reason, Is.EqualTo("1 of 2 families failed; the first, Fan: Can't keep elements joined."));
            Assert.That(settled.Failures.Select(f => f.Subject), Is.EqualTo(new[] { "Fan" }));
        });
    }

    [Test]
    public void Only_a_run_whose_every_family_succeeded_settles_succeeded() {
        Assert.Multiple(() => {
            Assert.That(FamilyRunSettlement.Of(new([Receipt("Pump", true), Receipt("Fan", true)], [])), Has
                .Property("Outcome").EqualTo(PodRunOutcome.Succeeded).And.Property("Reason").Null);
            Assert.That(FamilyRunSettlement.Of(new([], [])).Outcome, Is.EqualTo(PodRunOutcome.Failed));
            Assert.That(FamilyRunSettlement.Of(new([], [new("FamilyNamesRequired", "$.familyNames", "Pass each name.")])), Has
                .Property("Outcome").EqualTo(PodRunOutcome.Failed).And.Property("Reason").EqualTo("FamilyNamesRequired: Pass each name."));
            Assert.That(FamilyRunSettlement.Of(new([Receipt("Pump", true)], [new(FamilyRunSettlement.Cancelled, "$", "Cancelled after 1 of 2 families.")])).Outcome,
                Is.EqualTo(PodRunOutcome.Cancelled));
        });
    }
}
