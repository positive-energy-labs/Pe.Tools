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
    public void TearDown() {
        var alias = Path.Combine(this._root, "store", "alias");
        if (Directory.Exists(alias)) Directory.Delete(alias);
        Directory.Delete(this._root, recursive: true);
    }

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
            Is.EqualTo((Path.Combine(derived, "digest.json.gz"), derived)));
        Assert.Throws<ArgumentException>(() => ElementDigestOps.Resolve(new(Path: Path.Combine(derived, "..", "elsewhere.json.gz")), store, derived));
        Assert.Throws<ArgumentException>(() => ElementDigestOps.Resolve(new(Path: Path.Combine(sibling, "digest.json.gz")), store, derived));
    }

    [Test]
    public void Either_unsaved_digest_is_refused() {
        var saved = Snapshot("source", Guid.Empty, 1);
        var unsaved = saved with { HasUnsavedChanges = true };
        Assert.That(Assert.Throws<InvalidDataException>(() => ElementDigestOps.CompareSnapshots(unsaved, saved, true))!.Message,
            Does.Contain("Before").And.Contain("unsaved"));
        Assert.That(Assert.Throws<InvalidDataException>(() => ElementDigestOps.CompareSnapshots(saved, unsaved, true))!.Message,
            Does.Contain("After").And.Contain("unsaved"));
    }

    [Test]
    public void Digest_open_refuses_a_parent_redirected_after_path_resolution() {
        if (!OperatingSystem.IsWindows()) Assert.Ignore("Windows junctions");
        var store = Directory.CreateDirectory(Path.Combine(this._root, "store")).FullName;
        var outside = Directory.CreateDirectory(Path.Combine(this._root, "outside")).FullName;
        var inside = Directory.CreateDirectory(Path.Combine(store, "source")).FullName;
        using (var file = File.Create(Path.Combine(outside, "digest.json.gz")))
            ElementVersionDigests.Write(file, Snapshot("source", Guid.Empty, 1));
        var (admitted, root) = ElementDigestOps.Resolve(new(Path: Path.Combine(inside, "digest.json.gz")), store, null);
        Directory.Delete(inside);
        CreateJunction(inside, outside);
        try {
            Assert.That(Assert.Throws<ArgumentException>(() => ElementDigestOps.Read(admitted, root))!.Message,
                Does.Contain("outside the approved"));
            Assert.That(ElementDigestOps.Read(admitted, inside).Rows, Has.Count.EqualTo(1),
                "An explicitly approved root may resolve through a junction.");
        } finally { Directory.Delete(inside); }
    }

    [Test]
    public void Row_cap_stops_before_deserializing_the_next_row() {
        using var bytes = new MemoryStream();
        using (var gzip = new System.IO.Compression.GZipStream(bytes, System.IO.Compression.CompressionMode.Compress, leaveOpen: true))
        using (var text = new StreamWriter(gzip))
            text.Write("""{"schemaVersion":1,"rows":[{"elementId":1,"uniqueId":"first"},{"elementId":"invalid-number"}]}""");
        bytes.Position = 0;
        Assert.That(Assert.Throws<InvalidDataException>(() => ElementVersionDigests.ReadBounded(bytes, 1000, 1))!.Message,
            Does.Contain("row limit"), "The invalid second row must never reach the deserializer.");
    }

    [Test]
    public void Digest_reads_refuse_excess_compressed_bytes_expanded_text_and_rows() {
        var path = Path.Combine(this._root, "large.json.gz");
        using (var file = File.Create(path)) file.SetLength(ElementDigestOps.MaxCompressedBytes + 1);
        Assert.That(Assert.Throws<InvalidDataException>(() => ElementDigestOps.Read(path, this._root))!.Message, Does.Contain("compressed"));
        using var bytes = new MemoryStream();
        ElementVersionDigests.Write(bytes, Snapshot("source", Guid.Empty, 1, 2));
        bytes.Position = 0;
        Assert.That(Assert.Throws<InvalidDataException>(() => ElementVersionDigests.ReadBounded(bytes, 10, 4))!.Message, Does.Contain("expanded"));
        bytes.Position = 0;
        Assert.That(Assert.Throws<InvalidDataException>(() => ElementVersionDigests.ReadBounded(bytes, 10_000, 1))!.Message, Does.Contain("row limit"));
    }

    [TestCase(false)]
    [TestCase(true)]
    public async Task Base_and_latest_are_read_after_the_compaction_writer_releases_its_lock(bool aliasLatest) {
        if (aliasLatest && !OperatingSystem.IsWindows()) Assert.Ignore("Windows junctions");
        var store = Directory.CreateDirectory(Path.Combine(this._root, "store")).FullName;
        var folder = Directory.CreateDirectory(Path.Combine(store, "source")).FullName;
        var alias = Path.Combine(store, "alias");
        if (aliasLatest) CreateJunction(alias, folder);
        var @base = Path.Combine(folder, "base.json.gz");
        var latest = Path.Combine(aliasLatest ? alias : folder, "latest.json.gz");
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

    private static void CreateJunction(string path, string target) {
        using var junction = System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo {
            FileName = "cmd.exe", Arguments = $"/d /c mklink /J \"{path}\" \"{target}\"",
            UseShellExecute = false, CreateNoWindow = true
        })!;
        junction.WaitForExit();
        Assert.That(junction.ExitCode, Is.Zero);
    }

    private static ElementVersionDigest Snapshot(string source, Guid version, params int[] ids) =>
        new("doc", "sample", null, Guid.Empty, 2, false,
            ids.Select(id => new ElementVersionRow(id, $"uid-{id}", version, null, null)).ToArray(), Source: source);
}
