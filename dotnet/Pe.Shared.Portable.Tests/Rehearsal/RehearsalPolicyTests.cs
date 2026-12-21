using NUnit.Framework;
using Pe.Shared.RevitData.Ducts;
using Pe.Shared.RevitData.Rehearsal;

namespace Pe.Shared.Portable.Tests.Rehearsal;

[TestFixture]
public sealed class RehearsalPolicyTests {
    [TestCase(true, false, false, 1, "workshared")]
    [TestCase(false, true, false, 1, "writable")]
    [TestCase(false, false, true, 1, "transaction")]
    [TestCase(false, false, false, 0, "one design")]
    [TestCase(false, false, false, 2, "one design")]
    public void Refuses_before_a_transaction(bool shared, bool readOnly, bool modifiable, int options, string reason) =>
        Assert.That(RehearsalPolicy.Refusal(shared, readOnly, modifiable, options), Does.Contain(reason));

    [Test]
    public void Admits_a_writable_standalone_document() =>
        Assert.That(RehearsalPolicy.Refusal(false, false, false, 1), Is.Null);

    [Test]
    public void Recipe_sha_is_always_computed_canonically_and_refuses_mismatched_caller_hash() {
        var req1 = new RehearsalRunRequest(
            RehearsalRecipeKind.DuctAssignFan,
            Run: "11111111-1111-1111-1111-111111111111",
            DuctAssignFan: new DuctAssignFanRequest(100, 200));
        var req2 = req1 with { Run = "22222222-2222-2222-2222-222222222222", Alternative = new("other", 1) };
        var edited = req1 with { DuctAssignFan = new DuctAssignFanRequest(100, 201) };

        var (sha1, err1) = RehearsalIdentityRules.Verify(req1);
        var (sha2, err2) = RehearsalIdentityRules.Verify(req2 with { RecipeSha256 = sha1 });
        var (shaEdited, errBad) = RehearsalIdentityRules.Verify(edited with { RecipeSha256 = sha1 });

        Assert.Multiple(() => {
            Assert.That(err1, Is.Null);
            Assert.That(sha1, Has.Length.EqualTo(64));
            Assert.That(err2, Is.Null);
            Assert.That(sha2, Is.EqualTo(sha1));
            Assert.That(shaEdited, Is.Not.EqualTo(sha1));
            Assert.That(errBad, Does.Contain(RehearsalIdentityRules.RecipeShaMismatchCode));
        });
    }
}
