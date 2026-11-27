using System.Numerics;
using System.Security.Cryptography;
using System.Text;
using Pe.Revit.Space;

namespace Pe.Shared.Tests.Storage;

/// <summary>The geometry pack's identity rules, without Revit: header identity, tripwire generation, rejection custody,
///     record length anomalies, and capacity.</summary>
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
        using (var first = new LinkedGeometryStore(this._folder).Open(Fresh)) Assert.That(first.Stats.Sampled, Is.EqualTo(3));
        File.Delete(this.Pack); // pruned, evicted or discarded
        Fill("a", "b", "c");
        using (var refilled = new LinkedGeometryStore(this._folder).Open(Fresh))
            Assert.That(refilled.Stats.Sampled, Is.EqualTo(3), "A new pack generation is not witnessed by the old one's pass.");
        using var again = new LinkedGeometryStore(this._folder).Open(Fresh);
        Assert.That(again.Stats.Sampled, Is.Zero, "A passed generation is witnessed once per process.");
    }

    [Test]
    public void A_rejected_pack_is_never_opened_by_the_next_reader_even_when_its_delete_is_blocked() {
        Fill("a", "b", "c", "d");
        Corrupt("a");
        // Another reader holds the pack without delete sharing, so neither a delete nor a rename can complete: the window
        // between this process letting go of the rejected pack and its removal stays open.
        using (new FileStream(this.Pack, FileMode.Open, FileAccess.Read, FileShare.ReadWrite)) {
            using (var rejecting = new LinkedGeometryStore(this._folder).Open(Fresh))
                Assert.That((rejecting.Stats.Mismatched, rejecting.Stats.Discarded), Is.EqualTo((1, true)));
            // The next process, whose tripwire sample missed the bad record, or a reader with no tripwire.
            using var next = new LinkedGeometryStore(this._folder).Open();
            Assert.That(next.Read("a", () => Sample("a", 9)).Rows.Single().ElementId, Is.EqualTo(9), "The rejected record is not served.");
        }
    }

    [Test]
    public void A_rejected_pack_leaves_its_path_and_no_tombstone() {
        Fill("a", "b");
        Corrupt("a");
        using (var rejecting = new LinkedGeometryStore(this._folder).Open(Fresh)) Assert.That(rejecting.Stats.Discarded, Is.True);
        Assert.That(Directory.GetFiles(this._folder), Is.Empty);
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
        using var store = new LinkedGeometryStore(this._folder).Open();
        Assert.That(store.Stats.Discarded, Is.False);
        Assert.That(store.Read("a", () => throw new AssertionException("The complete prefix is served")).Rows.Single().ElementId, Is.EqualTo(1));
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
    public void A_pack_whose_sample_is_mostly_dead_is_retired_without_a_notice() {
        Fill("a", "b", "c");
        using (var store = new LinkedGeometryStore(this._folder).Open(_ => null)) {
            Assert.That((store.Stats.Dead, store.Stats.Retired, store.Stats.Discarded), Is.EqualTo((3, true, false)));
            Assert.That(store.Read("a", () => Sample("a", 9)).Rows.Single().ElementId, Is.EqualTo(9));
        }
        Assert.That(File.Exists(this.Pack), Is.False);
    }

    private void Fill(params string[] names) {
        using var store = new LinkedGeometryStore(this._folder).Open();
        foreach (var name in names) store.Read(name, () => Sample(name));
    }

    private static LinkedGeometryStore.Geometry? Fresh(string name) => Sample(name);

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

    private static LinkedGeometryStore.Geometry Sample(string name, long id = 1) => new([
        new PrimRow(0, id, name, "Generic Models", PrimKind.Solid, new Aabb(0, 0, 0, 2, 2, 0), 1)
    ], [new Tri { A = Vector3.Zero, B = new Vector3(2, 0, 0), C = new Vector3(0, 2, 0), Prim = 0 }],
        new Acquisition(new Placement("test", null), name, AcquisitionOutcome.Acquired, AcquisitionReason.None));
}
