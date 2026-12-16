using Pe.Shared.RevitData;

namespace Pe.Shared.Portable.Tests;

/// <summary>J5: the pure halves of a sync occurrence. The ContentId vector is shared with the host's
/// <c>ts/apps/host/tests/sync-handoff.test.ts</c>, so C# and TypeScript agree to the bit.</summary>
public sealed class SyncOccurrenceTests {
    internal const string SharedVector = "2214013582dcdd987afaf7510d737ef940903fd8083f1a50d82191557d19d2f4";

    private static ElementVersionDigest Vector(string key = "k", int saves = 1, long idOffset = 0) => new(
        key, "t", null, Guid.Empty, saves, false, [
            new ElementVersionRow(9 + idOffset, "b-uid", Guid.Parse("22222222-2222-2222-2222-222222222222"), 5, null),
            new ElementVersionRow(7 + idOffset, "a-uid", Guid.Parse("AAAAAAAA-1111-1111-1111-111111111111"), 4,
                new ElementVersionBox(-0.0078125, 1.23456789, 0, 0.0078125, 1e-7, -12345.6789))
        ], ElementVersionDigests.PhysicalScope, key);

    [Test]
    public void Content_id_matches_the_host_vector_and_ignores_document_identity() {
        Assert.That(ElementVersionDigests.ContentId(Vector()), Is.EqualTo(SharedVector));
        Assert.That(ElementVersionDigests.ContentId(Vector("other-local", 9, 100)), Is.EqualTo(SharedVector),
            "Two locals of one central with equal inventory agree.");
        Assert.That(ElementVersionDigests.ContentId(Vector() with { Scope = ElementVersionDigests.AllElementsScope }),
            Is.Not.EqualTo(SharedVector), "Scopes never share an identity.");
    }

    [Test]
    public void Only_a_retained_capture_advances_the_baseline_and_every_loss_is_a_named_gap() {
        var ledger = new SyncGapLedger();
        Assert.That(ledger.Pending(3), Is.EqualTo(new[] { new SyncGap(null, 3, "opening") }));
        ledger.Retained(3, "c1");
        Assert.That(ledger.Pending(5), Is.Empty);
        ledger.Incomplete(4, 5);
        ledger.Lost(6);
        ledger.Dropped(7);
        Assert.That(ledger.Pending(8).Select(g => (g.FromRevision, g.ToRevision, g.Reason)), Is.EqualTo(new (long?, long, string)[] {
            (4, 5, "incomplete-edit"), (3, 6, "capture-lost"), (3, 7, "spool-full")
        }));
        Assert.That(ledger.BaselineContentId, Is.EqualTo("c1"));
        ledger.Retained(8, "c2");
        Assert.That(ledger.Pending(9), Is.Empty);
    }

    [Test]
    public void The_gap_ledger_stays_bounded_without_dropping_a_gap() {
        var ledger = new SyncGapLedger();
        ledger.Retained(0, "c0");
        for (var i = 0; i < 100; i++) ledger.Incomplete(2 * i, 2 * i + 1);
        var gaps = ledger.Pending(500);
        Assert.That(gaps, Has.Count.LessThanOrEqualTo(32));
        Assert.That(gaps.Sum(g => g.Count), Is.EqualTo(100));
        Assert.That((gaps[0].FromRevision, gaps[^1].ToRevision), Is.EqualTo(((long?)0, 199L)));
    }
}
