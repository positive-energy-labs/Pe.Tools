using NUnit.Framework;
using Pe.Shared.RevitData;

namespace Pe.Shared.Portable.Tests.Run;

[TestFixture]
public sealed class ScriptPreviewTests {
    [TestCase(true, false, false)]
    [TestCase(true, true, false)]
    [TestCase(true, false, true)]
    public void A_script_preview_on_a_model_attached_to_its_central_says_why_and_where_to_preview(bool attached, bool readOnly, bool modifiable) =>
        Assert.That(ScriptPreview.ScriptPreviewRefusal(attached, readOnly, modifiable),
            Does.Contain("Nothing ran").And.Contain("reserved for you").And.Contain("instances.open with copy: true").And.Not.Contain("ehears"));

    [TestCase(true, false)]
    [TestCase(false, true)]
    public void A_script_preview_still_needs_a_writable_document_without_an_open_transaction(bool readOnly, bool modifiable) =>
        Assert.That(ScriptPreview.ScriptPreviewRefusal(false, readOnly, modifiable),
            Is.EqualTo("A rollback preview requires a writable document without an open transaction."));

    [Test]
    public void A_script_preview_runs_on_a_detached_or_standalone_document() =>
        Assert.That(ScriptPreview.ScriptPreviewRefusal(false, false, false), Is.Null);

    [TestCase(true, false, false, true, true, TestName = "Reservations: rolled back whole")]
    [TestCase(true, false, true, false, true, TestName = "Reservations: failed with nothing committed")]
    [TestCase(true, true, true, false, true, TestName = "Reservations: failed after a commit that stayed")]
    [TestCase(true, null, false, false, true, TestName = "Reservations: final state unknown")]
    [TestCase(true, true, false, true, true, TestName = "Reservations: finished although Revit rolled a transaction back")]
    [TestCase(true, true, false, false, false, TestName = "Reservations: every commit held")]
    [TestCase(false, null, true, true, false, TestName = "Reservations: no central")]
    public void A_run_mentions_reservations_when_attached_to_a_central_and_something_may_be_undone(bool attached, bool? kept, bool failed, bool rolledBack, bool said) =>
        Assert.That(ScriptPreview.ReservationNote(attached, kept, failed, rolledBack), Is.EqualTo(said
            ? " If the script edited elements, they may still be reserved for you until you synchronize with central and relinquish them." : ""));
}
