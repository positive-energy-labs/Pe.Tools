using NUnit.Framework;
using Pe.Revit.Global.Services.Host;
using Pe.Shared.RevitData;

namespace Pe.Shared.Tests.RevitData;

[TestFixture]
public sealed class ElementDigestComparisonTests {
    private string _root = null!;

    [SetUp]
    public void SetUp() {
        this._root = Path.Combine(Path.GetTempPath(), "pe-digest-compare-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(this._root);
    }

    [TearDown]
    public void TearDown() => Directory.Delete(this._root, recursive: true);

    [Test]
    public void Unrelated_digests_are_refused_and_another_source_can_share_lineage() {
        var older = Snapshot("old-source", Guid.Empty, 1, 2, 3, 4);
        var unrelated = Snapshot("other", Guid.Empty, 4, 5, 6, 7);
        var newer = Snapshot("new-source", Guid.NewGuid(), 3, 4, 5, 6);
        Assert.That(Assert.Throws<InvalidDataException>(() => ElementDigestOps.CompareSnapshots(older, unrelated, true))!.Message,
            Does.Contain("At least half"));
        var result = ElementDigestOps.CompareSnapshots(older, newer, false);
        Assert.That((result.BeforeSource, result.AfterSource, result.MatchesView), Is.EqualTo(("old-source", "new-source", false)));
        Assert.That((result.AddedCount, result.RemovedCount, result.ChangedCount), Is.EqualTo((2, 2, 2)));
    }

    [Test]
    public void The_returned_ids_are_capped_but_counts_describe_the_whole_diff() {
        var ids = Enumerable.Range(1, ElementDigestOps.MaxReturnedIds + 1).ToArray();
        var result = ElementDigestOps.CompareSnapshots(Snapshot("a", Guid.Empty, ids), Snapshot("a", Guid.NewGuid(), ids), true);
        Assert.That(result.ChangedCount, Is.EqualTo(ids.Length));
        Assert.That(result.Changed, Has.Count.EqualTo(ElementDigestOps.MaxReturnedIds));
        Assert.That(result.Truncated, Is.True);
    }

    [Test]
    public void Normalized_paths_must_be_inside_an_approved_root() {
        var store = Directory.CreateDirectory(Path.Combine(this._root, "store")).FullName;
        var derived = Directory.CreateDirectory(Path.Combine(this._root, "Derived")).FullName;
        var sibling = Directory.CreateDirectory(Path.Combine(this._root, "Derived-elsewhere")).FullName;
        Assert.That(ElementDigestOps.Resolve(new(Path: Path.Combine(derived, "a", "..", "digest.json.gz")), store, derived),
            Is.EqualTo(Path.Combine(derived, "digest.json.gz")));
        Assert.Throws<ArgumentException>(() => ElementDigestOps.Resolve(new(Path: Path.Combine(derived, "..", "elsewhere.json.gz")), store, derived));
        Assert.Throws<ArgumentException>(() => ElementDigestOps.Resolve(new(Path: Path.Combine(sibling, "digest.json.gz")), store, derived));
    }

    [Test]
    public void Digest_reads_refuse_excess_compressed_bytes_expanded_text_and_rows() {
        var path = Path.Combine(this._root, "large.json.gz");
        using (var file = File.Create(path)) file.SetLength(ElementDigestOps.MaxCompressedBytes + 1);
        Assert.That(Assert.Throws<InvalidDataException>(() => ElementDigestOps.Read(path))!.Message, Does.Contain("compressed"));
        using var bytes = new MemoryStream();
        ElementVersionDigests.Write(bytes, Snapshot("source", Guid.Empty, 1, 2));
        bytes.Position = 0;
        Assert.That(Assert.Throws<InvalidDataException>(() => ElementVersionDigests.ReadBounded(bytes, 10, 4))!.Message, Does.Contain("expanded"));
        bytes.Position = 0;
        Assert.That(Assert.Throws<InvalidDataException>(() => ElementVersionDigests.ReadBounded(bytes, 10_000, 1))!.Message, Does.Contain("row limit"));
    }

    [Test]
    public async Task Base_and_latest_are_read_after_the_compaction_writer_releases_its_lock() {
        var store = Directory.CreateDirectory(Path.Combine(this._root, "store")).FullName;
        var folder = Directory.CreateDirectory(Path.Combine(store, "source")).FullName;
        var @base = Path.Combine(folder, "base.json.gz");
        var latest = Path.Combine(folder, "latest.json.gz");
        using var started = new ManualResetEventSlim();
        using var read = new ManualResetEventSlim();
        Task<(string Before, string After)> pair;
        bool readWhileCompacting;
        using (new FileStream(Path.Combine(folder, ".lock"), FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None)) {
            File.WriteAllText(@base, "after compaction");
            File.WriteAllText(latest, "before compaction");
            pair = Task.Run(() => {
                started.Set();
                return SyncDigestStore.ReadPair(@base, latest, store, path => {
                    read.Set();
                    return File.ReadAllText(path);
                });
            });
            Assert.That(started.Wait(TimeSpan.FromSeconds(1)), Is.True);
            readWhileCompacting = read.Wait(TimeSpan.FromMilliseconds(200));
            File.WriteAllText(latest, "after compaction");
        }
        Assert.That(await pair, Is.EqualTo(("after compaction", "after compaction")));
        Assert.That(readWhileCompacting, Is.False);
    }

    private static ElementVersionDigest Snapshot(string source, Guid version, params int[] ids) =>
        new("doc", "sample", null, Guid.Empty, 2, false,
            ids.Select(id => new ElementVersionRow(id, $"uid-{id}", version, null, null)).ToArray(), Source: source);
}
