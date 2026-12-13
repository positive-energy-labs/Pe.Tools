using Pe.Revit;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;
using Manifest = Pe.Revit.Space.ElementManifestStore;
using Lifetime = Pe.Revit.Space.LinkedGeometryStore.OpenLifetime;

namespace Pe.Shared.Tests.Space;

[TestFixture]
public sealed class ElementManifestStoreTests {
    private string _root = null!;
    private string Link => Path.Combine(this._root, "link", "build");
    private string Host => Path.Combine(this._root, "host", "open");
    private string[] Files => Directory.GetFiles(this.Link, "*.pman");
    private Lifetime _open = null!;
    private static Lifetime NewOpen() => new(new(Guid.NewGuid().ToString("N")), new("process", Guid.NewGuid().ToString("N"), 1));

    [SetUp]
    public void Create() {
        this._root = Directory.CreateTempSubdirectory("pe-manifest-").FullName;
        this._open = NewOpen();
    }

    [TearDown]
    public void Delete() {
        Manifest.Evict(this._open.Key);
        DocumentClock.RecordClose(this._open.Key.Value);
        Directory.Delete(this._root, true);
    }

    private static Manifest.Entry Entry(long id) => new(id, $"uid-{id}", new Guid("b1a31e1b-0101-4123-9798-9a4c27d20198"),
        id % 2 == 0 ? new Aabb(-1, 0, 3, 4, 5, 8) : null, -2000001, "管 – Pipes",
        id % 2 == 0 ? Manifest.Traits.Allowed | Manifest.Traits.Run | Manifest.Traits.Insulation
            : Manifest.Traits.Demolished | Manifest.Traits.DirectShape | Manifest.Traits.Import);

    private Manifest Open(string version = "v1|7", string worksets = "1,3", Lifetime? lifetime = null,
        Func<long, Manifest.Entry?>? live = null, bool host = false) =>
        new(host ? this.Host : this.Link, version, worksets, lifetime ?? this._open, host, live ?? Entry);

    [Test]
    public void SealedSnapshotRoundTripsLongIdsMissingBoxesAndIncrementalReads() {
        using (var first = this.Open()) {
            first.Record(Entry(1L << 40));
            first.Record(Entry(3));
            Assert.That(Directory.Exists(this.Link), Is.False);
        }
        var path = this.Files.Single();
        var bytes = File.ReadAllBytes(path);
        Assert.That(bytes[..4], Is.EqualTo("PMAN"u8.ToArray()));
        Assert.That(bytes[^4..], Is.EqualTo("NAMP"u8.ToArray()));
        File.WriteAllBytes(path + ".tmp", bytes[..^7]);
        Manifest.Evict(this._open.Key);
        using (var second = this.Open()) {
            Assert.That(second.TryGet(1L << 40, out var large), Is.True);
            Assert.That(large, Is.EqualTo(Entry(1L << 40)));
            Assert.That(second.TryGet(3, out var missing), Is.True);
            Assert.That(missing, Is.EqualTo(Entry(3)));
            second.Record(Entry(6));
            Assert.That(File.ReadAllBytes(path), Is.EqualTo(bytes));
        }
        Manifest.Evict(this._open.Key);
        using var third = this.Open();
        Assert.That(third.TryGet(6, out _), Is.True);
        Assert.That(third.TryGet(3, out _), Is.True);
        Assert.That(this.Files, Has.Length.EqualTo(1));
        using var otherVersion = this.Open(version: "v1|8");
        using var otherWorksets = this.Open(worksets: "1");
        Assert.That(otherVersion.TryGet(3, out _), Is.False);
        Assert.That(otherWorksets.TryGet(6, out _), Is.False);
    }

    [TestCase(0)]
    [TestCase(50)]
    [TestCase(-1)]
    public void CorruptionIsRejectedBeforeUseAndTheNextReadCanRepopulate(int offset) {
        using (var seed = this.Open()) seed.Record(Entry(2));
        var path = this.Files.Single();
        var bytes = File.ReadAllBytes(path);
        bytes[offset < 0 ? bytes.Length + offset : offset] ^= 1;
        File.WriteAllBytes(path, bytes);
        Manifest.Evict(this._open.Key);
        using (var damaged = this.Open()) {
            Assert.That(damaged.TryGet(2, out _), Is.False);
            Assert.That(File.Exists(path), Is.False);
            damaged.Record(Entry(4));
        }
        using var recovered = this.Open();
        Assert.That(recovered.TryGet(4, out _), Is.True);
        Assert.That(recovered.TryGet(2, out _), Is.False);
    }

    [Test]
    public void OneBoundedDistinctSamplePerFileAndOpenAndOneMismatchRefusesEverything() {
        var probes = new List<long>();
        Manifest.Entry Probe(long id) {
            probes.Add(id);
            return Entry(id);
        }
        using (var seed = this.Open(live: Probe))
            for (var i = 1; i <= 10_000; i++) seed.Record(Entry(i));
        Assert.That(probes.Count, Is.InRange(4, 16));
        Assert.That(probes.Distinct().Count(), Is.EqualTo(probes.Count));
        probes.Clear();
        using (var again = this.Open(live: Probe)) Assert.That(again.TryGet(9001, out _), Is.True);
        Assert.That(probes, Is.Empty);
        var next = NewOpen();
        using (var reopened = this.Open(lifetime: next, live: Probe)) Assert.That(reopened.TryGet(5, out _), Is.True);
        Assert.That(probes.Count, Is.InRange(4, 16));
        probes.Clear();
        using (var repeated = this.Open(lifetime: next, live: Probe)) Assert.That(repeated.TryGet(9, out _), Is.True);
        Assert.That(probes, Is.Empty);
        using var bad = this.Open(lifetime: NewOpen(), live: id => Probe(id) with { UniqueId = "different" });
        Assert.That(probes.Count, Is.EqualTo(1));
        Assert.That(bad.TryGet(9, out _), Is.False);
        Assert.That(this.Files, Is.Empty);
    }

    [Test]
    public void WitnessChecksVersionClassificationAndBoundsInSourceFeet() {
        var entry = Entry(2);
        Assert.That(entry.Matches(entry with { VersionGuid = Guid.NewGuid() }), Is.False);
        Assert.That(entry.Matches(entry with { Flags = entry.Flags ^ Manifest.Traits.Allowed }), Is.False);
        Assert.That(entry.Matches(entry with { Flags = entry.Flags ^ Manifest.Traits.Demolished }), Is.False);
        Assert.That(entry.Matches(entry with { LocalBox = null }), Is.False);
        var box = entry.LocalBox!.Value;
        Assert.That(entry.Matches(entry with { LocalBox = box with { MaxZ = 8.00009 } }), Is.True);
        Assert.That(entry.Matches(entry with { LocalBox = box with { MinY = 0.00011 } }), Is.False);
        Assert.That(entry.HostBox([10, 20, 30, 0, -1, 0, -1, 0, 0, 0, 0, 1]), Is.EqualTo(new Aabb(5, 16, 33, 10, 21, 38)));
    }

    [Test]
    public void HostReadsAndPublicationsRefuseDirtyIdsUncertaintyNewSavesAndOtherOpens() {
        var key = this._open.Key.Value;
        using (var seed = this.Open(host: true)) {
            seed.Record(Entry(2));
            seed.Record(Entry(4));
        }
        DocumentClock.RecordChange(key, [2, 6]);
        using (var tracked = this.Open(host: true)) {
            Assert.That(tracked.TryGet(2, out _), Is.False);
            Assert.That(tracked.TryGet(4, out _), Is.True);
            tracked.Record(Entry(6));
            tracked.Record(Entry(8));
        }
        using (var other = this.Open(host: true, lifetime: NewOpen())) Assert.That(other.TryGet(4, out _), Is.False);
        DocumentClock.RecordClose(key);
        Manifest.Evict(this._open.Key);
        using (var saved = this.Open(host: true)) {
            Assert.That(saved.TryGet(6, out _), Is.False);
            Assert.That(saved.TryGet(8, out _), Is.True);
        }
        DocumentClock.RecordChange(key, []);
        using (var uncertain = this.Open(host: true)) {
            Assert.That(uncertain.TryGet(4, out _), Is.False);
            uncertain.Record(Entry(10));
        }
        DocumentClock.RecordSave(key);
        using var afterSave = this.Open(host: true);
        Assert.That(afterSave.TryGet(4, out _), Is.False);
        Assert.That(afterSave.TryGet(10, out _), Is.False);
    }

    [Test]
    public void AgeAndByteLimitsEvictResidentManifestsIndependentlyOfHostFiles() {
        using (var seed = this.Open()) seed.Record(Entry(2));
        var old = this.Files.Single();
        File.SetLastWriteTimeUtc(old, DateTime.UtcNow.AddDays(-2));
        using (var newer = this.Open(version: "new")) newer.Record(Entry(4));
        using (var host = this.Open(host: true)) host.Record(Entry(6));
        var recent = this.Files.Single(p => p != old);
        Manifest.Prune(this._root, linkBytes: new FileInfo(recent).Length);
        Assert.That(this.Files, Is.EquivalentTo(new[] { recent }));
        using (var evicted = this.Open()) Assert.That(evicted.TryGet(2, out _), Is.False);
        File.SetLastWriteTimeUtc(recent, DateTime.UtcNow.AddDays(-31));
        Manifest.Prune(this._root);
        Assert.That(this.Files, Is.Empty);
        using var saved = this.Open(host: true);
        Assert.That(saved.TryGet(6, out _), Is.True);
    }

    [Test]
    public void AddressOnlyReadsRequireAWitnessAndStampTheCurrentId() {
        var address = LinkedGeometryStore.Address("uid", Entry(2).VersionGuid, false);
        var value = new LinkedGeometryStore.Geometry([
            new PrimRow(0, 2, "uid", "Walls", PrimKind.Solid, new Aabb(0, 0, 0, 1, 1, 0), 1)
        ], [new Tri { B = System.Numerics.Vector3.UnitX, C = System.Numerics.Vector3.UnitY }],
            new Acquisition(new Placement("host", "link"), "uid", AcquisitionOutcome.Acquired, AcquisitionReason.None));
        using (var writer = new LinkedGeometryStore(this.Link).Open()) writer.Read(address, () => value, 2);
        using (var rejected = new LinkedGeometryStore(this.Link).Open(_ => null, _ => false))
            Assert.That(rejected.TryReadCached(address, 42, out _), Is.False);
        using var reader = new LinkedGeometryStore(this.Link) { Lifetime = this._open }.Open(_ => value);
        Assert.That(reader.MayHaveCached(address), Is.True);
        Assert.That(reader.TryReadCached(address, 42, out var hit), Is.True);
        Assert.That(hit.Rows.Single().ElementId, Is.EqualTo(42));
        Assert.That(reader.Stats.Hits, Is.EqualTo(1));
        LinkedGeometryStore.ResetIndexForTests(this.Link);
    }

    [Test]
    public void CrossProcessMtimeTouchPreservesResidentWitnessWithoutReprobing() {
        var entry = Entry(11);
        using (var writer = this.Open(live: _ => entry)) writer.Record(entry);
        var path = this.Files.Single();
        // Simulate another process touching mtime on the unchanged .pman file.
        File.SetLastWriteTimeUtc(path, DateTime.UtcNow.AddMinutes(5));
        var probes = 0;
        using var reader = this.Open(live: _ => { probes++; return entry; });
        Assert.That(reader.TryGet(11, out var hit), Is.True);
        Assert.That(hit, Is.EqualTo(entry));
        Assert.That(probes, Is.Zero, "Cross-process mtime touch on identical digest must keep resident witness with zero live probes (B016).");
    }

    [Test]
    public void PruneSkipsLockedManifestAndSweepsStaleTemporaryFiles() {
        var e1 = Entry(21);
        var e2 = Entry(22);
        using (var w1 = new Manifest(this.Link, "v1|1", "1", this._open, false, _ => e1)) w1.Record(e1);
        using (var w2 = new Manifest(this.Link, "v2|1", "1", this._open, false, _ => e2)) w2.Record(e2);
        var files = this.Files.OrderBy(p => p).ToArray();
        Assert.That(files, Has.Length.EqualTo(2));
        var locked = files[0];
        var other = files[1];
        File.SetLastWriteTimeUtc(locked, DateTime.UtcNow.AddDays(-40));
        File.SetLastWriteTimeUtc(other, DateTime.UtcNow.AddDays(-35));

        var staleTmp = Path.Combine(this.Link, "abandoned.pman.tmp");
        var freshTmp = Path.Combine(this.Link, "active.pman.tmp");
        File.WriteAllBytes(staleTmp, [1, 2, 3]);
        File.WriteAllBytes(freshTmp, [4, 5, 6]);
        File.SetLastWriteTimeUtc(staleTmp, DateTime.UtcNow.AddHours(-2));

        // Hold an exclusive lock (FileShare.None) on the oldest manifest so Delete throws IOException.
        using (var hold = new FileStream(locked, FileMode.Open, FileAccess.Read, FileShare.None)) {
            Manifest.Prune(this._root, linkBytes: 0, hostBytes: 0);
        }

        Assert.That(File.Exists(locked), Is.True, "Locked manifest could not be deleted.");
        Assert.That(File.Exists(other), Is.False, "Locked oldest manifest must not abort pruning of subsequent manifests (B019).");
        Assert.That(File.Exists(staleTmp), Is.False, "Orphaned >1h *.pman.tmp must be swept (B019).");
        Assert.That(File.Exists(freshTmp), Is.True, "Active recent *.pman.tmp must be preserved.");
    }
}
