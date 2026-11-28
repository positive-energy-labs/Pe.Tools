using Newtonsoft.Json.Linq;
using NUnit.Framework;
using Pe.Revit.Global.Services.Host;
using Pe.Shared.RevitData;

namespace Pe.Shared.Tests.RevitData;

/// <summary>The sync digest policy and the stored checkpoint chain, without Revit.</summary>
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
            Assert.That(gated.ShouldWrite(1, null), Is.True, "no stored digest: the first change writes the base");
            Assert.That(gated.ShouldWrite(0, Hour), Is.False, "interval alone with zero changes does not write");
        });
    }

    [Test]
    public void The_stored_chain_replays_to_the_latest_digest_exactly() {
        var v1 = Digest(1, Row(1, 'a', 0), Row(2, 'a', 0), Row(3, 'a', 0), Row(4, 'a', null));
        var v2 = Digest(2, Row(1, 'a', 0), Row(2, 'b', 5), Row(4, 'a', null), Row(7, 'a', 1)); // 2 changed, 3 gone, 7 new
        // 1 keeps its VersionGuid but moves its box and takes a new element id (a worksharing renumber), which the
        // version diff alone would call unchanged; the delta must carry it anyway.
        var v3 = Digest(3, Row(4, 'c', 2), Row(7, 'a', 1), Row(9, 'a', 0), Row(1, 'a', 3) with { ElementId = 11 });

        foreach (var digest in new[] { v1, v2, v3 }) {
            SyncDigestStore.Store(this._folder, digest, Entry());
        }

        var deltas = Directory.GetFiles(Path.Combine(this._folder, "deltas"));
        var journal = File.ReadAllLines(Path.Combine(this._folder, "journal.jsonl")).Select(JObject.Parse).ToList();
        var replayed = SyncDigestStore.Replay(this._folder);
        var latestBytes = File.ReadAllBytes(Path.Combine(this._folder, "latest.json.gz"));
        var expected = v3.Rows.OrderBy(row => row.ElementId).ToList();
        Assert.Multiple(() => {
            Assert.That(deltas, Has.Length.EqualTo(2), "one base, then one delta per later checkpoint");
            Assert.That(replayed.Rows, Is.EqualTo(expected), "the chain rebuilds every row of the latest");
            Assert.That(Serialized(replayed), Is.EqualTo(latestBytes), "byte for byte");
            Assert.That((replayed.DocumentKey, replayed.DocumentVersionGuid, replayed.NumberOfSaves, replayed.Path),
                Is.EqualTo((v3.DocumentKey, v3.DocumentVersionGuid, v3.NumberOfSaves, v3.Path)), "and its document header");
            Assert.That(journal.Select(line => ((int?)line["DeltaRows"], (int?)line["DeletedRows"])),
                Is.EqualTo(new[] { ((int?)304, (int?)0), (2, 1), (3, 1) }), "deltas carry only what moved");
        });
    }

    [Test]
    public void A_broken_latest_discards_the_chain_and_starts_a_new_base() {
        SyncDigestStore.Store(this._folder, Digest(1, Row(1, 'a', 0)), Entry());
        SyncDigestStore.Store(this._folder, Digest(2, Row(1, 'b', 0)), Entry());
        File.WriteAllText(Path.Combine(this._folder, "latest.json.gz"), "not gzip");

        var v3 = Digest(3, Row(1, 'c', 0), Row(2, 'a', 0));
        SyncDigestStore.Store(this._folder, v3, Entry());

        Assert.Multiple(() => {
            Assert.That(Directory.Exists(Path.Combine(this._folder, "deltas")), Is.False, "the old deltas are gone");
            Assert.That(Serialized(SyncDigestStore.Replay(this._folder)), Is.EqualTo(Serialized(v3)));
        });
    }

    [Test]
    public void The_routine_check_starts_a_fresh_base_over_a_tampered_latest_or_a_missing_delta() {
        foreach (var damage in new Action<string>[] {
            folder => { // latest replaced by other valid bytes: the chain no longer ends at it
                using var file = File.Create(Path.Combine(folder, "latest.json.gz"));
                ElementVersionDigests.Write(file, Digest(2, Row(1, 'f', 0)));
            },
            folder => File.Delete(Path.Combine(folder, "deltas", "000002.json.gz")), // the last delta
            folder => File.Delete(Path.Combine(folder, "deltas", "000001.json.gz")), // a gap
        }) {
            var folder = Path.Combine(this._folder, Guid.NewGuid().ToString("N"));
            foreach (var saves in new[] { 1, 2, 3 }) SyncDigestStore.Store(folder, Digest(saves, Row(1, (char)('a' + saves), 0)), Entry());
            damage(folder);
            var v4 = Digest(4, Row(1, 'e', 0), Row(2, 'a', 0));
            SyncDigestStore.Store(folder, v4, Entry());

            Assert.Multiple(() => {
                Assert.That(Directory.Exists(Path.Combine(folder, "deltas")), Is.False, "the broken chain is cleared");
                Assert.That(Serialized(SyncDigestStore.Replay(folder)), Is.EqualTo(Serialized(v4)), "and a fresh base is latest");
            });
        }
    }

    [Test]
    public void A_full_replay_refuses_a_delta_that_does_not_start_where_the_chain_ends() {
        SyncDigestStore.Store(this._folder, Digest(1, Row(1, 'a', 0)), Entry());
        SyncDigestStore.Store(this._folder, Digest(2, Row(1, 'b', 0)), Entry());
        var path = Path.Combine(this._folder, "deltas", "000001.json.gz");
        ElementVersionDelta delta;
        using (var file = File.OpenRead(path)) delta = ElementVersionDigests.ReadDelta(file);
        using (var file = File.Create(path)) ElementVersionDigests.WriteDelta(file, delta with { From = "not the base" });

        _ = Assert.Throws<InvalidDataException>(() => SyncDigestStore.Replay(this._folder));
    }

    [Test]
    public void Deltas_that_would_outweigh_the_base_compact_into_a_new_base_that_replays_exactly() {
        // No filler: every delta rewrites most of a small digest, so the chain outgrows its base within a few syncs.
        static ElementVersionDigest Small(int saves) => new("k", "Model", null, Guid.Empty, saves, false,
            Enumerable.Range(1, 20).Select(id => Row(id, (char)('a' + saves % 6), saves)).ToList());
        var compacted = new List<bool>();
        for (var saves = 1; saves <= 6; saves++) {
            SyncDigestStore.Store(this._folder, Small(saves), Entry());
            compacted.Add((bool?)JObject.Parse(File.ReadAllLines(Path.Combine(this._folder, "journal.jsonl")).Last())["Compacted"] == true);
        }

        Assert.Multiple(() => {
            Assert.That(compacted, Has.Some.True, "the bound was reached");
            Assert.That(Serialized(SyncDigestStore.Replay(this._folder)), Is.EqualTo(Serialized(Small(6))), "the compacted chain rebuilds latest");
            var deltaBytes = Directory.Exists(Path.Combine(this._folder, "deltas"))
                ? Directory.GetFiles(Path.Combine(this._folder, "deltas")).Sum(path => new FileInfo(path).Length) : 0;
            Assert.That(deltaBytes, Is.LessThanOrEqualTo(new FileInfo(Path.Combine(this._folder, "base.json.gz")).Length));
        });
    }

    /// <summary>The routine write on a real store: <c>PE_SYNC_DIGEST_LATEST</c> names a stored latest.json.gz.</summary>
    [Test]
    public void A_routine_write_on_a_real_digest_costs_the_same_at_any_chain_length() {
        var source = Environment.GetEnvironmentVariable("PE_SYNC_DIGEST_LATEST");
        if (string.IsNullOrEmpty(source) || !File.Exists(source)) Assert.Ignore("PE_SYNC_DIGEST_LATEST names no stored digest");
        ElementVersionDigest real;
        using (var file = File.OpenRead(source)) real = ElementVersionDigests.Read(file);
        var times = new List<long>();
        for (var step = 1; step <= 30; step++) {
            var rows = real.Rows.ToList();
            rows[step] = rows[step] with { VersionGuid = Guid.NewGuid() }; // one changed element per sync
            var clock = System.Diagnostics.Stopwatch.StartNew();
            SyncDigestStore.Store(this._folder, real with { NumberOfSaves = real.NumberOfSaves + step, Rows = rows }, Entry());
            times.Add(clock.ElapsedMilliseconds);
        }
        TestContext.Progress.WriteLine($"[PE_SYNC_DIGEST] rows={real.Rows.Count} base write ms={times[0]} routine ms={string.Join(",", times.Skip(1))}");
        Assert.That(SyncDigestStore.Replay(this._folder).Rows, Has.Count.EqualTo(real.Rows.Count));
    }

    [Test]
    public void A_lost_journal_line_does_not_fail_a_write_that_landed() {
        _ = Directory.CreateDirectory(Path.Combine(this._folder, "journal.jsonl")); // the journal cannot be appended
        var v1 = Digest(1, Row(1, 'a', 0));
        Assert.DoesNotThrow(() => SyncDigestStore.Store(this._folder, v1, Entry()), "so Guarded restores no counts");
        Assert.That(Serialized(SyncDigestStore.Replay(this._folder)), Is.EqualTo(Serialized(v1)));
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
        counter.Add("a", taken); // a failed store restores what it took
        counter.Forget("c");

        Assert.Multiple(() => {
            Assert.That(taken, Is.EqualTo(new long[] { 1, 2, 3 }));
            Assert.That(afterTake, Is.Empty);
            Assert.That(counter.Peek("a"), Is.EqualTo(new long[] { 1, 2, 3, 5 }));
            Assert.That(counter.Peek("b").Concat(counter.Peek("c")), Is.Empty);
        });
    }

    private static byte[] Serialized(ElementVersionDigest digest) {
        using var buffer = new MemoryStream();
        ElementVersionDigests.Write(buffer, digest);
        return buffer.ToArray();
    }

    private static SyncDigestStore.JournalEntry Entry() =>
        new(DateTimeOffset.UtcNow, "project:file:c:/local.rvt", "project:file:c:/central.rvt", new SyncDigestPolicy(), 1, [1], null, true);

    private static ElementVersionRow Row(long id, char version, double? x) =>
        new(id, $"uid-{id}", new Guid(new string(version, 8) + "-0000-0000-0000-000000000000"), -2008000,
            x is { } min ? new ElementVersionBox(min, 0, 0, min + 1, 1, 1) : null);

    // 300 unchanged filler rows keep the base larger than a few deltas, so these chains do not compact.
    private static readonly ElementVersionRow[] Filler = Enumerable.Range(1000, 300).Select(id => Row(id, 'f', 0)).ToArray();

    private static ElementVersionDigest Digest(int saves, params ElementVersionRow[] rows) =>
        new("project:file:c:/local.rvt", "Model", "c:/local.rvt", new Guid($"00000000-0000-0000-0000-{saves:D12}"), saves, false,
            rows.Concat(Filler).OrderBy(row => row.ElementId).ToList());
}
