using NUnit.Framework;
using Pe.Shared.RevitData.Ducts;

namespace Pe.Shared.Portable.Tests.RevitData;

/// <summary>
///     The native duct write guard's judgment (<see cref="DuctEvidenceJudge" />): a write refuses before any change when
///     an element it touches reads differently now than in the reads its proposal decided from.
/// </summary>
[TestFixture]
public sealed class DuctEvidenceTests {
    private static readonly DuctEvidenceOpening Opening = new("doc-key", "source-key", new DuctEvidenceFence("incarnation-1", "open-1", 0), 7);
    private static readonly string Duct = DuctEvidence.StateOf("duct 12x10 at 0,0,9");
    private static readonly string Moved = DuctEvidence.StateOf("duct 12x10 at 0,0,10");

    private static DuctWriteExpect Proposal(DuctEvidenceOpening? opening = null, params (long Id, string State)[] facts) =>
        new([new DuctEvidence(opening ?? Opening, facts.Select(f => new DuctEvidenceFact(f.Id, f.State)).ToList())]);

    private static string? Judge(DuctWriteExpect? expect, params (long Id, string State)[] live) =>
        DuctEvidenceJudge.Refusal(expect, Opening, live.ToDictionary(t => t.Id, t => t.State));

    [Test]
    public void An_unchanged_target_passes() =>
        Assert.That(Judge(Proposal(null, (5, Duct), (6, Moved)), (5, Duct)), Is.Null, "an element the write does not touch is not judged");

    [Test]
    public void A_hand_edited_target_refuses() =>
        Assert.That(Judge(Proposal(null, (5, Duct)), (5, Moved)), Does.Contain("element 5: it changed since the proposal read it"));

    [Test]
    public void A_target_no_read_measured_refuses() =>
        Assert.That(Judge(Proposal(null, (6, Duct)), (5, Duct)), Does.Contain("element 5: no read the proposal decided from measured it"));

    [Test]
    public void An_unreadable_target_refuses() {
        Assert.That(Judge(Proposal(null, (5, DuctEvidence.Unreadable)), (5, DuctEvidence.Unreadable)), Does.Contain("could not be read"));
        Assert.That(Judge(Proposal(null, (5, Duct)), (5, DuctEvidence.Unreadable)), Does.Contain("could not be read"));
    }

    [Test]
    public void A_deleted_target_refuses() =>
        Assert.That(Judge(Proposal(null, (5, Duct)), (5, DuctEvidence.Absent)), Does.Contain("element 5: it changed"));

    [Test]
    public void Another_revision_or_opening_refuses() {
        Assert.That(Judge(Proposal(Opening with { Revision = 6 }, (5, Duct)), (5, Duct)), Does.Contain("revision 6; the model is at revision 7"));
        Assert.That(Judge(Proposal(Opening with { Fence = Opening.Fence with { OpenId = "open-2" } }, (5, Duct)), (5, Duct)),
            Does.Contain("another opening"));
        Assert.That(DuctEvidenceJudge.Refusal(Proposal(null, (5, Duct)), null, new Dictionary<long, string> { [5] = Duct }), Does.Contain("no SDK identity"));
    }

    [Test]
    public void A_write_without_evidence_refuses() {
        Assert.That(Judge(null, (5, Duct)), Does.Contain("carries no evidence"));
        Assert.That(Judge(new DuctWriteExpect([]), (5, Duct)), Does.Contain("carries no evidence"));
    }
}
