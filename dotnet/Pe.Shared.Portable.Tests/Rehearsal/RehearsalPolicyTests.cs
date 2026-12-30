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
    public void A_workshared_model_names_every_step_to_a_copy_that_can_be_rehearsed() =>
        Assert.That(RehearsalPolicy.Refusal(true, false, false, 1),
            Does.Contain("instances.open")
                .And.Contain("worksets: discard")
                .And.Contain("instances.save")
                .And.Contain("close it")
                .And.Contain("open the saved file")
                .And.Contain("alternatives.fork")
                .And.Not.Contain("strip"));

    [Test]
    public void Admits_a_writable_standalone_document() =>
        Assert.That(RehearsalPolicy.Refusal(false, false, false, 1), Is.Null);

    [TestCase(true, false, false)]
    [TestCase(true, true, false)]
    [TestCase(true, false, true)]
    public void A_script_preview_on_a_model_attached_to_its_central_says_why_and_where_to_preview(bool attached, bool readOnly, bool modifiable) =>
        Assert.That(RehearsalPolicy.ScriptPreviewRefusal(attached, readOnly, modifiable),
            Does.Contain("Nothing ran").And.Contain("reserved for you").And.Contain("instances.open with copy: true").And.Not.Contain("ehears"));

    [TestCase(true, false)]
    [TestCase(false, true)]
    public void A_script_preview_still_needs_a_writable_document_without_an_open_transaction(bool readOnly, bool modifiable) =>
        Assert.That(RehearsalPolicy.ScriptPreviewRefusal(false, readOnly, modifiable),
            Is.EqualTo("A rollback preview requires a writable document without an open transaction."));

    [Test]
    public void A_script_preview_runs_on_a_detached_or_standalone_document() =>
        Assert.That(RehearsalPolicy.ScriptPreviewRefusal(false, false, false), Is.Null);

    [TestCase(true, false, false, true, true, TestName = "Reservations: rolled back whole")]
    [TestCase(true, false, true, false, true, TestName = "Reservations: failed with nothing committed")]
    [TestCase(true, true, true, false, true, TestName = "Reservations: failed after a commit that stayed")]
    [TestCase(true, null, false, false, true, TestName = "Reservations: final state unknown")]
    [TestCase(true, true, false, true, true, TestName = "Reservations: finished although Revit rolled a transaction back")]
    [TestCase(true, true, false, false, false, TestName = "Reservations: every commit held")]
    [TestCase(false, null, true, true, false, TestName = "Reservations: no central")]
    public void A_run_mentions_reservations_when_attached_to_a_central_and_something_may_be_undone(bool attached, bool? kept, bool failed, bool rolledBack, bool said) =>
        Assert.That(RehearsalPolicy.ReservationNote(attached, kept, failed, rolledBack), Is.EqualTo(said
            ? " If the script edited elements, they may still be reserved for you until you synchronize with central and relinquish them." : ""));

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
