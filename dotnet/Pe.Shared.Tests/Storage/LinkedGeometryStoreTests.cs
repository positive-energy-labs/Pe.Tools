using System.Numerics;
using System.Security.Cryptography;
using System.Text;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;

namespace Pe.Shared.Tests.Storage;

/// <summary>The geometry pack's identity and ownership rules, without Revit: header identity, tripwire generation and lifetime,
///     one owner per pack, in-place discard, Prune custody, record length anomalies, and capacity.</summary>
[TestFixture]
public sealed class LinkedGeometryStoreTests {
    private string _folder = null!;
    private string Pack => Path.Combine(this._folder, "geometry.pack");
    [SetUp] public void SetUp() => this._folder = Path.Combine(Path.GetTempPath(), "pe-geometry-store-" + Guid.NewGuid().ToString("N"));
    [TearDown] public void TearDown() { if (Directory.Exists(this._folder)) Directory.Delete(this._folder, true); }

    [Test]
    public void A_pack_built_for_another_identity_is_discarded_before_any_hit() {
        using (var a = new LinkedGeometryStore(this._folder, "placement A").Open()) a.Read("e", () => Sample("e"));
        using var b = new LinkedGeometryStore(this._folder, "placement B").Open();
        Assert.That(b.Read("e", () => Sample("e", 2)).Rows.Single().ElementId, Is.EqualTo(2), "A's triangles are never served for B.");
        Assert.That(b.Stats.Discarded, Is.True);
    }

    [Test]
    public void A_pack_refilled_at_the_same_path_runs_the_tripwire_again() {
        Fill("a", "b", "c");
        using (var first = new LinkedGeometryStore(this._folder) { Lifetime = Life("open-1") }.Open(Fresh)) Assert.That(first.Stats.Sampled, Is.EqualTo(3));
        File.Delete(this.Pack); // pruned
        Fill("a", "b", "c");
        using (var refilled = new LinkedGeometryStore(this._folder) { Lifetime = Life("open-1") }.Open(Fresh))
            Assert.That(refilled.Stats.Sampled, Is.EqualTo(3), "A new pack generation is not witnessed by the old one's pass.");
        using var again = new LinkedGeometryStore(this._folder) { Lifetime = Life("open-1") }.Open(Fresh);
        Assert.That(again.Stats.Sampled, Is.Zero, "A passed generation is witnessed once per link lifetime.");
    }

    [Test]
    public void A_witness_from_one_fence_does_not_cover_a_new_fence() {
        Fill("a", "b", "c");
        using (var first = new LinkedGeometryStore(this._folder) { Lifetime = Life("open-1") }.Open(Fresh)) Assert.That(first.Stats.Sampled, Is.EqualTo(3));
        using (var reloaded = new LinkedGeometryStore(this._folder) { Lifetime = Life("open-2") }.Open(Fresh))
            Assert.That(reloaded.Stats.Sampled, Is.EqualTo(3), "A link reload is a new lifetime: the tripwire runs again.");
        using (var anonymous = new LinkedGeometryStore(this._folder).Open(Fresh))
            Assert.That(anonymous.Stats.Sampled, Is.EqualTo(3), "With no lifetime the tripwire runs on every open.");
        using var again = new LinkedGeometryStore(this._folder).Open(Fresh);
        Assert.That(again.Stats.Sampled, Is.EqualTo(3));
    }

    [Test]
    public void An_opener_while_another_process_holds_the_pack_gets_no_cache_and_leaves_the_file_intact() {
        Fill("a", "b");
        var before = File.ReadAllBytes(this.Pack);
        // Another process's hold, as an unshared handle: stores of this process share one handle instead.
        using (var holder = new FileStream(this.Pack, FileMode.Open, FileAccess.ReadWrite, FileShare.None)) {
            using (var second = new LinkedGeometryStore(this._folder).Open(Fresh)) {
                Assert.That(second.Read("a", () => Sample("a", 9)).Rows.Single().ElementId, Is.EqualTo(9), "No read from a held pack.");
                Assert.That(second.Read("new", () => Sample("new")).Rows.Single().ElementId, Is.EqualTo(1));
                Assert.That((second.Stats.Held, second.Stats.Hits, second.Stats.Appended, second.Stats.Sampled, second.Stats.Discarded),
                    Is.EqualTo((true, 0, 0, 0, false)));
            }
        }
        Assert.That(File.ReadAllBytes(this.Pack), Is.EqualTo(before), "The second opener wrote nothing.");
    }

    [Test]
    public void A_discard_truncates_in_place_and_the_next_opener_starts_empty() {
        Fill("a", "b", "c", "d");
        Corrupt("a");
        using (var rejecting = new LinkedGeometryStore(this._folder).Open(Fresh, Only("a"))) {
            Assert.That((rejecting.Stats.Mismatched, rejecting.Stats.Discarded), Is.EqualTo((1, true)));
            Assert.That(new FileInfo(this.Pack).Length, Is.EqualTo(25), "Emptied to a fresh header under the held handle.");
        }
        Assert.That(Directory.GetFiles(this._folder).Select(Path.GetFileName), Is.EqualTo(new[] { "geometry.pack" }), "No tombstone.");
        using var next = new LinkedGeometryStore(this._folder).Open();
        foreach (var name in new[] { "a", "b", "c", "d" })
            Assert.That(next.Read(name, () => Sample(name, 9)).Rows.Single().ElementId, Is.EqualTo(9), $"{name} is captured fresh.");
        Assert.That((next.Stats.Hits, next.Stats.Discarded), Is.EqualTo((0, false)));
    }

    [Test]
    public void Prune_skips_a_held_pack_and_deletes_an_unheld_old_one() {
        var held = Path.Combine(this._folder, "held");
        var free = Path.Combine(this._folder, "free");
        foreach (var folder in new[] { held, free }) {
            using (var store = new LinkedGeometryStore(folder).Open()) store.Read("a", () => Sample("a"));
            File.SetLastWriteTimeUtc(Path.Combine(folder, "geometry.pack"), DateTime.UtcNow.AddDays(-40));
        }
        using (var holder = new LinkedGeometryStore(held).Open()) {
            LinkedGeometryStore.Prune(this._folder);
            Assert.That(holder.Read("a", () => throw new AssertionException("A held pack survives Prune")).Rows.Single().ElementId, Is.EqualTo(1));
        }
        Assert.That(File.Exists(Path.Combine(held, "geometry.pack")), Is.True);
        Assert.That(Directory.Exists(free), Is.False, "The unheld old pack and its folder are gone.");
    }

    // W3 found this on 3a31f31c: with two links in one host, the second link's open found the pack held by the first's.
    [Test]
    public void Two_links_open_at_once_in_one_process_share_the_pack_and_neither_is_held() {
        Fill("a0", "b0");
        using var a = new LinkedGeometryStore(this._folder) { Lifetime = Life("A") }.Open(Fresh, Only("a0"));
        using var b = new LinkedGeometryStore(this._folder) { Lifetime = Life("B") }.Open(Fresh, Only("b0"));
        Assert.That((a.Stats.Held, b.Stats.Held), Is.EqualTo((false, false)), "Held means another process, never a sibling link");
        Assert.That(b.Read("b0", () => throw new AssertionException("b0 is served while A holds the pack")).Rows.Single().ElementId, Is.EqualTo(1));
        a.Read("a1", () => Sample("a1"));
        b.Read("b1", () => Sample("b1"));
        Assert.That(a.Read("a1", () => throw new AssertionException("A's own append")).Rows.Single().ElementId, Is.EqualTo(1));
        Assert.That(b.Read("b1", () => throw new AssertionException("B's own append")).Rows.Single().ElementId, Is.EqualTo(1));
        var misses = b.Stats.Misses;
        b.Read("a1", () => Sample("a1"));
        Assert.That(b.Stats.Misses, Is.EqualTo(misses + 1), "A's append is unchecked by B's lifetime: captured fresh");
        a.Dispose();
        Assert.That(b.Read("b0", () => throw new AssertionException("A's close leaves B's handle open")).Rows.Single().ElementId, Is.EqualTo(1));
        b.Dispose();
        using var next = new LinkedGeometryStore(this._folder).Open();
        Assert.That(next.Read("a1", () => throw new AssertionException("both links' appends were written")).Rows.Single().ElementId, Is.EqualTo(1));
        Assert.That(next.Read("b1", () => throw new AssertionException("both links' appends were written")).Rows.Single().ElementId, Is.EqualTo(1));
    }

    [Test]
    public void Interleaved_scene_links_reuse_their_geometry_in_their_own_frames_after_reopen() {
        double[] Frame(double x) => [x, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1];
        LinkedGeometryStore Link(string lifetime, double x) =>
            new(this._folder) { Lifetime = Life(lifetime), Frame = Frame(x) };

        (LinkedGeometryStore.Geometry Arch, LinkedGeometryStore.Geometry Structure) Capture(string open, bool warm) {
            using var arch = Link($"arch-{open}", 10).Open(Fresh, Only("arch"));
            using var structure = Link($"structure-{open}", 30).Open(Fresh, Only("structure"));
            LinkedGeometryStore.Geometry Read(LinkedGeometryStore link, string key) =>
                link.Read(key, () => warm ? throw new AssertionException($"Unexpected recapture of {key}") : Sample(key));
            var a = Read(arch, "arch");
            var b = Read(structure, "structure");
            Assert.That((arch.Stats.Held, structure.Stats.Held), Is.EqualTo((false, false)));
            Assert.That((arch.Stats.Hits, structure.Stats.Hits), Is.EqualTo(warm ? (1, 1) : (0, 0)));
            return (a, b);
        }

        var cold = Capture("first", false);
        var warm = Capture("restart", true);
        Assert.That(warm.Arch.Triangles, Is.EqualTo(cold.Arch.Triangles));
        Assert.That(warm.Structure.Triangles, Is.EqualTo(cold.Structure.Triangles));
        Assert.That(warm.Arch.Rows, Is.EqualTo(cold.Arch.Rows));
        Assert.That(warm.Structure.Rows, Is.EqualTo(cold.Structure.Rows));
        Assert.That((warm.Arch.Triangles[0].A.X, warm.Structure.Triangles[0].A.X), Is.EqualTo((10f, 30f)));
    }

    [Test]
    public void A_discard_by_one_sharer_leaves_the_other_serving_nothing_it_witnessed_before() {
        Fill("a", "b", "c", "d");
        using var a = new LinkedGeometryStore(this._folder) { Lifetime = Life("A") }.Open(Fresh, Only("a", "b", "c", "d"));
        Assert.That(a.Read("b", () => throw new AssertionException("witnessed")).Rows.Single().ElementId, Is.EqualTo(1));
        // B's tripwire finds a record that differs from its element and discards in place; A's witness belongs to the old generation.
        using (var b = new LinkedGeometryStore(this._folder) { Lifetime = Life("B") }.Open(n => Sample(n, 9), Only("a"))) Assert.That(b.Stats.Discarded, Is.True);
        Assert.That(a.Read("b", () => Sample("b", 2)).Rows.Single().ElementId, Is.EqualTo(2), "nothing is served from a discarded generation");
    }

    // The Codex review of a53156e5 found these three: a repair kept the generation, so trust in truncated offsets survived their refill.
    [Test]
    public void A_torn_tail_cut_from_a_sampled_record_invalidates_trust_in_its_offsets() {
        Fill("a", "b", "c", "d");
        using (var l = new LinkedGeometryStore(this._folder) { Lifetime = Life("L") }.Open(Fresh)) Assert.That(l.Stats.Sampled, Is.EqualTo(4));
        using (var file = new FileStream(this.Pack, FileMode.Open, FileAccess.Write)) file.SetLength(file.Length - 1); // d cut short
        RefillAndAssertLSeesNoStaleX();
    }

    [Test]
    public void A_torn_tail_cut_from_an_own_append_invalidates_its_ownership() {
        Fill("a", "b", "c", "d");
        using (var l = new LinkedGeometryStore(this._folder) { Lifetime = Life("L") }.Open(Fresh)) l.Read("y", () => Sample("y"));
        using (var file = new FileStream(this.Pack, FileMode.Open, FileAccess.Write)) file.SetLength(file.Length - 1); // L's own y cut short
        RefillAndAssertLSeesNoStaleX();
    }

    [Test]
    public void A_corrupted_length_read_as_a_torn_tail_invalidates_trust_in_the_records_it_hides() {
        Fill("a", "b", "c", "d");
        using (var l = new LinkedGeometryStore(this._folder) { Lifetime = Life("L") }.Open(Fresh)) Assert.That(l.Stats.Sampled, Is.EqualTo(4));
        var bytes = File.ReadAllBytes(this.Pack);
        BitConverter.GetBytes(1_000_000).CopyTo(bytes, Records(bytes)[1] + 32); // b's length: possible, but past the end
        File.WriteAllBytes(this.Pack, bytes);
        RefillAndAssertLSeesNoStaleX();
    }

    /// <summary>Another lifetime opens (repairing the tail) and writes x into the freed offsets; x is stale for L (its element is now 2).</summary>
    private void RefillAndAssertLSeesNoStaleX() {
        using (var m = new LinkedGeometryStore(this._folder) { Lifetime = Life("M") }.Open()) m.Read("x", () => Sample("x"));
        using var again = new LinkedGeometryStore(this._folder) { Lifetime = Life("L") }.Open(n => Sample(n, 2));
        Assert.That(again.Read("x", () => Sample("x", 2)).Rows.Single().ElementId, Is.EqualTo(2), "a refilled offset is never served on old trust");
    }

    // The Codex review of e62cf27c found these four; each failed before its fix.
    [Test]
    public void A_record_whose_address_and_worksets_outgrow_a_small_prefix_is_still_sampled() {
        // 80 four-digit workset ids and a DWG-sized address: past the 512-byte prefix the old reader skipped.
        var worksets = string.Join(",", Enumerable.Range(1000, 80));
        var x = "x-" + new string('d', 300);
        foreach (var name in new[] { "a", "b", "c", x })
            using (var fill = new LinkedGeometryStore(this._folder) { Worksets = worksets }.Open()) fill.Read(name, () => Sample(name));
        // x is stale: the element is now 2. Every record must be eligible for the sample, so a pass never authorizes an unread one.
        using var reader = new LinkedGeometryStore(this._folder) { Worksets = worksets, Lifetime = Life("L") }.Open(n => n == x ? Sample(x, 2) : Sample(n));
        Assert.That(reader.Read(x, () => Sample(x, 2)).Rows.Single().ElementId, Is.EqualTo(2), "the stale long record is never served");
    }

    [Test]
    public void A_record_whose_declared_address_length_is_impossible_discards_the_pack() {
        Fill("a", "b", "c", "d");
        var bytes = File.ReadAllBytes(this.Pack);
        var at = Records(bytes)[0] + 32 + 4 + 32 + 4; // past key, length, checksum and the payload's schema: the address length
        bytes[at] = 0xFF; bytes[at + 1] = 0xFF; bytes[at + 2] = 0xFF; bytes[at + 3] = 0x7F; // 7-bit length far past the cap
        File.WriteAllBytes(this.Pack, bytes);
        using var store = new LinkedGeometryStore(this._folder) { Lifetime = Life("L") }.Open(Fresh);
        Assert.That(store.Stats.Discarded, Is.True, "an unreadable address is a corrupt pack, not an ineligible record");
    }

    [Test]
    public void A_failed_capture_is_never_stored_so_the_next_read_retries_it() {
        using (var first = new LinkedGeometryStore(this._folder).Open()) first.Read("x", () => FailedSample("x"));
        using var next = new LinkedGeometryStore(this._folder).Open();
        Assert.That(next.Read("x", () => Sample("x")).Acquisition.Outcome, Is.EqualTo(AcquisitionOutcome.Acquired), "a transient failure is retried");
    }

    [Test]
    public void The_last_close_touches_the_pack_before_a_prune_can_open_it() {
        var folder = Path.Combine(this._folder, "link", "pack");
        var pack = Path.Combine(folder, "geometry.pack");
        using (var fill = new LinkedGeometryStore(folder).Open()) fill.Read("a", () => Sample("a"));
        File.SetLastWriteTimeUtc(pack, DateTime.UtcNow.AddDays(-40));
        // A Prune that wins the handle the instant the reader releases it.
        LinkedGeometryStore.Released = _ => LinkedGeometryStore.Prune(this._folder);
        try {
            using var reader = new LinkedGeometryStore(folder).Open();
            reader.Read("a", () => throw new AssertionException("served"));
        } finally { LinkedGeometryStore.Released = null; }
        Assert.That(File.Exists(pack), Is.True, "a pack read just now is not pruned as 30 days unused");
    }

    [Test]
    public void A_reader_whose_pack_was_discarded_and_refilled_by_another_link_serves_none_of_the_refill() {
        Fill("a", "b", "c", "d");
        using var a = new LinkedGeometryStore(this._folder) { Lifetime = Life("A") }.Open(Fresh);
        Assert.That(a.Read("b", () => throw new AssertionException("witnessed")).Rows.Single().ElementId, Is.EqualTo(1));
        using (var b = new LinkedGeometryStore(this._folder) { Lifetime = Life("B") }.Open(n => Sample(n, 9))) Assert.That(b.Stats.Discarded, Is.True);
        // Another link refills the low offsets A's old witness covered; x is stale for A (its element is now 2).
        using (var c = new LinkedGeometryStore(this._folder) { Lifetime = Life("C") }.Open()) c.Read("x", () => Sample("x"));
        Assert.That(a.Read("x", () => Sample("x", 2)).Rows.Single().ElementId, Is.EqualTo(2), "a discarded generation's witness covers nothing");
    }

    // The Codex review of 7216f3e8 found these two (a stale record served as 1 where the element is 2); each failed before its fix.
    [Test]
    public void A_pass_trusts_only_the_pack_its_sample_drew_from_never_a_box_scoped_subset() {
        Fill("a", "b", "c", "x");
        // x is stale: the element is now 2. A box that never touches x used to sample only its own records and pass the whole pack.
        using var reader = new LinkedGeometryStore(this._folder) { Lifetime = Life("L") }.Open(n => n == "x" ? Sample("x", 2) : Sample(n));
        Assert.That(reader.Read("x", () => Sample("x", 2)).Rows.Single().ElementId, Is.EqualTo(2), "the stale x is never served");
        Assert.That((reader.Stats.Mismatched, reader.Stats.Discarded), Is.EqualTo((1, true)));
    }

    [Test]
    public void A_rolled_back_append_never_authorizes_its_offset_for_the_next_record_written_there() {
        LinkedGeometryStore.AppendFault = () => throw new IOException("disk full");
        try {
            using var a = new LinkedGeometryStore(this._folder) { Lifetime = Life("A") }.Open(Fresh);
            a.Read("x", () => Sample("x"));
            Assert.That(a.Stats.Appended, Is.Zero);
        } finally { LinkedGeometryStore.AppendFault = null; }
        // Another lifetime writes x at the rolled-back offset; A's lifetime has never checked it.
        using (var b = new LinkedGeometryStore(this._folder) { Lifetime = Life("B") }.Open()) b.Read("x", () => Sample("x"));
        using var again = new LinkedGeometryStore(this._folder) { Lifetime = Life("A") }.Open(n => Sample(n, 2));
        Assert.That(again.Read("x", () => Sample("x", 2)).Rows.Single().ElementId, Is.EqualTo(2), "stale x served as A's own append");
    }

    // The review of 5e1071a8 found these three; each failed before its fix.
    [Test]
    public void Workset_mismatched_planned_records_never_starve_the_sample_into_serving_a_stale_record() {
        var served = 0;
        for (var trial = 0; trial < 20; trial++) {
            var f = Path.Combine(this._folder, $"t{trial}");
            var names = Enumerable.Range(0, 30).Select(i => $"r{i}").ToList();
            using (var p1 = new LinkedGeometryStore(f) { Worksets = "1,2" }.Open()) foreach (var n in names) p1.Read(n, () => Sample(n));
            using (var p2 = new LinkedGeometryStore(f) { Worksets = "1" }.Open()) p2.Read("x", () => Sample("x", 1));
            // The element's current geometry is id 2: the stored x is stale; only the tripwire can catch it.
            using var reader = new LinkedGeometryStore(f) { Worksets = "1", Lifetime = Life(Guid.NewGuid().ToString("N")) }
                .Open(n => Sample(n, 2), Only(names.Append("x").ToArray()));
            if (!reader.Stats.Discarded && reader.Read("x", () => Sample("x", 2)).Rows.Single().ElementId == 1) served++;
        }
        Assert.That(served, Is.Zero, $"stale x served unchecked in {served}/20 trials");
    }

    [Test]
    public void Prune_never_deletes_the_shared_link_pack_for_a_newer_host_pack() {
        var link = Path.Combine(this._folder, "link", "geometry.pack");
        var host = Path.Combine(this._folder, "host", "geometry.pack");
        Directory.CreateDirectory(Path.GetDirectoryName(link)!); Directory.CreateDirectory(Path.GetDirectoryName(host)!);
        using (var s = File.Create(link)) s.SetLength(1000L * 1024 * 1024); // a hit-only or full shared pack: no recent write
        File.SetLastWriteTimeUtc(link, DateTime.UtcNow.AddHours(-1));
        using (var s = File.Create(host)) s.SetLength(40L * 1024 * 1024); // one process's never-reused host pack
        LinkedGeometryStore.Prune(this._folder);
        Assert.That(File.Exists(link), Is.True, "the whole shared link cache was deleted by one host pack");
    }

    [Test]
    public void Two_links_alternating_on_the_shared_pack_never_resample_their_own_appends() {
        using (var fill = new LinkedGeometryStore(this._folder).Open()) foreach (var n in new[] { "a0", "b0" }) fill.Read(n, () => Sample(n));
        using (var a = new LinkedGeometryStore(this._folder) { Lifetime = Life("A") }.Open(Fresh, Only("a0"))) a.Read("a1", () => Sample("a1"));
        using (var b = new LinkedGeometryStore(this._folder) { Lifetime = Life("B") }.Open(Fresh, Only("b0"))) b.Read("b1", () => Sample("b1"));
        using (var a = new LinkedGeometryStore(this._folder) { Lifetime = Life("A") }.Open(Fresh, Only("a1"))) a.Read("a2", () => Sample("a2"));
        using var again = new LinkedGeometryStore(this._folder) { Lifetime = Life("A") }.Open(Fresh, Only("a2"));
        Assert.That(again.Stats.Sampled, Is.Zero, "link A's own fresh append is re-sampled inline");
        Assert.That(again.Read("a2", () => throw new AssertionException("A's own append is served")).Rows.Single().ElementId, Is.EqualTo(1));
    }

    [Test]
    public void Every_open_touches_its_pack_so_a_hit_only_link_pack_stays_recent() {
        var folder = Path.Combine(this._folder, "link", "pack");
        var pack = Path.Combine(folder, "geometry.pack");
        using (var fill = new LinkedGeometryStore(folder).Open()) fill.Read("a", () => Sample("a"));
        File.SetLastWriteTimeUtc(pack, DateTime.UtcNow.AddDays(-40));
        using (var hit = new LinkedGeometryStore(folder).Open())
            hit.Read("a", () => throw new AssertionException("served"));
        Assert.That(File.GetLastWriteTimeUtc(pack), Is.GreaterThan(DateTime.UtcNow.AddMinutes(-5)));
        LinkedGeometryStore.Prune(this._folder);
        Assert.That(File.Exists(pack), Is.True, "a pack used today is not pruned as 30 days unused");
    }

    [Test]
    public void An_impossible_middle_record_length_discards_the_whole_pack() {
        Fill("a", "b", "c");
        var bytes = File.ReadAllBytes(this.Pack);
        var second = Records(bytes)[1];
        BitConverter.GetBytes(0).CopyTo(bytes, second + 32);
        File.WriteAllBytes(this.Pack, bytes);
        using var store = new LinkedGeometryStore(this._folder).Open();
        Assert.That(store.Stats.Discarded, Is.True, "A corrupt length is an anomaly, not a torn append.");
        Assert.That(store.Read("a", () => Sample("a", 9)).Rows.Single().ElementId, Is.EqualTo(9), "The prefix is not served.");
    }

    [Test]
    public void A_final_record_that_runs_past_the_end_is_a_torn_append() {
        Fill("a", "b");
        using (var file = new FileStream(this.Pack, FileMode.Open, FileAccess.Write)) file.SetLength(file.Length - 1);
        using (var store = new LinkedGeometryStore(this._folder).Open()) {
            Assert.That(store.Stats.Discarded, Is.False);
            Assert.That(store.Read("a", () => throw new AssertionException("The complete prefix is served")).Rows.Single().ElementId, Is.EqualTo(1));
            store.Read("c", () => Sample("c")); // appended where the torn b was cut off
        }
        // Past the repaired tail: the refill is whole only if the torn bytes were cut, not left in front of it.
        using var next = new LinkedGeometryStore(this._folder).Open();
        Assert.That(next.Stats.Discarded, Is.False);
        Assert.That(next.Read("c", () => throw new AssertionException("The refill after the repaired tail is served")).Rows.Single().ElementId, Is.EqualTo(1));
    }

    [Test]
    public void A_full_pack_keeps_serving_what_it_holds_on_every_run() {
        Fill("cached");
        using (var stream = new FileStream(this.Pack, FileMode.Append, FileAccess.Write))
        using (var writer = new BinaryWriter(stream))
            for (var i = 0; i < LinkedGeometryStore.MaxIndexEntries - 1; i++) {
                var key = new byte[32];
                BitConverter.GetBytes(i).CopyTo(key, 0);
                writer.Write(key); writer.Write(1); writer.Write(new byte[32]); writer.Write((byte)0);
            }
        for (var run = 0; run < 2; run++) {
            using var store = new LinkedGeometryStore(this._folder).Open();
            Assert.That(store.Read("over-the-cap", () => Sample("over-the-cap", 2)).Rows.Single().ElementId, Is.EqualTo(2));
            Assert.That(store.Read("cached", () => throw new AssertionException($"Run {run}: a full pack serves what it holds")).Rows.Single().ElementId, Is.EqualTo(1));
            Assert.That((store.Stats.Full, store.Stats.Discarded, store.Stats.Appended), Is.EqualTo((true, false, 0)));
        }
    }

    [Test]
    public void A_pack_whose_sample_is_all_dead_serves_nothing_unchecked_and_is_not_retired() {
        Fill("a", "b", "c");
        using (var store = new LinkedGeometryStore(this._folder).Open(_ => null)) {
            Assert.That((store.Stats.Dead, store.Stats.Discarded), Is.EqualTo((3, false)));
            Assert.That(store.Read("a", () => Sample("a", 2)).Rows.Single().ElementId, Is.EqualTo(2), "an unwitnessed record is captured fresh");
        }
        using (var store = new LinkedGeometryStore(this._folder).Open()) Assert.That(store.Stats.Discarded, Is.False);
        Assert.That(typeof(GeometryReuse).GetProperty("Retired"), Is.Null);
    }

    [Test]
    public void A_rejection_whose_truncation_fails_is_still_never_served() {
        Fill("a", "b", "c", "d");
        var lifetime = Guid.NewGuid().ToString("N");
        using (var first = new LinkedGeometryStore(this._folder) { Lifetime = Life(lifetime) }.Open(Fresh)) Assert.That(first.Stats.Sampled, Is.EqualTo(4));
        Corrupt("a");
        using (var file = new FileStream(this.Pack, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
        using (var map = System.IO.MemoryMappedFiles.MemoryMappedFile.CreateFromFile(file, null, 0, System.IO.MemoryMappedFiles.MemoryMappedFileAccess.Read,
                   HandleInheritability.None, true))
        using (map.CreateViewAccessor(0, 0, System.IO.MemoryMappedFiles.MemoryMappedFileAccess.Read)) {
            file.Dispose(); // only the section remains, so an unshared open succeeds and its truncation is refused
            using (var rejecting = new LinkedGeometryStore(this._folder).Open(Fresh, Only("a")))
                Assert.That((rejecting.Stats.Mismatched, rejecting.Stats.Discarded), Is.EqualTo((1, true)));
            Assert.That(new FileInfo(this.Pack).Length, Is.GreaterThan(25), "The map refused the truncation.");
        }
        using var later = new LinkedGeometryStore(this._folder) { Lifetime = Life(lifetime) }.Open(Fresh);
        Assert.That(later.Read("a", () => Sample("a", 9)).Rows.Single().ElementId, Is.EqualTo(9), "The rejected record is not served on the old witness.");
        Assert.That(later.Stats.Hits, Is.Zero);
    }

    [Test]
    public void An_all_dead_tripwire_pass_covers_no_later_record() {
        Fill("a", "b", "c");
        var lifetime = Guid.NewGuid().ToString("N");
        using (var dead = new LinkedGeometryStore(this._folder) { Lifetime = Life(lifetime) }.Open(_ => null)) Assert.That(dead.Stats.Dead, Is.EqualTo(3));
        Fill("d"); // another owner appends under the same nonce
        using var reopened = new LinkedGeometryStore(this._folder) { Lifetime = Life(lifetime) }.Open(name => name == "d" ? Sample("d", 2) : null, Only("d"));
        Assert.That((reopened.Stats.Mismatched, reopened.Stats.Discarded), Is.EqualTo((1, true)), "The appended record was sampled.");
        Assert.That(reopened.Read("d", () => Sample("d", 2)).Rows.Single().ElementId, Is.EqualTo(2));
    }

    [Test]
    public void A_witness_covers_only_the_records_it_saw() {
        Fill("a", "b", "c");
        var lifetime = Guid.NewGuid().ToString("N");
        using (var first = new LinkedGeometryStore(this._folder) { Lifetime = Life(lifetime) }.Open(Fresh)) {
            Assert.That(first.Stats.Sampled, Is.EqualTo(3));
            first.Read("own", () => Sample("own"));
        }
        using (var again = new LinkedGeometryStore(this._folder) { Lifetime = Life(lifetime) }.Open(Fresh))
            Assert.That(again.Stats.Sampled, Is.Zero, "The witness's own appends are covered.");
        Fill("d"); // another owner appends under the same nonce
        using var grown = new LinkedGeometryStore(this._folder) { Lifetime = Life(lifetime) }.Open(name => name == "d" ? Sample("d", 2) : Fresh(name));
        Assert.That((grown.Stats.Sampled, grown.Stats.Mismatched, grown.Stats.Discarded), Is.EqualTo((1, 1, true)), "Only the record past the witness is sampled.");
        Assert.That(grown.Read("d", () => Sample("d", 2)).Rows.Single().ElementId, Is.EqualTo(2));
    }

    [Test]
    public void A_record_from_another_link_and_placement_is_served_placed_by_the_reader() {
        // A link frame rotated 90 degrees about Z and moved to (10, 20, 0): origin, basis X, Y, Z.
        double[] frame = [10, 20, 0, 0, 1, 0, -1, 0, 0, 0, 0, 1];
        var text = LinkedGeometryStore.Address("u", Guid.NewGuid(), false);
        using (var first = new LinkedGeometryStore(this._folder) { Lifetime = Life("open-1") }.Open(Fresh)) first.Read(text, () => Sample(text));
        using var other = new LinkedGeometryStore(this._folder) { Lifetime = Life("open-2"), Frame = frame }.Open(Fresh);
        var served = other.Read(text, () => throw new AssertionException("Another link's record is reused"));
        Assert.That(other.Stats.Hits, Is.EqualTo(1));
        Assert.That(served.Triangles.Single(), Is.EqualTo(new Tri { A = new Vector3(10, 20, 0), B = new Vector3(10, 22, 0), C = new Vector3(8, 20, 0) }));
        Assert.That(served.Rows.Single().Box, Is.EqualTo(new Aabb(8, 20, 0, 10, 22, 0)), "The row box is re-derived from the placed triangles.");
        var captured = other.Read("fresh", () => Sample("fresh"));
        Assert.That(captured.Triangles, Is.EqualTo(served.Triangles), "A miss is placed by the same law as a hit.");
    }

    [Test]
    public void A_record_captured_under_other_open_worksets_is_not_served() {
        using (var closed = new LinkedGeometryStore(this._folder) { Worksets = "1,2" }.Open()) closed.Read("a", () => Sample("a"));
        using (var open = new LinkedGeometryStore(this._folder) { Worksets = "1" }.Open(Fresh)) {
            Assert.That((open.Stats.Sampled, open.Stats.Dead, open.Stats.Discarded), Is.EqualTo((0, 0, false)), "The tripwire samples only records this reader could be served.");
            Assert.That(open.Read("a", () => Sample("a", 2)).Rows.Single().ElementId, Is.EqualTo(2));
            Assert.That((open.Stats.Hits, open.Stats.Misses), Is.EqualTo((0, 1)));
        }
        using var again = new LinkedGeometryStore(this._folder) { Worksets = "1" }.Open();
        Assert.That(again.Read("a", () => throw new AssertionException("The recapture replaced it")).Rows.Single().ElementId, Is.EqualTo(2));
    }

    [Test]
    public void A_changed_version_guid_misses() {
        var before = LinkedGeometryStore.Address("u", Guid.NewGuid(), false);
        var after = LinkedGeometryStore.Address("u", Guid.NewGuid(), false);
        using (var store = new LinkedGeometryStore(this._folder).Open()) store.Read(before, () => Sample(before));
        using var next = new LinkedGeometryStore(this._folder).Open();
        Assert.That(next.Read(after, () => Sample(after, 2)).Rows.Single().ElementId, Is.EqualTo(2));
        Assert.That((next.Stats.Hits, next.Stats.Misses), Is.EqualTo((0, 1)));
        Assert.That(LinkedGeometryStore.Address("u", Guid.Empty, true), Does.EndWith("|curves"), "Curves and meshes are separate records.");
    }

    [Test]
    public void The_tripwire_samples_only_records_live_in_this_link() {
        Fill(Enumerable.Range(0, 30).Select(i => $"r{i}").ToArray());
        var seen = new List<string>();
        using var store = new LinkedGeometryStore(this._folder).Open(name => { seen.Add(name); return Fresh(name); }, Only("r3", "r7"));
        Assert.That(seen, Is.EquivalentTo(new[] { "r3", "r7" }), "Records of other links are never sampled.");
    }

    [Test]
    public void An_idle_pass_witnesses_the_pack_so_the_first_request_pays_no_tripwire() {
        Fill(Enumerable.Range(0, 30).Select(i => $"r{i}").ToArray());
        var lifetime = Guid.NewGuid().ToString("N");
        var idle = new LinkedGeometryStore(this._folder) { Lifetime = Life(lifetime) };
        // Partition.Prewitness: the same spot check a box runs, over the records this link holds (here r1..r5).
        using (idle.Open(Fresh, Only("r1", "r2", "r3", "r4", "r5"))) Assert.That(idle.Stats.Sampled, Is.EqualTo(4));
        using (var request = new LinkedGeometryStore(this._folder) { Lifetime = Life(lifetime) }.Open(_ => throw new AssertionException("No inline tripwire after an idle pass"), Only("r9"))) {
            Assert.That((request.Stats.Sampled, request.Stats.TripwireMilliseconds), Is.EqualTo((0, 0.0)));
            Assert.That(request.Read("r9", () => throw new AssertionException("Served")).Rows.Single().ElementId, Is.EqualTo(1));
        }
        using var unwitnessed = new LinkedGeometryStore(this._folder) { Lifetime = Life(Guid.NewGuid().ToString("N")) }.Open(Fresh, Only("r9"));
        Assert.That(unwitnessed.Stats.Sampled, Is.EqualTo(1), "With no idle pass the request runs the tripwire inline first.");
    }

    [Test]
    public void An_oversized_witness_leaves_room_for_the_requested_fresh_capture() {
        Fill("requested");
        const string lifetime = "budget-proof";
        using (var witnessed = new LinkedGeometryStore(this._folder) { Lifetime = Life(lifetime) }.Open(Fresh))
            Assert.That(witnessed.Stats.Sampled, Is.EqualTo(1));
        using (var writer = new LinkedGeometryStore(this._folder).Open())
            writer.Read("outside-crop", () => Sample("outside-crop"));

        var budget = new SceneBudget(4);
        using (var limited = new LinkedGeometryStore(this._folder) { Lifetime = Life(lifetime) }.Open(name => {
            budget.Mesh(5, 0);
            return Fresh(name);
        })) {
            var read = limited.Read("requested", () => {
                budget.Mesh(1, 0);
                return Sample("requested", 17);
            });
            Assert.That(read.Rows.Single().ElementId, Is.EqualTo(17), "The requested element gets its own fresh capture.");
            Assert.That((budget.NativeTriangles, limited.Stats.Sampled, limited.Stats.Hits, limited.Stats.Discarded),
                Is.EqualTo((6, 1, 0, false)));
        }
        using var recovered = new LinkedGeometryStore(this._folder) { Lifetime = Life(lifetime) }.Open(Fresh);
        Assert.That(recovered.Stats.Sampled, Is.EqualTo(1), "The inconclusive sample did not advance the witness.");
        Assert.That(recovered.Read("requested", () => throw new AssertionException("Expected a hit")).Rows.Single().ElementId, Is.EqualTo(1));
    }

    [Test]
    public void A_prefix_with_an_overflowing_fifth_length_byte_discards_the_pack() {
        Fill("record");
        var bytes = File.ReadAllBytes(this.Pack);
        byte[] overflow = [0x81, 0x80, 0x80, 0x80, 0x10];
        Array.Copy(overflow, 0, bytes, Records(bytes).Single() + 68 + sizeof(int), overflow.Length);
        File.WriteAllBytes(this.Pack, bytes);
        using var opened = new LinkedGeometryStore(this._folder).Open(_ => throw new AssertionException("The witness must never see this prefix"));
        Assert.That((opened.Stats.Sampled, opened.Stats.Discarded), Is.EqualTo((0, true)));
    }

    [Test]
    public void Closing_a_document_evicts_its_witnesses_and_keeps_another_documents() {
        Fill("a", "b", "c");
        var other = new LinkedGeometryStore.OpenLifetime(new DocumentKey("project:file:other-link.rvt"), new OpenFence("incarnation", "other", 0));
        using (var first = new LinkedGeometryStore(this._folder) { Lifetime = Life("open-1") }.Open(Fresh)) Assert.That(first.Stats.Sampled, Is.EqualTo(3));
        using (var kept = new LinkedGeometryStore(this._folder) { Lifetime = other }.Open(Fresh)) Assert.That(kept.Stats.Sampled, Is.EqualTo(3));
        LinkedGeometryStore.Evict(Life("open-1").Key); // the loaded link's final close
        Assert.That(LinkedGeometryStore.Witnessed.Keys.Select(pair => pair.Lifetime.Key), Has.None.EqualTo(Life("open-1").Key).And.Some.EqualTo(other.Key));
        using (var bystander = new LinkedGeometryStore(this._folder) { Lifetime = other }.Open(Fresh))
            Assert.That(bystander.Stats.Sampled, Is.Zero, "Another document's witness survives the close.");
        using var again = new LinkedGeometryStore(this._folder) { Lifetime = Life("open-1") }.Open(Fresh);
        Assert.That(again.Stats.Sampled, Is.EqualTo(3), "A closed open's witness is gone, so the same fence would sample again.");
    }

    [Test]
    public void A_reopen_under_the_same_key_finds_no_host_pack_of_the_closed_open() {
        var root = LinkedGeometryStore.RootOverride;
        LinkedGeometryStore.RootOverride = this._folder;
        try {
            var key = new DocumentKey("project:file:host.rvt");
            var first = new LinkedGeometryStore.HostPackGeneration(new(key, new OpenFence("incarnation", "open-1", 0)), 0);
            var bystander = new LinkedGeometryStore.HostPackGeneration(new(new DocumentKey("project:file:other-host.rvt"), new OpenFence("incarnation", "open-9", 0)), 0);
            var packs = new List<string>();
            foreach (var generation in new[] { first, first with { Epoch = 1 }, bystander }) {
                using var store = LinkedGeometryStore.Host(generation, "saved-version");
                store.Read("e", () => Sample("e"));
                packs.Add(store.PackPath);
            }
            Assert.That(packs.Distinct().Count(), Is.EqualTo(3));
            Assert.That(packs.All(File.Exists), Is.True);

            LinkedGeometryStore.Evict(key); // the document closes

            Assert.That(packs.Select(File.Exists), Is.EqualTo(new[] { false, false, true }), "Every pack of the closed open is deleted; another document's stays.");
            Assert.That(Directory.Exists(Path.GetDirectoryName(packs[0])), Is.False);
            var reopened = first with { Lifetime = first.Lifetime with { Fence = new OpenFence("incarnation", "open-2", 0) } };
            using var fresh = LinkedGeometryStore.Host(reopened, "saved-version");
            Assert.That(fresh.PackPath, Is.Not.EqualTo(packs[0]), "The key survives a reopen; the fence does not, so the pack address moves.");
            Assert.That(fresh.Read("e", () => Sample("e", 2)).Rows.Single().ElementId, Is.EqualTo(2), "The reopen captures fresh.");
            Assert.That(fresh.Stats.Hits, Is.Zero);
        } finally { LinkedGeometryStore.RootOverride = root; }
    }

    private static LinkedGeometryStore.OpenLifetime Life(string open) =>
        new(new DocumentKey("project:file:link.rvt"), new OpenFence("incarnation", open, 0));

    private void Fill(params string[] names) {
        using var store = new LinkedGeometryStore(this._folder).Open();
        foreach (var name in names) store.Read(name, () => Sample(name));
    }

    private static LinkedGeometryStore.Geometry? Fresh(string name) => Sample(name);
    private static Func<string, bool> Only(params string[] names) => names.Contains;

    /// <summary>Flips one vertex bit of a record and recomputes its checksum, so only the tripwire can see it.</summary>
    private void Corrupt(string name) {
        var bytes = File.ReadAllBytes(this.Pack);
        using var hash = SHA256.Create();
        var key = hash.ComputeHash(Encoding.UTF8.GetBytes(name));
        var at = Records(bytes).Single(offset => bytes.Skip(offset).Take(32).SequenceEqual(key));
        var length = BitConverter.ToInt32(bytes, at + 32);
        var body = at + 68;
        bytes[body + length - 40] ^= 1;
        var digest = hash.ComputeHash(key.Concat(BitConverter.GetBytes(length)).Concat(bytes.Skip(body).Take(length)).ToArray());
        Array.Copy(digest, 0, bytes, at + 36, 32);
        File.WriteAllBytes(this.Pack, bytes);
    }

    /// <summary>Record offsets after the header: signature, schema, identity string, generation nonce.</summary>
    private static List<int> Records(byte[] bytes) {
        using var reader = new BinaryReader(new MemoryStream(bytes), Encoding.UTF8);
        reader.ReadInt64(); reader.ReadString(); reader.ReadBytes(16);
        var offsets = new List<int>();
        for (var at = (int)reader.BaseStream.Position; at + 68 <= bytes.Length; at += 68 + BitConverter.ToInt32(bytes, at + 32)) offsets.Add(at);
        return offsets;
    }

    private static LinkedGeometryStore.Geometry FailedSample(string name) =>
        new([], [], new Acquisition(new Placement("test", null), name, AcquisitionOutcome.Failed, AcquisitionReason.GeometryRead));
    private static LinkedGeometryStore.Geometry Sample(string name, long id = 1) => new([
        new PrimRow(0, id, name, "Generic Models", PrimKind.Solid, new Aabb(0, 0, 0, 2, 2, 0), 1)
    ], [new Tri { A = Vector3.Zero, B = new Vector3(2, 0, 0), C = new Vector3(0, 2, 0), Prim = 0 }],
        new Acquisition(new Placement("test", null), name, AcquisitionOutcome.Acquired, AcquisitionReason.None));
}
