using NUnit.Framework;
using Pe.Revit.Global.Services.Host;
using Pe.Shared.RevitData;

namespace Pe.Shared.Tests.RevitData;

[TestFixture]
public sealed class SyncDigestReviewTests {
    private string _folder = null!;
    [SetUp] public void SetUp() => this._folder = Path.Combine(Path.GetTempPath(), "pe-sync-review-" + Guid.NewGuid().ToString("N"));
    [TearDown] public void TearDown() { if (Directory.Exists(this._folder)) Directory.Delete(this._folder, true); }

    // Delta written, latest write failed (crash, or MoveFileEx refused by an AV/indexer handle): the orphan delta stays.
    [Test]
    public void An_orphan_delta_from_a_failed_latest_write_corrupts_the_replay() {
        var v1 = Digest(1, Row(1, 'a', 0));
        var v2 = Digest(2, Row(1, 'a', 0), Row(2, 'a', 0)); // 2 added
        var v3 = Digest(3, Row(1, 'a', 0));                 // 2 deleted again
        SyncDigestStore.Store(this._folder, v1, Entry());
        var latest = Path.Combine(this._folder, "latest.json.gz");
        var v1Bytes = File.ReadAllBytes(latest);
        Thread.Sleep(2);
        SyncDigestStore.Store(this._folder, v2, Entry());
        File.WriteAllBytes(latest, v1Bytes); // the state a failed latest write leaves
        Thread.Sleep(2);
        SyncDigestStore.Store(this._folder, v3, Entry());
        Assert.That(SyncDigestStore.Replay(this._folder).Rows, Is.EqualTo(v3.Rows));
    }

    // Two queued Task.Run writes for one folder: lock order is not sync order.
    [Test]
    public void A_later_write_that_wins_the_lock_first_leaves_latest_older_than_the_last_sync() {
        var v1 = Digest(1, Row(1, 'a', 0));
        var v2 = Digest(2, Row(1, 'b', 0));
        SyncDigestStore.Store(this._folder, v2, Entry()); // sync 2's task won the lock
        Thread.Sleep(2);
        SyncDigestStore.Store(this._folder, v1, Entry()); // sync 1's task ran after
        Assert.That(SyncDigestStore.Replay(this._folder).NumberOfSaves, Is.EqualTo(2));
    }

    [Test]
    public void Unrounded_boxes_survive_the_round_trip_so_unchanged_rows_stay_out_of_the_delta() {
        var r = new ElementVersionRow(1, "uid-1", Guid.NewGuid(), -2008000, new ElementVersionBox(0.1 + 0.2, 1.0 / 3, Math.PI, 1e-17, 123456.789012345678, -0.0));
        SyncDigestStore.Store(this._folder, Digest(1, r), Entry());
        Thread.Sleep(2);
        SyncDigestStore.Store(this._folder, Digest(2, r), Entry());
        var line = File.ReadAllLines(Path.Combine(this._folder, "journal.jsonl")).Last();
        StringAssert.Contains("\"DeltaRows\":0", line);
    }

    // Discard deletes latest, then base, then deltas; if the delta delete fails part way (or latest is gone for any
    // reason), the next Store sees no latest, writes a new base and keeps the old deltas.
    [Test]
    public void A_missing_latest_with_deltas_left_behind_corrupts_the_replay() {
        SyncDigestStore.Store(this._folder, Digest(1, Row(1, 'a', 0)), Entry());
        Thread.Sleep(2);
        SyncDigestStore.Store(this._folder, Digest(2, Row(1, 'a', 0), Row(2, 'a', 0)), Entry());
        File.Delete(Path.Combine(this._folder, "latest.json.gz"));
        File.Delete(Path.Combine(this._folder, "base.json.gz"));
        var v3 = Digest(3, Row(3, 'a', 0));
        Thread.Sleep(2);
        SyncDigestStore.Store(this._folder, v3, Entry());
        Assert.That(SyncDigestStore.Replay(this._folder).Rows, Is.EqualTo(v3.Rows));
    }

    private static SyncDigestStore.JournalEntry Entry() =>
        new(DateTimeOffset.UtcNow, "k", "s", new SyncDigestPolicy(), 1, [1], null, true);

    private static ElementVersionRow Row(long id, char version, double? x) =>
        new(id, $"uid-{id}", new Guid(new string(version, 8) + "-0000-0000-0000-000000000000"), -2008000,
            x is { } min ? new ElementVersionBox(min, 0, 0, min + 1, 1, 1) : null);

    private static ElementVersionDigest Digest(int saves, params ElementVersionRow[] rows) =>
        new("k", "Model", "c:/local.rvt", new Guid($"00000000-0000-0000-0000-{saves:D12}"), saves, false, rows);
}
