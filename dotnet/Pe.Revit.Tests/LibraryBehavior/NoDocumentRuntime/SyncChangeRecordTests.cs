using Pe.Revit.Documents;
using Record = Pe.Revit.Global.Services.Host.SyncDigestStore.ChangeRecord;

namespace Pe.Revit.Tests;

/// <summary>The sync digest's per-opening change record stays bounded and says what it lost instead of undercounting.</summary>
[TestFixture]
public sealed class SyncChangeRecordTests {
    private static readonly DocumentChanges.Opening Opening = new("open-1", "key-1", 0);

    private static DocumentChanges.Change Change(long sequence, IEnumerable<long> ids) =>
        new(Opening, "key-1", sequence, ids.ToArray(), [], [], []);

    [Test]
    public void Overflow_marks_a_gap_and_the_policy_always_writes() {
        var record = new Record();
        record.Note(Change(10, Enumerable.Range(0, Record.IdCap).Select(i => (long)i)), "request-a");
        Assert.That(record.Peek().Gaps, Is.Empty, "At the cap nothing is lost yet.");
        Assert.That(record.Peek().PolicyCount, Is.EqualTo(Record.IdCap));

        record.Note(Change(11, [-1, -2]), "request-a");
        record.Note(Change(12, [-3]), null);
        var pending = record.Peek();
        Assert.Multiple(() => {
            Assert.That(pending.Ids, Has.Count.EqualTo(Record.IdCap));
            Assert.That(pending.Gaps, Is.EqualTo(new[] { (11L, 12L) }), "Adjacent lost sequences merge into one interval.");
            Assert.That(pending.RequestIds, Is.EqualTo(new[] { "request-a" }));
            Assert.That(pending.Span, Is.EqualTo((10L, 12L)));
            Assert.That(pending.PolicyCount, Is.EqualTo(int.MaxValue), "An incomplete count must never read as a small one.");
        });
    }

    [Test]
    public void Take_then_restore_keeps_ids_gaps_and_request_ids() {
        var record = new Record();
        record.Note(Change(5, [1, 2]), "request-a");
        var taken = record.Take();
        Assert.That(record.Peek().Ids, Is.Empty);
        record.Note(Change(9, [3]), "request-b");
        record.Restore(taken);
        var pending = record.Peek();
        Assert.Multiple(() => {
            Assert.That(pending.Ids, Is.EqualTo(new long[] { 1, 2, 3 }));
            Assert.That(pending.RequestIds, Is.EquivalentTo(new[] { "request-a", "request-b" }));
            Assert.That(pending.Gaps, Is.Empty);
            Assert.That(pending.Span, Is.EqualTo((5L, 9L)));
        });
    }

    [Test]
    public void Request_ids_and_gaps_are_capped() {
        var record = new Record();
        for (var i = 0; i < Record.RequestIdCap + 20; i++) record.Note(Change(i * 2, [i]), $"request-{i}");
        var pending = record.Peek();
        Assert.Multiple(() => {
            Assert.That(pending.RequestIds, Has.Count.EqualTo(Record.RequestIdCap));
            Assert.That(pending.Gaps, Has.Count.EqualTo(Record.GapCap), "Disjoint losses past the cap merge, oldest first.");
            Assert.That(pending.Gaps.Last(), Is.EqualTo(((Record.RequestIdCap + 19L) * 2, (Record.RequestIdCap + 19L) * 2)));
            Assert.That(pending.Gaps[0].From, Is.EqualTo(Record.RequestIdCap * 2L));
        });
    }

    [Test]
    public void An_unwitnessed_record_is_one_open_gap() =>
        Assert.That(Record.Unwitnessed().Peek().PolicyCount, Is.EqualTo(int.MaxValue));

    [Test]
    public void A_wide_restored_span_swallows_the_gaps_inside_it() {
        var record = new Record();
        record.Restore(new Record.Pending([], [(3L, 4L), (7L, 9L), (30L, 31L)], [], null));
        record.Restore(new Record.Pending([], [(1L, 20L)], [], null));
        Assert.Multiple(() => {
            Assert.That(record.Peek().Gaps, Is.EqualTo(new[] { (1L, 20L), (30L, 31L) }));
            Assert.That(record.Peek().PolicyCount, Is.EqualTo(int.MaxValue));
        });
    }

    [Test]
    public void An_open_gap_absorbs_restored_and_later_losses_without_overflow() {
        var unwitnessed = Record.Unwitnessed();
        unwitnessed.Restore(new Record.Pending([], [(7L, 9L)], [], null));
        unwitnessed.Restore(new Record.Pending([], [(long.MaxValue, long.MaxValue)], [], null));
        var gapped = new Record();
        gapped.Restore(new Record.Pending([], [(3L, 4L), (7L, 9L)], [], null));
        gapped.Restore(Record.Unwitnessed().Peek());
        var later = new Record();
        later.Restore(new Record.Pending([], [(3L, 4L)], [], null));
        later.Restore(Record.Unwitnessed().Peek());
        later.Restore(new Record.Pending([], [(3L, 4L)], [], null));

        Assert.Multiple(() => {
            foreach (var record in new[] { unwitnessed, gapped, later }) {
                Assert.That(record.Peek().Gaps, Is.EqualTo(new[] { (0L, long.MaxValue) }));
                Assert.That(record.Peek().PolicyCount, Is.EqualTo(int.MaxValue));
            }
        });
    }
}
