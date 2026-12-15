using Pe.Revit.Documents;
using Pe.Revit.Global.Services.Host;
using System.Diagnostics;
using Pe.Shared.RevitData;
using Newtonsoft.Json;
using static Pe.Revit.Global.Services.Host.SyncDigestStore;

namespace Pe.Shared.Tests;

[TestFixture]
public sealed class SyncHistoryTests {
    private readonly string _root = Path.Combine(Path.GetTempPath(), "sync-" + Guid.NewGuid().ToString("N"));
    [TearDown]
    public void Clean() { if (Directory.Exists(this._root)) Directory.Delete(this._root, true); }

    [Test]
    public void Successful_zero_local_edits_may_have_imported_changes() =>
        Assert.That(new SyncDigestPolicy().ShouldWrite(0, TimeSpan.Zero), Is.True);

    [Test]
    public void Identity_survives_local_metadata_and_renumbering() {
        var row = new ElementVersionRow(4, "pipe", Guid.NewGuid(), -2, null);
        var first = new ElementVersionDigest("a", "A", "a.rvt", Guid.NewGuid(), 1, false, [row], Source: "central", PhysicalOnly: true);
        var second = first with { DocumentKey = "b", Title = "B", Path = "b.rvt", NumberOfSaves = 9,
            DocumentVersionGuid = Guid.NewGuid(), Rows = [row with { ElementId = 20 }] };
        var a = Save(first);
        var b = Save(second);
        Assert.That(a, Is.EqualTo(b));

        string Save(ElementVersionDigest digest) => Store(this._root, digest, Entry()).ContentId!;
    }

    [Test]
    public void Corrupt_existing_bytes_cannot_be_acknowledged_as_a_dedup_hit() {
        var digest = new ElementVersionDigest("a", "A", null, Guid.NewGuid(), 1, false, [], Source: "central", PhysicalOnly: true);
        var entry = Entry();
        var path = Path.Combine(this._root, Store(this._root, digest, entry).Sha256 + ".json.gz");
        File.WriteAllText(path, "torn");
        Assert.Throws<InvalidDataException>(() => SyncDigestStore.Store(this._root, digest, entry));
    }

    private static Occurrence Entry(string status = "succeeded") =>
        new(Guid.NewGuid(), DateTimeOffset.UtcNow, "document-sync", "a", "opening", "central", status);

    [Test]
    public void Newly_observed_opening_keeps_its_initial_gap_even_after_a_witnessed_edit() {
        var opening = new DocumentChanges.Opening("opening", "a", 1);
        var record = ChangeRecord.ForOpening(opening);
        record.Note(new(opening, "a", 2, [42], [], [], []), null);
        var pending = ChangeRecord.ForOpening(opening).Take();
        Assert.That(pending.Ids, Is.EqualTo(new long[] { 42 }));
        Assert.That(pending.Gaps, Is.EqualTo(new[] { (0L, long.MaxValue) }));
        Assert.That(pending.PolicyCount, Is.EqualTo(int.MaxValue));
        Assert.That(ChangeRecord.ForOpening(opening).Peek().Gaps, Is.Empty);
        var resumed = new DocumentChanges.Opening("opening", "a", 3);
        Assert.That(ChangeRecord.ForOpening(resumed).Peek().Gaps, Is.Not.Empty);
        Assert.That(ChangeRecord.ForOpening(null).Peek().Gaps, Is.Not.Empty);
    }

    [Test]
    public async Task Offline_overflow_retains_one_marker_across_writer_restart() {
        var first = Occurrence.Start("document-saved", "a", "opening");
        var second = Occurrence.Start("document-saved", "b", "opening");
        using (var writer = new Writer(this._root)) {
            writer.Publish(first);
            writer.Publish(second);
            for (var i = 0; i < EventLimit - 1; i++)
                writer.Publish(Occurrence.Start("document-saved", "c", "opening"));
        }
        var folder = Path.Combine(this._root, "occurrences");
        var marker = Path.Combine(folder, "expired");
        Assert.That(File.ReadAllText(marker), Does.StartWith($"0000000000000001|{first.Id:D}|{Guid.Empty:D}"));
        using (var writer = new Writer(this._root))
            writer.Publish(Occurrence.Start("document-saved", "c", "opening"));
        Assert.That(File.ReadAllText(marker), Does.StartWith($"0000000000000002|{second.Id:D}|{first.Id:D}|{Guid.Empty:D}"));
        Assert.That(new FileInfo(marker).Length, Is.EqualTo(16 + 37 * 64));
        Assert.That(Directory.GetFiles(folder), Has.Length.EqualTo(EventLimit + 1));
        Assert.That(Directory.GetFiles(folder, "*.json"), Has.Length.EqualTo(EventLimit));
        await CheckHost("test-expiry-marker", folder, first.Id.ToString(), second.Id.ToString());
        var burst = Enumerable.Range(0, 65).Select(_ => Occurrence.Start("document-saved", "d", "opening")).ToList();
        var oldest = Directory.GetFiles(folder, "*.json").OrderBy(p => p, StringComparer.Ordinal).Take(65)
            .Select(p => Path.GetFileNameWithoutExtension(p).Substring(20)).Reverse().Take(64);
        using (var writer = new Writer(this._root))
            foreach (var next in burst) writer.Publish(next);
        Assert.That(File.ReadAllText(marker), Is.EqualTo("0000000000000067|" + string.Join("|", oldest)));
        Assert.That(Directory.GetFiles(folder, "*.json"), Has.Length.EqualTo(EventLimit));
    }

    [Test]
    public async Task Desktop_host_accepts_actual_writer_files_including_nullable_fields_and_opening_fence() {
        const string source = "central-5"; // SHA-256 in base64 includes both '/' and '+'.
        Occurrence Sync(string status = "succeeded") => Entry(status) with { Source = source };
        var record = ChangeRecord.ForOpening(new DocumentChanges.Opening("opening", "a", 1));
        var digest = new ElementVersionDigest("a", "A", null, Guid.NewGuid(), 1, false,
            [new(4, "pipe", Guid.NewGuid(), -2, null)], Source: source, PhysicalOnly: true);
        using (var writer = new Writer(this._root)) {
            writer.Sync(Sync("failed"), record, new(), () => digest);
            writer.Sync(Sync("cancelled"), record, new(), () => digest);
            writer.Sync(Sync() with { Fence = new("process", "opening", 1) }, record, new(), () => digest);
            writer.Sync(Sync(), record, new(2, TimeSpan.FromDays(1)), () => digest);
        }
        Assert.Throws<InvalidDataException>(() => ResolveSpoolFile(source, this._root, true));
        Assert.Throws<InvalidDataException>(() => ResolveSpoolFile(source, this._root, false));
        await CheckHost("test-sync-occurrences", Path.Combine(this._root, "occurrences"));
    }

    private static async Task CheckHost(string script, params string[] arguments) {
        var start = new ProcessStartInfo("node") {
            WorkingDirectory = Path.Combine(PrivateFixtures.RepoRoot(), "ts", "apps", "host"),
            ArgumentList = { "--import", "tsx", $"scripts/{script}.ts" },
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardError = true
        };
        foreach (var argument in arguments) start.ArgumentList.Add(argument);
        using var host = Process.Start(start)!;
        var errors = host.StandardError.ReadToEndAsync();
        await host.WaitForExitAsync();
        Assert.That(host.ExitCode, Is.Zero, await errors);
    }

    [Test]
    public void Failed_storage_restores_only_the_capturing_opening_and_preserves_intervening_changes() {
        var old = new ChangeRecord();
        old.Restore(new([1], [], ["before"], (1, 1)));
        var reopened = ChangeRecord.Unwitnessed();
        var digest = new ElementVersionDigest("a", "A", null, Guid.NewGuid(), 1, false, [], Source: "central", PhysicalOnly: true);
        var dir = DirectoryOf("central", this._root);
        var stored = Store(dir, digest, Entry());
        File.WriteAllText(Path.Combine(dir, stored.Sha256 + ".json.gz"), "torn");
        using (var writer = new Writer(this._root)) {
            writer.Sync(Entry(), old, new(), () => digest);
            old.Restore(new([2], [], ["after"], (2, 2)));
            reopened.Restore(new([3], [], [], (3, 3)));
        }
        var path = Directory.GetFiles(Path.Combine(this._root, "occurrences")).Single();
        var occurrence = JsonConvert.DeserializeObject<Occurrence>(File.ReadAllText(path))!;
        Assert.That(occurrence.Outcome, Is.EqualTo("store-failed"));
        Assert.That(occurrence.Status, Is.EqualTo("succeeded"));
        Assert.That(occurrence.ContentId, Is.Null);
        Assert.That(occurrence.Error, Is.EqualTo(nameof(InvalidDataException)));
        Assert.That(occurrence.IdsSample, Is.EqualTo(new[] { "1" }));
        Assert.That(old.Peek().Ids, Is.EqualTo(new long[] { 1, 2 }));
        Assert.That(old.Peek().RequestIds, Is.EquivalentTo(new[] { "before", "after" }));
        Assert.That(reopened.Peek().Ids, Is.EqualTo(new long[] { 3 }));
        Assert.That(reopened.Peek().Gaps, Is.Not.Empty);
        Assert.Throws<InvalidDataException>(() => ResolveSpoolFile("central", this._root, false));
    }

    [Test]
    public void Equal_stamp_changed_box_is_a_difference_and_diagnostic_scopes_cannot_be_mixed() {
        var row = new ElementVersionRow(1, "element", Guid.NewGuid(), null, new(0, 0, 0, 2, 2, 2));
        var first = new ElementVersionDigest("a", "A", null, Guid.NewGuid(), 1, false, [row], PhysicalOnly: true);
        var moved = first with { Rows = [row with { Box = row.Box! with { MinX = 1 } }] };
        Assert.That(ElementVersionDigests.ContentId(moved), Is.Not.EqualTo(ElementVersionDigests.ContentId(first)));
        Assert.That(ElementVersionDigests.Diff(first, moved).Changed.Single().BoxChanged, Is.True);
        var diagnostic = first with { PhysicalOnly = false };
        Assert.Throws<InvalidDataException>(() => ElementVersionDigests.Diff(diagnostic, first));
        Assert.Throws<InvalidDataException>(() => ElementVersionDigests.ContentId(diagnostic));
        Assert.That(ElementVersionDigests.Diff(diagnostic, moved with { PhysicalOnly = false }).Changed.Count, Is.EqualTo(1));
    }

    [Test]
    public void Every_sync_survives_shutdown_and_a_missing_latest_never_falls_back() {
        var record = ChangeRecord.Unwitnessed();
        var digest = new ElementVersionDigest("a", "A", null, Guid.NewGuid(), 1, false,
            [new(4, "pipe", Guid.NewGuid(), -2, null)], Source: "central", PhysicalOnly: true);
        var captures = 0;
        ElementVersionDigest Collect() { captures++; return digest; }
        using (var writer = new Writer(this._root)) {
            writer.Sync(Entry("failed"), record, new(), Collect);
            writer.Sync(Entry("cancelled"), record, new(), Collect);
            writer.Sync(Entry(), record, new(), () => throw new InvalidOperationException());
            writer.Sync(Entry(), record, new(), Collect);
            writer.Sync(Entry(), record, new(2, TimeSpan.FromDays(1)), Collect);
            writer.Sync(Entry(), record, new(), Collect);
            writer.Sync(Entry(), record, new(), () => digest with {
                Rows = [digest.Rows.Single() with { VersionGuid = Guid.NewGuid() }]
            });
        }
        var entries = Directory.GetFiles(Path.Combine(this._root, "occurrences")).OrderBy(p => p, StringComparer.Ordinal)
            .Select(p => JsonConvert.DeserializeObject<Occurrence>(File.ReadAllText(p))!).ToArray();
        Assert.That(captures, Is.EqualTo(2));
        Assert.That(entries.Select(e => e.Outcome), Is.EqualTo(new[] {
            "failed", "cancelled", "collect-failed", "succeeded", "skipped-zero-change", "succeeded", "succeeded"
        }));
        Assert.That(entries.Select(e => e.Id).Distinct().Count(), Is.EqualTo(entries.Length));
        Assert.That(entries[3].Gaps, Is.Not.Empty);
        Assert.That(entries[3].ChangedElements, Is.Null);
        Assert.That(entries[5].Gaps, Is.Empty);
        Assert.That(entries[3].ContentId, Is.EqualTo(entries[5].ContentId).And.Not.Null);
        Assert.That(entries[6].ContentId, Is.Not.EqualTo(entries[5].ContentId));
        Assert.That(entries.Where(e => e.Outcome != "succeeded").All(e => e.Sha256 is null && e.ContentId is null), Is.True);
        Assert.That(Directory.GetFiles(DirectoryOf("central", this._root)), Has.Length.EqualTo(2));
        var latest = ResolveSpoolFile("central", this._root, false);
        File.Delete(latest);
        Assert.Throws<FileNotFoundException>(() => File.OpenRead(ResolveSpoolFile("central", this._root, false)));
    }
}
