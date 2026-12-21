using Newtonsoft.Json;
using Pe.Revit.Global.Services.Host;
using Pe.Revit.Operations;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Serialization;
using System.IO;

namespace Pe.Revit.Tests;

/// <summary>
///     J5 · Revisit a sync, native half (driver-run on windows-desk). A disposable central and two private locals
///     in a temp folder; every sync goes through the SDK <c>Observed</c> stream into <see cref="SyncDigestStore" />'s
///     spool (redirected to a temp root). The host half is <c>ts/apps/host/tests/sync-handoff.test.ts</c>.
/// </summary>
public sealed class ElementDigestDiffProofTests {
    [Test]
    public void Every_sync_attempt_spools_its_own_occurrence_outcome_and_gap(UIApplication uiApplication) {
        var app = uiApplication.Application;
        var folder = Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), $"pe-sync-proof-{Guid.NewGuid():N}")).FullName;
        var spool = Path.Combine(folder, "spool");
        var central = Path.Combine(folder, "central.rvt");
        SyncDigestStore.RootOverride = spool;
        Document? seed = null, local1 = null, local2 = null;
        var completed = false;
        try {
            seed = RevitFamilyFixtureHarness.CreateProjectDocument(app);
            seed.EnableWorksharing("Shared Levels and Grids", "Workset1");
            var saveAs = new SaveAsOptions();
            saveAs.SetWorksharingOptions(new WorksharingSaveAsOptions { SaveAsCentral = true });
            seed.SaveAs(central, saveAs);
            RevitFamilyFixtureHarness.CloseDocument(seed);
            seed = null;
            local1 = OpenLocal(app, central, Path.Combine(folder, "local-1.rvt"));
            local2 = OpenLocal(app, central, Path.Combine(folder, "local-2.rvt"));

            Wall wall;
            using (var transaction = new Transaction(local1, "Create tracked wall")) {
                transaction.Start();
                var level = Level.Create(local1, 0);
                wall = Wall.Create(local1, Line.CreateBound(XYZ.Zero, new XYZ(20, 0, 0)), level.Id, false);
                transaction.Commit();
            }
            var created = Sync(local1);
            var incoming = Sync(local2);
            using (var transaction = new Transaction(local1, "Move tracked wall")) {
                transaction.Start();
                ElementTransformUtils.MoveElement(local1, wall.Id, new XYZ(0, 5, 0));
                transaction.Commit();
            }
            var moved = Sync(local1);
            OperationMonitor.Attach(app);
            using (var watch = OperationMonitor.Watch(idsOf: local1)) {
                watch.Preview(() => {
                    using var transaction = new Transaction(local1, "Preview moving the wall");
                    transaction.Start();
                    ElementTransformUtils.MoveElement(local1, wall.Id, new XYZ(0, 7, 0));
                    return transaction.Commit();
                });
                Assert.That(watch.Changes.Any(c => c.RolledBack && c.Ids!.Modified.Contains(wall.Id.Value())), Is.True);
                Assert.That(watch.RecoveryUncertain, Is.False);
            }
            var same = Sync(local1);
            Assert.That(Occurrence(same).Gaps.Select(g => g.Reason), Does.Not.Contain("incomplete-edit"));
            SyncDigestStore.CollectFault = _ => throw new IOException("Simulated failed capture");
            Guid failed;
            try { failed = Sync(local1); } finally { SyncDigestStore.CollectFault = null; }
            var recovered = Sync(local1);

            var ids = new[] { created, incoming, moved, same, failed, recovered };
            Assert.That(ids.Distinct().Count(), Is.EqualTo(ids.Length), "Every sync attempt is its own occurrence.");
            Assert.That(ids.Select(id => Capture(id).Outcome), Is.EqualTo(new[] {
                SyncOccurrences.Captured, SyncOccurrences.Captured, SyncOccurrences.Captured,
                SyncOccurrences.NoChange, SyncOccurrences.Failed, SyncOccurrences.NoChange
            }));
            Assert.That(Occurrence(created).Gaps.Select(g => g.Reason), Is.EqualTo(new[] { "opening" }));
            Assert.That(Occurrence(created).Synchronizer, Is.EqualTo(app.Username));
            Assert.That(Occurrence(created).Writer, Is.EqualTo(SyncWriter.Current), "The occurrence names this Revit process as the one owing its capture.");
            Assert.That(SyncOccurrences.SettleAbandoned(spool), Is.Empty, "A live writer's occurrence is never settled as lost.");
            Assert.That(Occurrence(recovered).Gaps.Select(g => g.Reason), Does.Contain("capture-lost"),
                "The failed capture leaves a named gap on the next occurrence.");
            Assert.That(Capture(same).ContentId, Is.EqualTo(Capture(moved).ContentId));
            Assert.That(Capture(recovered).ContentId, Is.EqualTo(Capture(same).ContentId),
                "The failed capture leaves the last retained inventory as the baseline.");
            Assert.That(ElementVersionDigests.ContentId(Digest(recovered)), Is.EqualTo(Capture(recovered).ContentId),
                "A no-change recovery still retains its own digest.");
            Assert.That(Capture(incoming).Scope, Is.EqualTo(ElementVersionDigests.PhysicalScope));

            var before = Digest(created).Rows.Single(r => r.UniqueId == wall.UniqueId);
            var after = Digest(moved).Rows.Single(r => r.UniqueId == wall.UniqueId);
            Assert.That(after.Box!.MinY - before.Box!.MinY, Is.EqualTo(5).Within(1e-6), "The diff names the moved wall.");
            Assert.That(File.Exists(Path.Combine(spool, SyncOccurrences.DigestFile(failed))), Is.False);
            completed = true;
        } finally {
            SyncDigestStore.RootOverride = null;
            RevitFamilyFixtureHarness.CloseWorksharingFixture(uiApplication, folder, completed, local1, local2, seed);
        }

        Guid Sync(Document document) {
            var known = Occurrences().ToHashSet();
            var options = new SynchronizeWithCentralOptions { SaveLocalAfter = true };
            options.SetRelinquishOptions(new RelinquishOptions(true));
            document.SynchronizeWithCentral(new TransactWithCentralOptions(), options);
            var added = Occurrences().Except(known).ToArray();
            Assert.That(added, Has.Length.EqualTo(1), "One synchronize, one occurrence file.");
            // The digest write runs off the API thread; its capture lands shortly after.
            var deadline = DateTime.UtcNow.AddSeconds(30);
            while (!File.Exists(Path.Combine(spool, SyncOccurrences.CaptureFile(added[0]))) && DateTime.UtcNow < deadline)
                Thread.Sleep(50);
            return added[0];
        }

        IEnumerable<Guid> Occurrences() => Directory.Exists(spool)
            ? Directory.EnumerateFiles(spool, "*.sync.json").Select(p => Guid.Parse(Path.GetFileName(p)[..36]))
            : [];
        SyncOccurrence Occurrence(Guid id) => Read<SyncOccurrence>(SyncOccurrences.OccurrenceFile(id));
        SyncCapture Capture(Guid id) => Read<SyncCapture>(SyncOccurrences.CaptureFile(id));
        T Read<T>(string name) {
            using var reader = new JsonTextReader(new StreamReader(Path.Combine(spool, name)));
            return RevitDataJson.CreateStoredSerializer().Deserialize<T>(reader)!;
        }
        ElementVersionDigest Digest(Guid id) {
            using var stream = File.OpenRead(Path.Combine(spool, SyncOccurrences.DigestFile(id)));
            return ElementVersionDigests.Read(stream);
        }
    }

    private static Document OpenLocal(Autodesk.Revit.ApplicationServices.Application app, string central, string local) {
        WorksharingUtils.CreateNewLocal(ModelPathUtils.ConvertUserVisiblePathToModelPath(central),
            ModelPathUtils.ConvertUserVisiblePathToModelPath(local));
        return app.OpenDocumentFile(ModelPathUtils.ConvertUserVisiblePathToModelPath(local), new OpenOptions());
    }
}
