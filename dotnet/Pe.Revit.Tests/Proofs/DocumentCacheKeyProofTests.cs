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
            Run(uiApplication, DocumentCacheMaintenance.Wire, (document, reopened) => {
                if (reopened) return DocShadow.For(document).TryGet(1, out _) ? 1 : 0;
                DocShadow.For(document).Store(new FamilySnapshotRecord(1, "unique-1", "Family 1", "Mechanical Equipment",
                    VersionGuid: null, TypeNames: [], Parameters: [], Issues: [], IsPartial: false));
                return 1;
            }, "DocShadow family snapshot");
        } finally {
            Environment.SetEnvironmentVariable(StoreSwitch, prior);
        }
    }

    [Test]
    public void SpaceChangeStateFollowsSaveAsAndLeavesWithItsDocument(UIApplication uiApplication) =>
        Run(uiApplication, documents => SpaceWorld.Wire(documents), (document, _) => SpaceWorld.Epoch(document), "Space change epoch");

    /// <summary><paramref name="read" /> seeds the store on its first call (reopened: false) and reads it after.</summary>
    private static void Run(UIApplication uiApplication, Action<IDocumentTracker> wire, Func<Document, bool, long> read, string what) {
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
            Assert.That(Seed(), Is.GreaterThan(0));
            Assert.That(document.Close(false), Is.True);
            document = uiApplication.Application.OpenDocumentFile(path);
            var afterReopen = read(document, true);
            Assert.Multiple(() => {
                Assert.That(afterSaveAs, Is.GreaterThanOrEqualTo(seeded),
                    $"{what}: SaveAs changed the document key and the open document lost its state.");
                Assert.That(afterReopen, Is.Zero,
                    $"{what}: the closed document's state is still present and the reopen reuses it.");
            });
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
