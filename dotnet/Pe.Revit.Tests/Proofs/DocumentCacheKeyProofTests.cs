using Pe.Revit.Global.Services.Host;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Families;
using System.IO;

namespace Pe.Revit.Tests;

/// <summary>An in-memory per-document store and its eviction must speak one key: the tracker's.
/// Stored under one key and evicted under another, a closed document's state is reused on reopen.</summary>
public sealed class DocumentCacheKeyProofTests {
    private const string StoreSwitch = "PE_DISABLE_FAMILY_SNAPSHOT_STORE";

    [Test]
    public void DocShadowFollowsSaveAsAndLeavesWithItsDocument(UIApplication uiApplication) {
        // The persisted warm-start is a separate layer; off, only the in-memory shadow can answer.
        var prior = Environment.GetEnvironmentVariable(StoreSwitch);
        Environment.SetEnvironmentVariable(StoreSwitch, "1");
        try {
            var (seeded, afterSaveAs, _, afterReopen) = Run(uiApplication, DocumentCacheMaintenance.Wire, (document, reopened) => {
                if (reopened) return DocShadow.For(document).TryGet(1, out _) ? 1 : 0;
                DocShadow.For(document).Store(new FamilySnapshotRecord(1, "unique-1", "Family 1", "Mechanical Equipment",
                    VersionGuid: null, TypeNames: [], Parameters: [], Issues: [], IsPartial: false));
                return 1;
            });
            Assert.Multiple(() => {
                Assert.That(afterSaveAs, Is.GreaterThanOrEqualTo(seeded), "DocShadow: SaveAs changed the document key and the open document lost its state.");
                Assert.That(afterReopen, Is.Zero, "DocShadow: the closed document's state is still present and the reopen reuses it.");
            });
        } finally {
            Environment.SetEnvironmentVariable(StoreSwitch, prior);
        }
    }

    /// <summary>The Space basis is the opening's change sequence: Save As keeps it, and a reopen under the same key never
    ///     shows a value the closed opening showed (it used to restart at zero, matching the first opening's evidence).</summary>
    [Test]
    public void SpaceChangeStateFollowsSaveAsAndLeavesWithItsDocument(UIApplication uiApplication) {
        var (seeded, afterSaveAs, reseeded, afterReopen) =
            Run(uiApplication, documents => SpaceWorld.Wire(documents), (document, _) => SpaceWorld.Epoch(document));
        Assert.Multiple(() => {
            Assert.That(afterSaveAs, Is.EqualTo(seeded), "Space: SaveAs changed the opening's place in its change order.");
            Assert.That(reseeded, Is.GreaterThan(afterSaveAs), "Space: an edit did not advance the change order.");
            Assert.That(afterReopen, Is.GreaterThan(reseeded), "Space: the reopen shows a basis value an earlier opening showed.");
        });
    }

    /// <summary><paramref name="read" /> seeds the store on its first call (reopened: false) and reads it after.</summary>
    private static (long Seeded, long AfterSaveAs, long Reseeded, long AfterReopen) Run(UIApplication uiApplication,
        Action<IDocumentTracker> wire, Func<Document, bool, long> read) {
        using var tracker = new DocumentTracker(uiApplication);
        wire(tracker);
        var directory = Path.Combine(Path.GetTempPath(), "pe-cache-key-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(directory);
        var path = Path.Combine(directory, "host.rvt");
        Document? document = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            var seeded = Seed();
            Assert.That(seeded, Is.GreaterThan(0), "Fixture must put state in the store before the save.");
            document.SaveAs(path);
            var afterSaveAs = read(document, true);
            // Seed again under the saved key, so the close has something to leave behind.
            var reseeded = Seed();
            Assert.That(reseeded, Is.GreaterThan(0));
            Assert.That(document.Close(false), Is.True);
            document = uiApplication.Application.OpenDocumentFile(path);
            return (seeded, afterSaveAs, reseeded, read(document, true));
        } finally {
            document?.Close(false);
            Directory.Delete(directory, true);
        }

        long Seed() {
            using (var transaction = new Transaction(document, "Change the document")) {
                transaction.Start();
                _ = Level.Create(document, 42);
                transaction.Commit();
            }
            return read(document!, false);
        }
    }
}
