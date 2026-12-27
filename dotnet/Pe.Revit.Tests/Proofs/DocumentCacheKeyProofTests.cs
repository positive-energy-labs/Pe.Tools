using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Global.Services.Host;
using Pe.Revit.Public.Db;
using Pe.Revit.Public.Ui;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Families;
using System.IO;

namespace Pe.Revit.Tests;

public sealed class DocumentCacheKeyProofTests {
    private const string StoreSwitch = "PE_DISABLE_FAMILY_SNAPSHOT_STORE";

    [Test]
    public void DocShadowFollowsSaveAsAndLeavesWithItsDocument(UIApplication uiApplication) {
        var prior = Environment.GetEnvironmentVariable(StoreSwitch);
        Environment.SetEnvironmentVariable(StoreSwitch, "1");
        try {
            Run(uiApplication, DocumentCacheMaintenance.Wire, (document, reopened) => {
                if (reopened) return DocShadow.For(document).TryGet(1, out _) ? 1 : 0;
                DocShadow.For(document).Store(new AuthoredFamilySnapshot(1, "unique-1", "Family 1", "Mechanical Equipment",
                    VersionGuid: null, TypeNames: [], AuthoredParameters: [], Issues: [], IsPartial: false));
                return 1;
            }, "DocShadow family snapshot");
        } finally {
            Environment.SetEnvironmentVariable(StoreSwitch, prior);
        }
    }

    [Test]
    public void SpaceOpeningFollowsSaveAsAndLeavesWithItsDocument(UIApplication uiApplication) =>
        Run(uiApplication, documents => SpaceWorld.Wire(documents), (document, _) => document.CaptureBasis().Revision, "SDK revision", spatial: true);

    private static void Run(UIApplication uiApplication, Func<IUiDocumentTracker, IDisposable> wire, Func<Document, bool, long> read, string what, bool spatial = false) {
        using var tracker = new UiDocumentTracker();
        tracker.SyncWithUiApplication(uiApplication);
        tracker.Changed += change => DocumentCacheMaintenance.Observe(change, false);
        using var wired = wire(tracker);
        var prevHost = DocumentTrackerHost.Current;
        DocumentTrackerHost.Current = tracker;
        var directory = Path.Combine(Path.GetTempPath(), "pe-cache-key-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(directory);
        var path = Path.Combine(directory, "host.rvt");
        Document? document = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            tracker.SyncWithUiApplication(uiApplication);
            var seeded = Seed();
            Assert.That(seeded, Is.GreaterThan(0), "Fixture must put state in the store before the save.");
            var draft = tracker.CaptureBasis(document)!;
            document.SaveAs(path);
            tracker.SyncWithUiApplication(uiApplication);
            var saved = tracker.CaptureBasis(document)!;
            Assert.That(saved.Fence.OpenSequence, Is.EqualTo(draft.Fence.OpenSequence));
            Assert.That(saved.Revision, Is.GreaterThanOrEqualTo(draft.Revision));
            var afterSaveAs = read(document, true);
            Assert.That(Seed(), Is.GreaterThan(0));
            Assert.That(document.Close(false), Is.True);
            document = uiApplication.Application.OpenDocumentFile(path);
            tracker.SyncWithUiApplication(uiApplication);
            var afterReopen = read(document, true);
            var reopened = tracker.CaptureBasis(document)!;
            Assert.That(reopened.Fence.OpenSequence, Is.Not.EqualTo(saved.Fence.OpenSequence));
            Assert.That(tracker.ChangesSince(document, saved).Verdict, Is.EqualTo(DocumentChangeIntervalVerdict.Opaque));
            Assert.Multiple(() => {
                Assert.That(afterSaveAs, Is.EqualTo(spatial ? saved.Revision : seeded),
                    $"{what}: SaveAs changed the document key and the open document lost its state.");
                Assert.That(afterReopen, Is.EqualTo(spatial ? reopened.Revision : 0),
                    $"{what}: the closed document's state is still present and the reopen reuses it.");
            });
        } finally {
            DocumentTrackerHost.Current = prevHost;
            document?.Close(false);
            Directory.Delete(directory, true);
        }

        long Seed() {
            using (var transaction = new Transaction(document, "Change the document")) {
                transaction.Start();
                _ = Level.Create(document, 42);
                transaction.Commit();
            }
            tracker.SyncWithUiApplication(uiApplication);
            return read(document!, false);
        }
    }
}
