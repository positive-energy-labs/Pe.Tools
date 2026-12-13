using System.Numerics;
using System.Security.Cryptography;
using System.Text;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;
using Store = Pe.Revit.Space.LinkedGeometryStore;

namespace Pe.Shared.Tests.Space;

[TestFixture]
public sealed class ImmutableGeometryStoreTests {
    private string _root = null!;
    private string Link => Path.Combine(this._root, "link", "build");
    private string Host => Path.Combine(this._root, "host", "open");
    private string[] Segments => Directory.GetFiles(this.Link, "*.pseg");

    [SetUp]
    public void Create() => this._root = Directory.CreateTempSubdirectory("pe-segments-").FullName;

    [TearDown]
    public void Delete() {
        Store.ResetIndexForTests(this.Link);
        Store.ResetIndexForTests(this.Host);
        Directory.Delete(this._root, true);
    }

    private static Store.Geometry Fresh(long id = 7) => new([
        new PrimRow(0, id, "uid", "Generic Models", PrimKind.Solid, new Aabb(0, 0, 0, 1, 1, 0), 1, HeightRole: HeightRole.Floor)
    ], [new Tri { A = Vector3.Zero, B = Vector3.UnitX, C = Vector3.UnitY }],
        new Acquisition(new Placement("doc", "link-a"), "uid", AcquisitionOutcome.Acquired, AcquisitionReason.None));

    private static Store.Geometry Unexpected() => throw new AssertionException("Unexpected extraction");

    [Test]
    public void ColdPlacementOwnsCaptureButSerializesOnlyLocalCoordinates() {
        double[] mirror = [5, 0, 0, -1, 0, 0, 0, 1, 0, 0, 0, 1];
        var local = Fresh();
        var expected = Store.Place(local, mirror);
        var capture = Fresh();
        using (var writer = new Store(this.Link) { Frame = mirror }.Open()) {
            var placed = writer.Read("cold", () => capture, 7);
            Assert.That(placed.Rows, Is.SameAs(capture.Rows));
            Assert.That(placed.Triangles, Is.SameAs(capture.Triangles));
            Assert.That(placed.Rows, Is.EqualTo(expected.Rows));
            Assert.That(placed.Triangles, Is.EqualTo(expected.Triangles));
            Assert.That(writer.Read("cold", Unexpected, 7).Triangles, Is.EqualTo(expected.Triangles));
        }
        using var reader = new Store(this.Link);
        var reopened = reader.Read("cold", Unexpected, 7);
        Assert.That(local.Triangles, Is.EqualTo(Fresh().Triangles));
        Assert.That(reopened.Triangles, Is.EqualTo(local.Triangles));
        Assert.That(reopened.Rows, Is.EqualTo(local.Rows));
    }

    [Test]
    public void PublishSealsOneGenerationAndIgnoresCrashDebris() {
        using (var writer = new Store(this.Link).Open()) {
            writer.Read("one", () => Fresh(), 7);
            writer.Read("two", () => Fresh(2), 2);
            writer.Read("one", Unexpected, 7);
            Assert.That(this.Segments, Is.Empty);
            Assert.That(writer.Stats.Appended, Is.Zero);
        }
        var path = this.Segments.Single();
        var bytes = File.ReadAllBytes(path);
        Assert.That(Encoding.ASCII.GetString(bytes, 0, 4), Is.EqualTo("PSEG"));
        Assert.That(Encoding.ASCII.GetString(bytes, bytes.Length - 4, 4), Is.EqualTo("GESP"));
        Assert.That(BitConverter.ToInt64(bytes, bytes.Length - 12), Is.InRange(32L, bytes.Length - 12L));
        File.WriteAllBytes(path + ".tmp", bytes[..^7]);
        using (var reader = new Store(this.Link).Open()) {
            reader.Read("one", Unexpected, 7);
            Assert.That(reader.Read("two", Unexpected, 2).Rows[0].ElementId, Is.EqualTo(2));
            Assert.That(reader.Stats.Discarded, Is.False);
            reader.Read("three", () => Fresh(3), 3);
        }
        Assert.That(this.Segments, Has.Length.EqualTo(2));
        Assert.That(File.ReadAllBytes(path), Is.EqualTo(bytes));
    }

    [Test]
    public void SceneEvidenceCountsSealedRecordsBeforeCloseAndTheResidentIndexChecksIdentity() {
        using var store = new Store(this.Link, "build-A").Open();
        store.Read("one", () => Fresh(), 7);
        Assert.That(store.Stats.Report().Appended, Is.EqualTo(1));
        Assert.That(this.Segments, Has.Length.EqualTo(1));
        new Store(this.Link, "build-A").Read("one", Unexpected, 7);
        var other = new Store(this.Link, "build-B");
        Assert.That(other.Read("one", () => Fresh(8), 8).Rows[0].ElementId, Is.EqualTo(8));
        Assert.That(other.Stats.Hits, Is.Zero);
    }

    [Test]
    public async Task ConcurrentOperationsShareReadersAndPublishDistinctSegments() {
        new Store(this.Link).Read("seed", () => Fresh(), 7);
        using var shared = File.Open(this.Segments.Single(), FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete);
        const int writers = 8;
        var ready = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var count = 0;
        var tasks = Enumerable.Range(0, writers).Select(async i => {
            using var operation = new Store(this.Link).Open();
            operation.Read("seed", Unexpected, 7);
            operation.Read($"writer-{i}", () => Fresh(i), i);
            if (Interlocked.Increment(ref count) == writers) ready.SetResult();
            await ready.Task.WaitAsync(TimeSpan.FromSeconds(10));
            operation.Read("seed", Unexpected, 7);
            Assert.That((operation.Stats.Hits, operation.Stats.Held), Is.EqualTo((2, false)));
        }).ToArray();
        await Task.WhenAll(tasks);
        Assert.That(this.Segments, Has.Length.EqualTo(writers + 1));
        Parallel.For(0, writers, _ => {
            using var reader = new Store(this.Link).Open();
            for (var i = 0; i < writers; i++)
                Assert.That(reader.Read($"writer-{i}", Unexpected, i).Rows[0].ElementId, Is.EqualTo(i));
            Assert.That((reader.Stats.Hits, reader.Stats.Held), Is.EqualTo((writers, false)));
        });
    }

    [TestCase("record")]
    [TestCase("footer")]
    [TestCase("truncation")]
    [TestCase("identity")]
    public void DamageIsConfinedToOneSegment(string fault) {
        using (var store = new Store(this.Link).Open()) {
            store.Read("a", () => Fresh(), 7);
            store.Read("b", () => Fresh(), 7);
        }
        var bad = this.Segments.Single();
        new Store(this.Link).Read("good", () => Fresh(10), 10);
        var bytes = File.ReadAllBytes(bad);
        switch (fault) {
            case "record": bytes[26] ^= 1; break;
            case "footer": bytes[^13] ^= 1; break;
            case "truncation": bytes = bytes[..^1]; break;
            case "identity": bytes[0] ^= 1; break;
        }
        File.WriteAllBytes(bad, bytes);
        Store.ResetIndexForTests(this.Link); // A new process must validate the rewritten directory.
        using var repair = new Store(this.Link).Open();
        Assert.That(repair.Read("a", () => Fresh(9), 9).Rows[0].ElementId, Is.EqualTo(9));
        Assert.That(repair.Stats.Discarded, Is.True);
        Assert.That(File.Exists(bad), Is.False);
        Assert.That(repair.Read("b", () => Fresh(8), 8).Rows[0].ElementId, Is.EqualTo(8));
        Assert.That(repair.Read("good", Unexpected, 10).Rows[0].ElementId, Is.EqualTo(10));
    }

    [Test]
    public void OversizedChecksummedDirectoryIsRejectedBeforeServingRecords() {
        new Store(this.Link).Read("one", () => Fresh(), 7);
        var path = this.Segments.Single();
        var bytes = File.ReadAllBytes(path);
        using var original = new BinaryReader(new MemoryStream(bytes), Encoding.UTF8);
        original.ReadInt64(); // magic and schema
        original.ReadString();
        original.ReadBytes(16);
        var header = (int)original.BaseStream.Position;
        var footer = bytes.Length - 12 - (int)BitConverter.ToInt64(bytes, bytes.Length - 12);
        var length = footer - header;
        var checksum = SHA256.HashData(bytes.AsSpan(header, length));
        // Supply the entire advertised directory and payload, including valid checksums.
        // A short footer or bad digest must not be the reason this fixture is refused.
        const int count = Store.MaxIndexEntries + 1;
        using (var segment = new BinaryWriter(File.Create(path), Encoding.UTF8))
        using (var metadata = new MemoryStream())
        using (var directory = new BinaryWriter(metadata, Encoding.UTF8)) {
            segment.Write(bytes, 0, header);
            directory.Write(bytes, 0, header);
            directory.Write("");
            directory.Write(count);
            for (var i = 0; i < count; i++) {
                directory.Write("one");
                directory.Write((int)segment.BaseStream.Position);
                directory.Write(length);
                directory.Write(checksum);
                segment.Write(bytes, header, length);
            }
            segment.Write(metadata.GetBuffer(), header, (int)metadata.Length - header);
            segment.Write(SHA256.HashData(metadata.ToArray()));
            segment.Write(metadata.Length - header + 32);
            segment.Write(bytes, bytes.Length - 4, 4);
        }
        using var reader = new Store(this.Link).Open();
        Assert.That(reader.Stats.Discarded, Is.True);
        Assert.That(File.Exists(path), Is.False);
        reader.Read("one", () => Fresh(), 7);
        Assert.That(reader.Stats.Misses, Is.EqualTo(1));
    }

    private static Store.OpenLifetime Lifetime() => new(new(Guid.NewGuid().ToString("N")), new("process", Guid.NewGuid().ToString("N"), 1));

    [Test]
    public void IndependentIndexTouchesDoNotInvalidateTheFirstLifetime() {
        new Store(this.Link).Read("one", () => Fresh(), 7);
        var path = this.Segments.Single();
        var lifetime = Lifetime();
        var old = DateTime.UtcNow.AddDays(-5);
        File.SetLastWriteTimeUtc(path, old);
        using (var first = new Store(this.Link) { Lifetime = lifetime }.Open(_ => Fresh())) {
            Assert.That(first.Stats.Sampled, Is.EqualTo(1));
            Assert.That(File.GetLastWriteTimeUtc(path), Is.GreaterThan(old.AddDays(4)));
        }
        // A second directory key resolves to the same files with an independent resident index.
        var other = this.Link + Path.DirectorySeparatorChar;
        try {
            File.SetLastWriteTimeUtc(path, old);
            using var second = new Store(other) { Lifetime = Lifetime() }.Open(_ => Fresh());
            Assert.That(second.Stats.Sampled, Is.EqualTo(1));
            Assert.That(File.GetLastWriteTimeUtc(path), Is.GreaterThan(old.AddDays(4)));
            File.SetLastWriteTimeUtc(path, old); // force a distinct timestamp even within one NTFS tick
            using var again = new Store(this.Link) { Lifetime = lifetime }.Open(_ => Unexpected());
            Assert.That(again.Stats.Sampled, Is.Zero);
            again.Read("one", Unexpected, 7);
            Assert.That(File.GetLastWriteTimeUtc(path), Is.GreaterThan(old.AddDays(4)));
            File.SetLastWriteTimeUtc(path, old);
            again.Read("one", Unexpected, 7);
            Assert.That(File.GetLastWriteTimeUtc(path), Is.LessThan(old.AddDays(1)), "Only the first hit touches.");
        } finally { Store.ResetIndexForTests(other); }
        Assert.That(File.GetLastWriteTimeUtc(path), Is.LessThan(old.AddDays(1)), "Closing a reader must not touch.");
    }

    [TestCase(1, 4)]
    [TestCase(70, 6)]
    [TestCase(220, 16)]
    public void RestartSamplesOneBatchThenCompactsThirtySmallSegments(int perSegment, int samples) {
        var fresh = Fresh();
        new Store(this.Link) { Worksets = "other" }.Read("separate", () => fresh, 7);
        var separate = this.Segments.Single();
        // Independent publishers have no witness for each other's segments yet.
        for (var i = 0; i < 30; i++) {
            using var writer = new Store(this.Link).Open(_ => Unexpected(), _ => false);
            for (var j = 0; j < perSegment; j++) writer.Read($"{i}/{j}", () => fresh, 7);
        }
        Assert.That(this.Segments, Has.Length.EqualTo(31));
        Store.ResetIndexForTests(this.Link);
        var lifetime = Lifetime();
        var captures = new HashSet<string>();
        using (var reader = new Store(this.Link) { Lifetime = lifetime }.Open(key => {
            Assert.That(captures.Add(key), Is.True);
            return fresh;
        })) {
            Assert.That((reader.Stats.Sampled, captures.Count), Is.EqualTo((samples, samples)));
            for (var i = 0; i < 30; i++) reader.Read($"{i}/0", Unexpected, 7);
            reader.Read("new", () => fresh, 7);
            Assert.That(reader.Stats.Report().Appended, Is.EqualTo(1));
            Assert.That(this.Segments, Has.Length.EqualTo(2));
            Assert.That(File.Exists(separate), Is.True);
        }
        using (var warm = new Store(this.Link) { Lifetime = lifetime }.Open(_ => Unexpected())) {
            warm.Read("new", Unexpected, 8);
            Assert.That(warm.Stats.Sampled, Is.Zero);
        }
        Store.ResetIndexForTests(this.Link);
        using var reopened = new Store(this.Link).Open(_ => fresh);
        reopened.Read("new", Unexpected, 7);
        for (var i = 0; i < 30; i++)
            for (var j = 0; j < perSegment; j++)
                reopened.Read($"{i}/{j}", Unexpected, 7);
        Assert.That(reopened.Stats.Hits, Is.EqualTo(30 * perSegment + 1));
    }

    [Test]
    public void AllDeadSearchIsBoundedAndRememberedOnlyForThisLifetimeAndGeneration() {
        var fresh = Fresh();
        using (var writer = new Store(this.Link).Open())
            for (var i = 0; i < 5000; i++) writer.Read(i.ToString(), () => fresh, 7);
        var lifetime = Lifetime();
        var probes = 0;
        bool Dead(string _) { probes++; return false; }
        using (new Store(this.Link) { Lifetime = lifetime }.Open(_ => Unexpected(), Dead)) { }
        Assert.That(probes, Is.EqualTo(4096));
        using (new Store(this.Link) { Lifetime = lifetime }.Open(_ => Unexpected(), Dead)) { }
        Assert.That(probes, Is.EqualTo(4096));
        new Store(this.Link).Read("new", () => fresh, 7);
        using (var same = new Store(this.Link) { Lifetime = lifetime }.Open(_ => fresh, key => key == "new")) {
            Assert.That(same.Stats.Sampled, Is.EqualTo(1));
            same.Read("new", Unexpected, 7);
            same.Read("0", () => fresh, 7);
            Assert.That((same.Stats.Hits, same.Stats.Misses), Is.EqualTo((1, 1)));
        }
        using var other = new Store(this.Link) { Lifetime = Lifetime() }.Open(_ => fresh);
        other.Read("1", Unexpected, 7);
        Assert.That(other.Stats.Sampled, Is.EqualTo(13));
    }

    [Test]
    public void FailedSamplesShareTheCaptureCeilingAndCannotAuthorizeSurvivors() {
        for (var i = 0; i < 17; i++) new Store(this.Link).Read(i.ToString(), () => Fresh(), 7);
        Assert.That(this.Segments, Has.Length.EqualTo(17));
        var stale = Fresh();
        stale.Triangles[0].A.Z = 2;
        var attempted = new HashSet<string>();
        using var reader = new Store(this.Link).Open(key => {
            Assert.That(attempted.Add(key), Is.True);
            return stale;
        });
        Assert.That((reader.Stats.Sampled, reader.Stats.Mismatched), Is.EqualTo((16, 16)));
        Assert.That(this.Segments, Has.Length.EqualTo(1));
        var uncheckedKey = Enumerable.Range(0, 17).Select(i => i.ToString()).Single(k => !attempted.Contains(k));
        Assert.That(reader.Read(uncheckedKey, () => stale, 7), Is.SameAs(stale));
        Assert.That(reader.Stats.Hits, Is.Zero);
    }

    [Test]
    public void CompactionRollsBackEveryRecordOfACorruptSourceAndPublishesFreshCaptures() {
        using (var writer = new Store(this.Link).Open()) {
            writer.Read("first", () => Fresh(), 7);
            writer.Read("second", () => Fresh(), 7);
        }
        var damaged = this.Segments.Single();
        for (var i = 0; i < 16; i++) new Store(this.Link).Read(i.ToString(), () => Fresh(), 7);
        var bytes = File.ReadAllBytes(damaged);
        var footer = bytes.Length - 12 - (int)BitConverter.ToInt64(bytes, bytes.Length - 12);
        bytes[footer - 1] ^= 1;
        File.WriteAllBytes(damaged, bytes);
        using (var writer = new Store(this.Link).Open()) {
            writer.Read("pending", () => Fresh(), 7);
            var report = writer.Stats.Report();
            Assert.That((report.Discarded, report.Appended), Is.EqualTo((true, 1)));
        }
        Assert.That(this.Segments, Has.Length.EqualTo(1));
        Store.ResetIndexForTests(this.Link);
        using var reader = new Store(this.Link).Open();
        reader.Read("pending", Unexpected, 7);
        for (var i = 0; i < 16; i++) reader.Read(i.ToString(), Unexpected, 7);
        reader.Read("first", () => Fresh(), 7);
        reader.Read("second", () => Fresh(), 7);
        Assert.That((reader.Stats.Hits, reader.Stats.Misses), Is.EqualTo((17, 2)));
    }

    [Test]
    public void RotationAndEvictionKeepAdmittingNewRecordsInTheSameOperation() {
        var sample = Fresh();
        using (var writer = new Store(this.Link).Open()) {
            for (var i = 0; i < Store.MaxIndexEntries; i++) writer.Read(i.ToString(), () => sample, 7);
            Assert.That(writer.Stats.Appended, Is.EqualTo(Store.MaxIndexEntries));
            writer.Read("0", Unexpected, 7);
            Store.Prune(this._root, linkBytes: 0);
            Assert.That(this.Segments, Is.Empty);
            writer.Read("0", () => Fresh(9), 9);
            writer.Read("new", () => Fresh(10), 10);
            Assert.That(writer.Stats.Full, Is.False);
        }
        using var next = new Store(this.Link).Open();
        Assert.That(next.Read("0", Unexpected, 9).Rows[0].ElementId, Is.EqualTo(9));
        Assert.That(next.Read("new", Unexpected, 10).Rows[0].ElementId, Is.EqualTo(10));
    }

    [Test]
    public void PruningHonorsHitsBucketIsolationAndAgeWhileAdmittingNewRecords() {
        new Store(this.Link).Read("a", () => Fresh(), 7);
        var a = this.Segments.Single();
        new Store(this.Link).Read("b", () => Fresh(), 7);
        var b = this.Segments.Single(p => p != a);
        new Store(this.Host).Read("host", () => Fresh(), 7);
        var host = Directory.GetFiles(this.Host, "*.pseg").Single();
        File.SetLastWriteTimeUtc(a, DateTime.UtcNow.AddDays(-4));
        File.SetLastWriteTimeUtc(b, DateTime.UtcNow.AddDays(-2));
        var obsolete = Path.Combine(this.Link, "geometry.pack");
        File.WriteAllBytes(obsolete, [1]);
        using var active = new Store(this.Link).Open();
        active.Read("a", Unexpected, 7);
        var cap = new FileInfo(a).Length;
        Store.Prune(this._root, linkBytes: cap);
        Assert.That(this.Segments, Is.EqualTo(new[] { a }));
        Assert.That(File.Exists(obsolete), Is.False);
        Assert.That(File.Exists(host), Is.True);
        File.SetLastWriteTimeUtc(a, DateTime.UtcNow.AddDays(-1));
        var writer = new Store(this.Link);
        writer.Read("c", () => Fresh(3), 3);
        Assert.That((writer.Stats.Full, writer.Stats.Appended), Is.EqualTo((false, 1)));
        Store.Prune(this._root, linkBytes: cap, hostBytes: 0);
        Assert.That(File.Exists(host) || File.Exists(a), Is.False);
        Assert.That(new Store(this.Link).Read("c", Unexpected, 3).Rows[0].ElementId, Is.EqualTo(3));
        File.SetLastWriteTimeUtc(this.Segments.Single(), DateTime.UtcNow.AddDays(-31));
        Store.Prune(this._root);
        Assert.That(this.Segments, Is.Empty);
    }

    [Test]
    public void MirrorReversesWindingAndCrossSourceHitsUseTheLiveId() {
        var key = Store.Address("uid", Guid.NewGuid(), false);
        const long original = 0x1234_5678_9012_3456;
        new Store(this.Link).Read(key, () => Fresh(original), original);
        var bytes = File.ReadAllBytes(this.Segments.Single());
        var footer = bytes.Length - 12 - (int)BitConverter.ToInt64(bytes, bytes.Length - 12);
        const int header = 25; // magic, schema, empty identity and nonce
        Assert.That(bytes.AsSpan(header, footer - header).IndexOf(BitConverter.GetBytes(original)), Is.EqualTo(-1));
        const long renumbered = 4_294_967_301;
        var current = Fresh(renumbered);
        using var mirror = new Store(this.Link) { Frame = [5, 0, 0, -1, 0, 0, 0, 1, 0, 0, 0, 1] };
        mirror.Open(_ => current with { Acquisition = current.Acquisition with { Placement = new Placement("other", "link-b") } });
        var hit = mirror.Read(key, Unexpected, liveElementId: renumbered);
        var t = hit.Triangles.Single();
        Assert.That((mirror.Stats.Sampled, mirror.Stats.Hits, mirror.Stats.Mismatched), Is.EqualTo((1, 1, 0)));
        Assert.That(hit.Rows.Single().ElementId, Is.EqualTo(renumbered));
        Assert.That(hit.Rows[0].Box, Is.EqualTo(new Aabb(4, 0, 0, 5, 1, 0)));
        Assert.That(t.B, Is.EqualTo(new Vector3(5, 1, 0)));
        Assert.That(t.C, Is.EqualTo(new Vector3(4, 0, 0)));
        Assert.That(Vector3.Cross(t.B - t.A, t.C - t.A), Is.EqualTo(Vector3.UnitZ));
        Assert.That(new Store(this.Link).Read(key, Unexpected, 7).Triangles, Is.EqualTo(Fresh().Triangles));
    }

    [Test]
    public void TripwireSamplesUncheckedSegmentsAndRejectsStaleVerticesBeforeUse() {
        using (var store = new Store(this.Link).Open())
            for (var i = 0; i < 10; i++) store.Read(i.ToString(), () => Fresh(), 7);
        var stale = this.Segments.Single();
        using (var checkedStore = new Store(this.Link).Open(_ => Fresh())) {
            Assert.That(checkedStore.Stats.Sampled, Is.EqualTo(4));
            checkedStore.Read("0", Unexpected, 7);
        }
        new Store(this.Link).Read("unchanged", () => Fresh(), 7);
        Store.Geometry Changed() {
            var fresh = Fresh();
            fresh.Triangles[0].A.Z = 1;
            return fresh;
        }
        using var reader = new Store(this.Link).Open(key => key == "unchanged" ? Fresh() : Changed());
        Assert.That((reader.Stats.Mismatched, reader.Stats.Discarded), Is.EqualTo((1, true)));
        Assert.That(File.Exists(stale), Is.False);
        Assert.That(reader.Read("0", Changed, 7).Triangles[0].A.Z, Is.EqualTo(1));
        reader.Read("unchanged", Unexpected, 7);
    }

    [Test]
    public void DeadSampleCannotAuthorizeHitsAndFailedCapturesAreRetried() {
        new Store(this.Link).Read("key", () => Fresh(), 7);
        using var reader = new Store(this.Link).Open(_ => null);
        var failed = new Store.Geometry([], [], new Acquisition(new Placement("doc", null), "uid", AcquisitionOutcome.Failed, AcquisitionReason.GeometryRead));
        Assert.That(reader.Read("key", () => failed, 7), Is.SameAs(failed));
        Assert.That(reader.Read("key", () => Fresh(9), 9).Rows[0].ElementId, Is.EqualTo(9));
        Assert.That((reader.Stats.Dead, reader.Stats.Hits, reader.Stats.Misses), Is.EqualTo((1, 0, 2)));
    }

    [Test]
    public void OpenWorksetsPartitionAddressesAndCurvesRoundTripLosslessly() {
        var source = Fresh();
        source.Rows[0] = source.Rows[0] with { Category = "配管", Kind = PrimKind.Curve2D, Layer = "Ø", Extrusion = new Extrusion(4.25, ["a", "b"]) };
        new Store(this.Link) { Worksets = "1" }.Read("key", () => source, 7);
        new Store(this.Link) { Worksets = "1,2" }.Read("key", () => Fresh(8), 8);
        var one = new Store(this.Link) { Worksets = "1" }.Read("key", Unexpected, 7);
        var two = new Store(this.Link) { Worksets = "1,2" }.Read("key", Unexpected, 8);
        Assert.That(one.Rows[0] with { Extrusion = null }, Is.EqualTo(source.Rows[0] with { Extrusion = null }));
        Assert.That(one.Rows[0].Extrusion!.MaxHeightFt, Is.EqualTo(4.25));
        Assert.That(one.Rows[0].Extrusion!.Reasons, Is.EqualTo(new[] { "a", "b" }));
        Assert.That(one.Acquisition, Is.EqualTo(source.Acquisition));
        Assert.That(two.Rows[0].ElementId, Is.EqualTo(8));
    }

    [Test]
    public void BatchTripwireTouchesOnlySampledSegmentsAndPreservesUnsampledLruAge() {
        for (var i = 0; i < 10; i++) new Store(this.Link).Read($"seg-{i}", () => Fresh(i + 1), i + 1);
        Assert.That(this.Segments, Has.Length.EqualTo(10));
        var aged = DateTime.UtcNow.AddDays(-20);
        foreach (var path in this.Segments) File.SetLastWriteTimeUtc(path, aged);
        Store.ResetIndexForTests(this.Link);

        var sampledKeys = new HashSet<string>(StringComparer.Ordinal);
        using (var reader = new Store(this.Link) { Lifetime = Lifetime() }.Open(key => {
            sampledKeys.Add(key);
            return Fresh();
        })) {
            Assert.That(reader.Stats.Sampled, Is.EqualTo(4));
        }

        var refreshedCount = this.Segments.Count(path => File.GetLastWriteTimeUtc(path) > aged.AddHours(1));
        var preservedCount = this.Segments.Count(path => Math.Abs((File.GetLastWriteTimeUtc(path) - aged).TotalSeconds) < 5);
        Assert.That(refreshedCount, Is.EqualTo(sampledKeys.Count), "Only segments sampled by the tripwire should have their LRU timestamp refreshed.");
        Assert.That(preservedCount, Is.EqualTo(10 - sampledKeys.Count), "Unsampled segments must keep their true last-hit timestamp for 30-day LRU eviction.");
    }
}
