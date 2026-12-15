using Newtonsoft.Json;
using Pe.Revit.Documents;
using Pe.Revit.DocumentData.Versions;
using Pe.Revit.Global.Services.Host;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Space;
using System.Diagnostics;
using System.IO;
using System.Runtime.ExceptionServices;
using static Pe.Revit.Tests.ElementVersionProofTests;

namespace Pe.Revit.Tests;

/// <summary>J4 uses only a newly minted central and two disposable locals in this test's private folder.</summary>
public sealed class SyncHistoryProofTests {
    [Test]
    public void Syncs_retain_distinct_occurrences_and_the_opening_gap_on_a_disposable_central(UIApplication uiApplication) {
        var app = uiApplication.Application;
        var folder = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory("witnessed-sync");
        Document? seed = null, a = null, b = null;
        Exception? failure = null;
        try {
            seed = RevitFamilyFixtureHarness.CreateProjectDocument(app);
            seed.EnableWorksharing("Shared Levels and Grids", "Workset1");
            var wall = CreateFixtureWall(seed).UniqueId;
            var path = Path.Combine(folder, "central.rvt");
            using var save = new SaveAsOptions();
            using var worksharing = new WorksharingSaveAsOptions { SaveAsCentral = true };
            save.SetWorksharingOptions(worksharing);
            seed.SaveAs(path, save);
            seed.Close(false);
            seed = null;
            using var central = ModelPathUtils.ConvertUserVisiblePathToModelPath(path);
            using var one = ModelPathUtils.ConvertUserVisiblePathToModelPath(Path.Combine(folder, "first.rvt"));
            using var two = ModelPathUtils.ConvertUserVisiblePathToModelPath(Path.Combine(folder, "second.rvt"));
            WorksharingUtils.CreateNewLocal(central, one);
            WorksharingUtils.CreateNewLocal(central, two);
            using var open = new OpenOptions();
            // Keep a single local of this central open in the process at any time.
            b = app.OpenDocumentFile(two, open);
            var before = b.CollectElementVersionDigest(physicalOnly: true);
            b.Close(false);
            b = null;
            a = app.OpenDocumentFile(one, open);
            var aOpening = DocumentChanges.Of(a)!.OpenId;
            a.Save();
            using var transact = new TransactWithCentralOptions();
            using var relinquish = new RelinquishOptions(true);
            using var sync = new SynchronizeWithCentralOptions();
            sync.SetRelinquishOptions(relinquish);
            var first = Capture(a);
            using (DocumentChanges.SuspendForTest()) {
                Edit(a, "Unobserved move", () => ElementTransformUtils.MoveElement(a, a.GetElement(wall).Id, new XYZ(0, 5, 0)));
            }
            Edit(a, "Witnessed move", () => ElementTransformUtils.MoveElement(a, a.GetElement(wall).Id, new XYZ(1, 0, 0)));
            Assert.That(DocumentChanges.Of(a)!.Find<SyncDigestStore.ChangeRecord>()!.Peek().Gaps, Is.Not.Empty);
            var moved = Capture(a);
            Assert.That(moved.Gaps, Is.Not.Empty);
            Assert.That(moved.ChangedElements, Is.Null);
            a.Close(false);
            a = null;
            b = app.OpenDocumentFile(two, open);
            var incoming = Capture(b);
            var lifecycle = Files().Where(e => e.OpenId == aOpening).Select(e => e.Action).ToArray();
            Assert.That(lifecycle.First(), Is.EqualTo("document-opened"));
            Assert.That(lifecycle, Does.Contain("document-saved"));
            Assert.That(lifecycle.Last(), Is.EqualTo("document-closed"));
            var after = ElementDigestOps.ResolveAndRead(new(Path: Snapshot(incoming)), SyncDigestStore.Root, null);
            Assert.That(after.Rows.Single(r => r.UniqueId == wall).Box,
                Is.EqualTo(b.CollectElementVersionDigest(physicalOnly: true).Rows.Single(r => r.UniqueId == wall).Box));
            Assert.That(ElementVersionDigests.Diff(before, after).Changed.Any(c => c.After.UniqueId == wall && c.BoxChanged), Is.True);
            var repeated = Capture(b);
            Assert.That(new[] { first.Id, moved.Id, incoming.Id, repeated.Id }.Distinct().Count(), Is.EqualTo(4));
            Assert.That(first.ContentId, Is.Not.EqualTo(moved.ContentId));
            Assert.That(incoming.ContentId, Is.EqualTo(moved.ContentId));
            Assert.That(repeated.ContentId, Is.EqualTo(incoming.ContentId));
            using (var group = new TransactionGroup(b, "Undo local move")) {
                Assert.That(group.Start(), Is.EqualTo(TransactionStatus.Started));
                Edit(b, "Move", () => ElementTransformUtils.MoveElement(b, b.GetElement(wall).Id, new XYZ(0, 1, 0)));
                Assert.That(group.RollBack(), Is.EqualTo(TransactionStatus.RolledBack));
            }
            var undone = Capture(b);
            Assert.That(undone.Id, Is.Not.EqualTo(repeated.Id));
            Assert.That(undone.ChangedElements, Is.GreaterThan(0));
            Assert.That(undone.ContentId, Is.EqualTo(repeated.ContentId));

            IEnumerable<SyncDigestStore.Occurrence> Files() {
                var directory = Path.Combine(SyncDigestStore.Root, "occurrences");
                return !Directory.Exists(directory) ? [] : Directory.EnumerateFiles(directory, "*.json")
                    .OrderBy(p => p, StringComparer.Ordinal)
                    .Select(p => JsonConvert.DeserializeObject<SyncDigestStore.Occurrence>(File.ReadAllText(p))!);
            }

            SyncDigestStore.Occurrence Capture(Document doc) {
                var opening = DocumentChanges.Of(doc)!;
                var known = Occurrences().Select(e => e.Id).ToHashSet();
                var clock = Stopwatch.StartNew();
                var wasActive = doc.Equals(uiApplication.ActiveUIDocument?.Document);
                doc.SynchronizeWithCentral(transact, sync);
                var nativeMs = clock.ElapsedMilliseconds;
                opening.Find<SyncDigestStore.ChangeRecord>()?.Settlement.GetAwaiter().GetResult();
                var occurrence = Occurrences().Single(e => !known.Contains(e.Id));
                Console.WriteLine($"Sync {occurrence.Id} active={wasActive}->{doc.Equals(uiApplication.ActiveUIDocument?.Document)} native={nativeMs}ms settled={clock.ElapsedMilliseconds}ms {JsonConvert.SerializeObject(occurrence)}");
                Assert.That(occurrence.Outcome, Is.EqualTo("succeeded"));
                Assert.That(occurrence.DocumentKey, Is.EqualTo(PeDocumentIdentity.KeyOf(doc).Value));
                Assert.That(occurrence.Bytes, Is.EqualTo(new FileInfo(Snapshot(occurrence)).Length));
                return occurrence;

                IEnumerable<SyncDigestStore.Occurrence> Occurrences() =>
                    Files().Where(e => e.OpenId == opening.OpenId && e.Action == "document-sync");
            }
        } catch (Exception e) {
            failure = e;
            throw;
        } finally {
            // A cleanup failure never hides the body's: both travel together, and a cleanup failure alone still fails the test.
            var cleanup = Release(uiApplication, folder, a, b, seed);
            if (cleanup != null) {
                if (failure is null)
                    ExceptionDispatchInfo.Capture(cleanup).Throw();
                throw new AggregateException("the test failed and its cleanup also failed", failure, cleanup);
            }
        }
    }

    /// <summary>
    ///     Closes this test's documents and deletes its private folder. Revit refuses <c>Document.Close</c> on the active document, and an
    ///     incoming sync can leave the reopened local active, so that one closes through Revit's own Close and the folder goes once it has.
    /// </summary>
    private static Exception? Release(UIApplication uiApplication, string folder, params Document?[] documents) {
        var errors = new List<Exception>();
        var active = uiApplication.ActiveUIDocument?.Document;
        var held = documents.FirstOrDefault(d => d is { IsValidObject: true } && d.Equals(active));
        foreach (var document in documents.Where(d => d != held))
            Try(() => RevitFamilyFixtureHarness.CloseDocument(document));
        Try(() => {
            if (held is null) Directory.Delete(folder, true);
            else RevitFamilyFixtureHarness.CloseActiveFixture(uiApplication, held, folder);
        });
        return errors.Count switch { 0 => null, 1 => errors[0], _ => new AggregateException(errors) };

        void Try(Action step) {
            try { step(); } catch (Exception e) { errors.Add(e); }
        }
    }

    private static string Snapshot(SyncDigestStore.Occurrence e) =>
        Path.Combine(SyncDigestStore.DirectoryOf(e.Source!), e.Sha256 + ".json.gz");

    [Test]
    public void Retained_default_corridor_replays_the_native_witness_after_close(UIApplication uiApplication) {
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        string id;
        string wall;
        double? gap;
        try {
            wall = CreateFixtureWall(doc).UniqueId;
            XYZ[] path = [new(6,-4,5), new(6,4,5)];
            var hit = Verbs.Sweep(doc, path, 1, 1, 1).Segments.Single();
            Assert.That(hit.Nearest?.UniqueId, Is.EqualTo(wall));
            gap = hit.MinGapFt;
            id = CorridorHistory.Capture(doc, path, 1, 1, 1);
        } finally { doc.Close(false); }
        var replay = CorridorHistory.Replay(id);
        Assert.That(replay.Segments.Single().Nearest?.UniqueId, Is.EqualTo(wall));
        Assert.That(replay.Segments.Single().MinGapFt, Is.EqualTo(gap));
        Console.WriteLine($"Retained corridor {id}");
    }
}
