using NUnit.Framework;
using Pe.Revit.Global.Services.Host;
using Pe.Shared.RevitData;

namespace Pe.Shared.Tests.RevitData;

[TestFixture]
public sealed class SyncDigestHuntTests {
    private string _f = null!;
    [SetUp] public void SetUp() => this._f = Path.Combine(Path.GetTempPath(), "pe-hunt-" + Guid.NewGuid().ToString("N"));
    [TearDown] public void TearDown() { if (Directory.Exists(this._f)) Directory.Delete(this._f, true); }

    string Latest => Path.Combine(this._f, "latest.json.gz");
    string Deltas => Path.Combine(this._f, "deltas");

    void Seed() {
        for (var s = 1; s <= 3; s++) SyncDigestStore.Store(this._f, Digest(s, Row(1, (char)('a' + s), 0)), Entry());
        Assert.That(Directory.GetFiles(Deltas), Has.Length.EqualTo(2));
    }

    // H1: a reader holding latest (File.ReadAllBytes shares Read only) makes the latest replace fail after the delta landed.
    [Test]
    public void H1_a_concurrent_reader_of_latest_costs_the_whole_history() {
        Seed();
        using (new FileStream(Latest, FileMode.Open, FileAccess.Read, FileShare.Read))
            Assert.Catch(() => SyncDigestStore.Store(this._f, Digest(4, Row(1, 'e', 0)), Entry()));
        SyncDigestStore.Store(this._f, Digest(5, Row(1, 'f', 0)), Entry());
        Assert.That(Directory.Exists(Deltas), Is.True, "valid 3-checkpoint history survives a reader");
    }

    // H2: a transient exclusive open of latest (AV, backup) during the read: catch-all clears a valid chain.
    [Test]
    public void H2_a_transient_read_failure_clears_a_valid_chain() {
        Seed();
        using (new FileStream(Latest, FileMode.Open, FileAccess.Read, FileShare.None))
            try { SyncDigestStore.Store(this._f, Digest(4, Row(1, 'e', 0)), Entry()); } catch { }
        Assert.That(Directory.Exists(Deltas), Is.True, "deltas of a valid chain survive a transient read failure");
    }

    // H3: replay equals latest only by its links; a row whose box flips 0.0 -> -0.0 is "equal", left out of the delta,
    // so the replayed digest serializes differently from latest.
    [Test]
    public void H3_replay_bytes_equal_latest_bytes() {
        var a = new ElementVersionRow(1, "uid-1", Guid.Empty, 1, new ElementVersionBox(0.0, 0, 0, 1, 1, 1));
        SyncDigestStore.Store(this._f, Digest(1, a), Entry());
        SyncDigestStore.Store(this._f, Digest(2, a with { Box = a.Box! with { MinX = -0.0 } }), Entry());
        var replayed = SyncDigestStore.Replay(this._f);
        using var m = new MemoryStream();
        ElementVersionDigests.Write(m, replayed);
        Assert.That(m.ToArray(), Is.EqualTo(File.ReadAllBytes(Latest)));
    }

    // H4, ruled an accepted trade-off: the routine check reads only the last link, so a chain broken at delta 1 is
    // extended; the compaction that follows replays the whole chain, and the folder rebases to exactly latest.
    [Test]
    public void H4_a_chain_broken_mid_way_is_extended_until_compaction_rebases_it() {
        Seed();
        var p = Path.Combine(Deltas, "000001.json.gz");
        ElementVersionDelta d;
        using (var s = File.OpenRead(p)) d = ElementVersionDigests.ReadDelta(s);
        using (var s = File.Create(p)) ElementVersionDigests.WriteDelta(s, d with { From = "x" });
        SyncDigestStore.Store(this._f, Digest(4, Row(1, 'e', 0)), Entry());
        Assert.That(File.Exists(Path.Combine(Deltas, "000003.json.gz")), Is.True, "extended, as ruled");
        Assert.Throws<InvalidDataException>(() => SyncDigestStore.Replay(this._f));
        ElementVersionDigest last = null!;
        for (var saves = 5; saves < 400 && Directory.Exists(Deltas); saves++)
            SyncDigestStore.Store(this._f, last = Digest(saves, Row(1, (char)('a' + saves % 6), saves)), Entry());
        Assert.That(Directory.Exists(Deltas), Is.False, "compaction ran");
        Assert.That(Serialized(SyncDigestStore.Replay(this._f)), Is.EqualTo(Serialized(last)));
    }

    // H5: base missing with deltas present: check passes, compaction probe throws, every later store throws.
    [Test]
    public void H5_a_missing_base_wedges_the_store() {
        Seed();
        File.Delete(Path.Combine(this._f, "base.json.gz"));
        Assert.DoesNotThrow(() => SyncDigestStore.Store(this._f, Digest(4, Row(1, 'e', 0)), Entry()));
    }

    // H6: a lower save count while latest is young is a race between locals, refused; once latest is older than the
    // lineage window it is a new lineage at the same path (central recreated or restored), and the folder rebases.
    [Test]
    public void H6_a_lower_save_count_is_refused_while_latest_is_young_and_rebases_once_it_is_old() {
        SyncDigestStore.Store(this._f, Digest(100, Row(1, 'a', 0)), Entry());
        var fresh = Digest(5, Row(1, 'b', 0)) with { DocumentVersionGuid = Guid.NewGuid() };
        SyncDigestStore.Store(this._f, fresh, Entry());
        Assert.That(SyncDigestStore.Replay(this._f).NumberOfSaves, Is.EqualTo(100), "young latest: refused");
        File.SetLastWriteTimeUtc(Latest, DateTime.UtcNow - SyncDigestStore.LineageWindow - TimeSpan.FromMinutes(1));
        SyncDigestStore.Store(this._f, fresh, Entry());
        Assert.That(Serialized(SyncDigestStore.Replay(this._f)), Is.EqualTo(Serialized(fresh)), "old latest: a new lineage");
    }

    private static byte[] Serialized(ElementVersionDigest digest) {
        using var buffer = new MemoryStream();
        ElementVersionDigests.Write(buffer, digest);
        return buffer.ToArray();
    }

    static SyncDigestStore.JournalEntry Entry() => new(DateTimeOffset.UtcNow, "k", "s", new SyncDigestPolicy(), 1, [1], null, true);
    static readonly ElementVersionRow[] Filler = Enumerable.Range(1000, 300).Select(id => Row(id, 'f', 0)).ToArray();
    static ElementVersionRow Row(long id, char v, double x) =>
        new(id, $"uid-{id}", new Guid(new string(v, 8) + "-0000-0000-0000-000000000000"), 1, new ElementVersionBox(x, 0, 0, x + 1, 1, 1));
    static ElementVersionDigest Digest(int saves, params ElementVersionRow[] rows) =>
        new("k", "M", null, new Guid($"00000000-0000-0000-0000-{saves:D12}"), saves, false, rows.Concat(Filler).OrderBy(r => r.ElementId).ToList());
}
