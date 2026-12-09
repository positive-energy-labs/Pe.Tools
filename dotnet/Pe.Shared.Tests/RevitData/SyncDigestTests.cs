using Newtonsoft.Json.Linq;
using NUnit.Framework;
using Pe.Revit.Global.Services.Host;
using Pe.Shared.RevitData;
using System.Security.Cryptography;

namespace Pe.Shared.Tests.RevitData;

/// <summary>The sync digest policy and immutable hash-named local spool writer, without Revit.</summary>
[TestFixture]
public sealed class SyncDigestTests {
    private string _folder = null!;
    [SetUp] public void SetUp() => this._folder = Path.Combine(Path.GetTempPath(), "pe-sync-digest-" + Guid.NewGuid().ToString("N"));
    [TearDown] public void TearDown() { if (Directory.Exists(this._folder)) Directory.Delete(this._folder, true); }

    private static readonly TimeSpan Hour = TimeSpan.FromHours(1);

    [Test]
    public void The_policy_trips_on_count_or_interval_and_never_on_a_sync_that_changed_nothing() {
        var defaults = new SyncDigestPolicy();
        var gated = new SyncDigestPolicy(MinChangedElements: 50, MinInterval: Hour);
        Assert.Multiple(() => {
            Assert.That(defaults.ShouldWrite(1, TimeSpan.Zero), Is.True, "defaults: every sync with a change");
            Assert.That(defaults.ShouldWrite(0, TimeSpan.FromDays(9)), Is.False, "zero changes never writes");
            Assert.That(defaults.ShouldWrite(0, null), Is.False, "zero changes never writes, even with no digest stored");
            Assert.That(gated.ShouldWrite(50, TimeSpan.FromMinutes(1)), Is.True, "count reached");
            Assert.That(gated.ShouldWrite(49, TimeSpan.FromMinutes(59)), Is.False, "neither threshold reached");
            Assert.That(gated.ShouldWrite(1, Hour), Is.True, "interval reached");
            Assert.That(gated.ShouldWrite(1, null), Is.True, "no stored digest: the first change writes");
            Assert.That(gated.ShouldWrite(0, Hour), Is.False, "interval alone with zero changes does not write");
        });
    }

    [Test]
    public void Store_writes_immutable_hash_named_spool_files_and_deduplicates_idempotently() {
        var v1 = Digest(1, Row(1, 'a', 0), Row(2, 'a', 0));
        var v2 = Digest(2, Row(1, 'a', 0), Row(2, 'b', 5), Row(7, 'a', 1));

        var p1 = SyncDigestStore.Store(this._folder, v1, Entry());
        var p1Again = SyncDigestStore.Store(this._folder, v1, Entry());
        var p2 = SyncDigestStore.Store(this._folder, v2, Entry());

        var spoolFiles = Directory.GetFiles(this._folder, "*.json.gz");
        var journal = File.ReadAllLines(Path.Combine(this._folder, "journal.jsonl")).Select(JObject.Parse).ToList();

        Assert.Multiple(() => {
            Assert.That(p1Again, Is.EqualTo(p1), "identical digest deduplicates to the same SHA-256 path");
            Assert.That(spoolFiles, Has.Length.EqualTo(2), "one immutable spool file per distinct digest");
            Assert.That(File.Exists(Path.Combine(this._folder, ".lock")), Is.False, "no lock files");
            Assert.That(Directory.Exists(Path.Combine(this._folder, "deltas")), Is.False, "no mutable delta chain");
            Assert.That(Path.GetFileName(p1), Is.EqualTo($"{Sha(File.ReadAllBytes(p1))}.json.gz"));
            Assert.That(Path.GetFileName(p2), Is.EqualTo($"{Sha(File.ReadAllBytes(p2))}.json.gz"));
            Assert.That(SyncDigestStore.TryResolveSpoolFile(this._folder, earliest: true), Is.EqualTo(p1));
            Assert.That(SyncDigestStore.TryResolveSpoolFile(this._folder, earliest: false), Is.EqualTo(p2));
            Assert.That(journal, Has.Count.EqualTo(3));
            Assert.That(journal[^1].Value<string>("Sha256"), Is.EqualTo(Sha(File.ReadAllBytes(p2))));
        });
    }

    [Test]
    public void Retention_keeps_the_latest_snapshot_and_expires_the_oldest() {
        string oldest = null!;
        string latest = null!;
        var start = DateTime.UtcNow.AddDays(-1);
        for (var save = 0; save <= SyncDigestStore.SnapshotLimit; save++) {
            latest = SyncDigestStore.Store(this._folder, Digest(save, Row(1, 'a', save)), Entry());
            File.SetLastWriteTimeUtc(latest, start.AddMinutes(save));
            if (save == 0) oldest = latest;
        }
        Assert.Multiple(() => {
            Assert.That(File.Exists(oldest), Is.False);
            Assert.That(Directory.GetFiles(this._folder, "*.json.gz"), Has.Length.EqualTo(SyncDigestStore.SnapshotLimit));
            Assert.That(SyncDigestStore.TryResolveSpoolFile(this._folder, earliest: false), Is.EqualTo(latest));
        });
    }

    [Test]
    public void Storing_a_duplicate_hash_refreshes_its_mtime_so_retention_does_not_evict_it_first() {
        var start = DateTime.UtcNow.AddDays(-1);
        var repeated = Digest(0, Row(1, 'a', 0));
        string first = null!;
        string second = null!;
        for (var save = 0; save < SyncDigestStore.SnapshotLimit; save++) {
            var digest = save == 0 ? repeated : Digest(save, Row(1, 'a', save));
            var path = SyncDigestStore.Store(this._folder, digest, Entry());
            File.SetLastWriteTimeUtc(path, start.AddMinutes(save));
            if (save == 0) first = path;
            if (save == 1) second = path;
        }

        var deduped = SyncDigestStore.Store(this._folder, repeated, Entry());
        var refreshedMtime = File.GetLastWriteTimeUtc(deduped);
        var newest = SyncDigestStore.Store(this._folder, Digest(SyncDigestStore.SnapshotLimit, Row(1, 'a', SyncDigestStore.SnapshotLimit)), Entry());

        Assert.Multiple(() => {
            Assert.That(deduped, Is.EqualTo(first));
            Assert.That(refreshedMtime, Is.GreaterThan(start.AddMinutes(SyncDigestStore.SnapshotLimit)));
            Assert.That(File.Exists(first), Is.True, "just-deduped snapshot must not be evicted first");
            Assert.That(File.Exists(second), Is.False, "the actually-oldest snapshot must be evicted");
            Assert.That(File.Exists(newest), Is.True);
            Assert.That(Directory.GetFiles(this._folder, "*.json.gz"), Has.Length.EqualTo(SyncDigestStore.SnapshotLimit));
        });
    }

    [Test]
    public void ReadSpoolFile_retries_once_when_the_earliest_snapshot_vanishes_before_open() {
        const string source = "project:file:c:/central.rvt";
        var folder = SyncDigestStore.DirectoryOf(source, this._folder);
        var first = SyncDigestStore.Store(folder, Digest(1, Row(1, 'a', 0)), Entry());
        var second = SyncDigestStore.Store(folder, Digest(2, Row(1, 'b', 1)), Entry());

        var attempts = 0;
        var loaded = SyncDigestStore.ReadSpoolFile(source, this._folder, earliest: true, path => {
            attempts++;
            if (attempts == 1) {
                Assert.That(path, Is.EqualTo(first));
                File.Delete(first);
            }
            using var stream = File.OpenRead(path);
            return ElementVersionDigests.Read(stream);
        });

        Assert.Multiple(() => {
            Assert.That(attempts, Is.EqualTo(2));
            Assert.That(loaded.NumberOfSaves, Is.EqualTo(2));
            Assert.That(SyncDigestStore.ResolveSpoolFile(source, this._folder, earliest: true), Is.EqualTo(second));
        });
    }

    [Test]
    public void A_concurrent_reader_of_a_spool_file_never_blocks_or_corrupts_later_writes() {
        var p1 = SyncDigestStore.Store(this._folder, Digest(1, Row(1, 'a', 0)), Entry());
        using (new FileStream(p1, FileMode.Open, FileAccess.Read, FileShare.Read)) {
            var p2 = SyncDigestStore.Store(this._folder, Digest(2, Row(1, 'b', 1)), Entry());
            Assert.That(File.Exists(p2), Is.True);
        }
        Assert.That(Directory.GetFiles(this._folder, "*.json.gz"), Has.Length.EqualTo(2));
    }

    [Test]
    public void Unrounded_boxes_survive_the_spool_round_trip_exactly() {
        var row = new ElementVersionRow(1, "uid-1", Guid.NewGuid(), -2008000,
            new ElementVersionBox(0.1 + 0.2, 1.0 / 3, Math.PI, 1e-17, 123456.789012345678, -0.0));
        var path = SyncDigestStore.Store(this._folder, Digest(1, row), Entry());
        using var stream = File.OpenRead(path);
        var loaded = ElementVersionDigests.Read(stream);
        Assert.That(loaded.Rows.Single(r => r.UniqueId == "uid-1"), Is.EqualTo(row));
    }

    [Test]
    public void A_lost_journal_line_does_not_fail_a_spool_write_that_landed() {
        _ = Directory.CreateDirectory(Path.Combine(this._folder, "journal.jsonl"));
        var v1 = Digest(1, Row(1, 'a', 0));
        string path = null!;
        Assert.DoesNotThrow(() => path = SyncDigestStore.Store(this._folder, v1, Entry()));
        Assert.That(File.Exists(path), Is.True);
        Assert.That(SyncDigestStore.TryResolveSpoolFile(this._folder, earliest: false), Is.EqualTo(path));
    }

    [Test]
    public void Only_a_synchronize_Revit_reports_Succeeded_is_digested() {
        // RevitAPIEventStatus: Failed -1, Succeeded 0, Cancelled 1.
        Assert.That(new[] { -1, 0, 1 }.Select(SyncDigestStore.Digests), Is.EqualTo(new[] { false, true, false }));
    }

    [Test]
    public void The_counter_keeps_distinct_ids_per_key_until_taken_and_a_restore_returns_them() {
        var counter = new SyncDigestStore.ChangeCounter();
        counter.Add("a", [3, 1, 3]);
        counter.Add("a", [2]);
        counter.Add("b", [9]);
        counter.Rekey("b", "c");
        var taken = counter.Take("a");
        var afterTake = counter.Peek("a");
        counter.Add("a", [5]);
        counter.Add("a", taken);
        counter.Forget("c");

        Assert.Multiple(() => {
            Assert.That(taken, Is.EqualTo(new long[] { 1, 2, 3 }));
            Assert.That(afterTake, Is.Empty);
            Assert.That(counter.Peek("a"), Is.EqualTo(new long[] { 1, 2, 3, 5 }));
            Assert.That(counter.Peek("b").Concat(counter.Peek("c")), Is.Empty);
        });
    }

    private static string Sha(byte[] bytes) {
        using var sha = SHA256.Create();
        return BitConverter.ToString(sha.ComputeHash(bytes)).Replace("-", "").ToLowerInvariant();
    }

    private static SyncDigestStore.JournalEntry Entry() =>
        new(DateTimeOffset.UtcNow, "project:file:c:/local.rvt", "project:file:c:/central.rvt", new SyncDigestPolicy(), 1, [1], null, true);

    private static ElementVersionRow Row(long id, char version, double? x) =>
        new(id, $"uid-{id}", new Guid(new string(version, 8) + "-0000-0000-0000-000000000000"), -2008000,
            x is { } min ? new ElementVersionBox(min, 0, 0, min + 1, 1, 1) : null);

    private static ElementVersionDigest Digest(int saves, params ElementVersionRow[] rows) =>
        new("project:file:c:/local.rvt", "Model", "c:/local.rvt", new Guid($"00000000-0000-0000-0000-{saves:D12}"), saves, false,
            rows.OrderBy(row => row.ElementId).ToList());
}
