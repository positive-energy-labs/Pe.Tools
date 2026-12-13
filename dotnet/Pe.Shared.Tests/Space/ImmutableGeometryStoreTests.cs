using System.Numerics;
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
    public void Delete() => Directory.Delete(this._root, true);

    private static Store.Geometry Fresh(long id = 7) => new([
        new PrimRow(0, id, "uid", "Generic Models", PrimKind.Solid, new Aabb(0, 0, 0, 1, 1, 0), 1, HeightRole: HeightRole.Floor)
    ], [new Tri { A = Vector3.Zero, B = Vector3.UnitX, C = Vector3.UnitY }],
        new Acquisition(new Placement("doc", "link-a"), "uid", AcquisitionOutcome.Acquired, AcquisitionReason.None));

    private static Store.Geometry Unexpected() => throw new AssertionException("Unexpected extraction");

    [Test]
    public void PublishSealsOneGenerationAndIgnoresCrashDebris() {
        using (var writer = new Store(this.Link).Open()) {
            writer.Read("one", () => Fresh());
            writer.Read("two", () => Fresh(2));
            writer.Read("one", Unexpected);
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
            reader.Read("one", Unexpected);
            Assert.That(reader.Read("two", Unexpected).Rows[0].ElementId, Is.EqualTo(2));
            Assert.That(reader.Stats.Discarded, Is.False);
            reader.Read("three", () => Fresh(3));
        }
        Assert.That(this.Segments, Has.Length.EqualTo(2));
        Assert.That(File.ReadAllBytes(path), Is.EqualTo(bytes));
    }

    [Test]
    public void SceneEvidenceCountsSealedRecordsBeforeCloseAndTheResidentIndexChecksIdentity() {
        using var store = new Store(this.Link, "build-A").Open();
        store.Read("one", () => Fresh());
        Assert.That(store.Stats.Report().Appended, Is.EqualTo(1));
        Assert.That(this.Segments, Has.Length.EqualTo(1));
        new Store(this.Link, "build-A").Read("one", Unexpected);
        var other = new Store(this.Link, "build-B");
        Assert.That(other.Read("one", () => Fresh(8)).Rows[0].ElementId, Is.EqualTo(8));
        Assert.That(other.Stats.Hits, Is.Zero);
    }

    [Test]
    public async Task ConcurrentOperationsShareReadersAndPublishDistinctSegments() {
        new Store(this.Link).Read("seed", () => Fresh());
        using var shared = File.Open(this.Segments.Single(), FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete);
        const int writers = 8;
        var ready = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var count = 0;
        var tasks = Enumerable.Range(0, writers).Select(async i => {
            using var operation = new Store(this.Link).Open();
            operation.Read("seed", Unexpected);
            operation.Read($"writer-{i}", () => Fresh(i));
            if (Interlocked.Increment(ref count) == writers) ready.SetResult();
            await ready.Task.WaitAsync(TimeSpan.FromSeconds(10));
            operation.Read("seed", Unexpected);
            Assert.That((operation.Stats.Hits, operation.Stats.Held), Is.EqualTo((2, false)));
        }).ToArray();
        await Task.WhenAll(tasks);
        Assert.That(this.Segments, Has.Length.EqualTo(writers + 1));
        Parallel.For(0, writers, _ => {
            using var reader = new Store(this.Link).Open();
            for (var i = 0; i < writers; i++)
                Assert.That(reader.Read($"writer-{i}", Unexpected).Rows[0].ElementId, Is.EqualTo(i));
            Assert.That((reader.Stats.Hits, reader.Stats.Held), Is.EqualTo((writers, false)));
        });
    }

    [TestCase("record")]
    [TestCase("footer")]
    [TestCase("truncation")]
    [TestCase("identity")]
    public void DamageIsConfinedToOneSegment(string fault) {
        using (var store = new Store(this.Link).Open()) {
            store.Read("a", () => Fresh());
            store.Read("b", () => Fresh());
        }
        var bad = this.Segments.Single();
        new Store(this.Link).Read("good", () => Fresh(10));
        var bytes = File.ReadAllBytes(bad);
        switch (fault) {
            case "record": bytes[26] ^= 1; break;
            case "footer": bytes[^13] ^= 1; break;
            case "truncation": bytes = bytes[..^1]; break;
            case "identity": bytes[0] ^= 1; break;
        }
        File.WriteAllBytes(bad, bytes);
        using var repair = new Store(this.Link).Open();
        Assert.That(repair.Read("a", () => Fresh(9)).Rows[0].ElementId, Is.EqualTo(9));
        Assert.That(repair.Stats.Discarded, Is.True);
        Assert.That(File.Exists(bad), Is.False);
        Assert.That(repair.Read("b", () => Fresh(8)).Rows[0].ElementId, Is.EqualTo(8));
        Assert.That(repair.Read("good", Unexpected).Rows[0].ElementId, Is.EqualTo(10));
    }

    [Test]
    public void RotationAndEvictionKeepAdmittingNewRecordsInTheSameOperation() {
        var sample = Fresh();
        using (var writer = new Store(this.Link).Open()) {
            for (var i = 0; i < Store.MaxIndexEntries; i++) writer.Read(i.ToString(), () => sample);
            Assert.That(writer.Stats.Appended, Is.EqualTo(Store.MaxIndexEntries));
            writer.Read("0", Unexpected);
            Store.Prune(this._root, linkBytes: 0);
            Assert.That(this.Segments, Is.Empty);
            writer.Read("0", () => Fresh(9));
            writer.Read("new", () => Fresh(10));
            Assert.That(writer.Stats.Full, Is.False);
        }
        using var next = new Store(this.Link).Open();
        Assert.That(next.Read("0", Unexpected).Rows[0].ElementId, Is.EqualTo(9));
        Assert.That(next.Read("new", Unexpected).Rows[0].ElementId, Is.EqualTo(10));
    }

    [Test]
    public void PruningHonorsHitsBucketIsolationAndAgeWhileAdmittingNewRecords() {
        new Store(this.Link).Read("a", () => Fresh());
        var a = this.Segments.Single();
        new Store(this.Link).Read("b", () => Fresh());
        var b = this.Segments.Single(p => p != a);
        new Store(this.Host).Read("host", () => Fresh());
        var host = Directory.GetFiles(this.Host, "*.pseg").Single();
        File.SetLastWriteTimeUtc(a, DateTime.UtcNow.AddDays(-4));
        File.SetLastWriteTimeUtc(b, DateTime.UtcNow.AddDays(-2));
        new Store(this.Link).Read("a", Unexpected);
        var cap = new FileInfo(a).Length;
        Store.Prune(this._root, linkBytes: cap);
        Assert.That(this.Segments, Is.EqualTo(new[] { a }));
        Assert.That(File.Exists(host), Is.True);
        File.SetLastWriteTimeUtc(a, DateTime.UtcNow.AddDays(-1));
        var writer = new Store(this.Link);
        writer.Read("c", () => Fresh(3));
        Assert.That((writer.Stats.Full, writer.Stats.Appended), Is.EqualTo((false, 1)));
        Store.Prune(this._root, linkBytes: cap, hostBytes: 0);
        Assert.That(File.Exists(host) || File.Exists(a), Is.False);
        Assert.That(new Store(this.Link).Read("c", Unexpected).Rows[0].ElementId, Is.EqualTo(3));
        File.SetLastWriteTimeUtc(this.Segments.Single(), DateTime.UtcNow.AddDays(-31));
        Store.Prune(this._root);
        Assert.That(this.Segments, Is.Empty);
    }

    [Test]
    public void MirrorReversesWindingAndCrossSourceHitsUseTheLiveId() {
        var key = Store.Address("uid", Guid.NewGuid(), false);
        new Store(this.Link).Read(key, () => Fresh());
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
        Assert.That(new Store(this.Link).Read(key, Unexpected).Triangles, Is.EqualTo(Fresh().Triangles));
    }

    [Test]
    public void TripwireSamplesUncheckedSegmentsAndRejectsStaleVerticesBeforeUse() {
        using (var store = new Store(this.Link).Open())
            for (var i = 0; i < 10; i++) store.Read(i.ToString(), () => Fresh());
        var stale = this.Segments.Single();
        using (var checkedStore = new Store(this.Link).Open(_ => Fresh())) {
            Assert.That(checkedStore.Stats.Sampled, Is.EqualTo(4));
            checkedStore.Read("0", Unexpected);
        }
        new Store(this.Link).Read("unchanged", () => Fresh());
        Store.Geometry Changed() {
            var fresh = Fresh();
            fresh.Triangles[0].A.Z = 1;
            return fresh;
        }
        using var reader = new Store(this.Link).Open(key => key == "unchanged" ? Fresh() : Changed());
        Assert.That((reader.Stats.Mismatched, reader.Stats.Discarded), Is.EqualTo((1, true)));
        Assert.That(File.Exists(stale), Is.False);
        Assert.That(reader.Read("0", Changed).Triangles[0].A.Z, Is.EqualTo(1));
        reader.Read("unchanged", Unexpected);
    }

    [Test]
    public void DeadSampleCannotAuthorizeHitsAndFailedCapturesAreRetried() {
        new Store(this.Link).Read("key", () => Fresh());
        using var reader = new Store(this.Link).Open(_ => null);
        var failed = new Store.Geometry([], [], new Acquisition(new Placement("doc", null), "uid", AcquisitionOutcome.Failed, AcquisitionReason.GeometryRead));
        Assert.That(reader.Read("key", () => failed), Is.SameAs(failed));
        Assert.That(reader.Read("key", () => Fresh(9)).Rows[0].ElementId, Is.EqualTo(9));
        Assert.That((reader.Stats.Dead, reader.Stats.Hits, reader.Stats.Misses), Is.EqualTo((1, 0, 2)));
    }

    [Test]
    public void OpenWorksetsPartitionAddressesAndCurvesRoundTripLosslessly() {
        var source = Fresh();
        source.Rows[0] = source.Rows[0] with { Category = "配管", Kind = PrimKind.Curve2D, Layer = "Ø", Extrusion = new Extrusion(4.25, ["a", "b"]) };
        new Store(this.Link) { Worksets = "1" }.Read("key", () => source);
        new Store(this.Link) { Worksets = "1,2" }.Read("key", () => Fresh(8));
        var one = new Store(this.Link) { Worksets = "1" }.Read("key", Unexpected);
        var two = new Store(this.Link) { Worksets = "1,2" }.Read("key", Unexpected);
        Assert.That(one.Rows[0] with { Extrusion = null }, Is.EqualTo(source.Rows[0] with { Extrusion = null }));
        Assert.That(one.Rows[0].Extrusion!.MaxHeightFt, Is.EqualTo(4.25));
        Assert.That(one.Rows[0].Extrusion!.Reasons, Is.EqualTo(new[] { "a", "b" }));
        Assert.That(one.Acquisition, Is.EqualTo(source.Acquisition));
        Assert.That(two.Rows[0].ElementId, Is.EqualTo(8));
    }
}
