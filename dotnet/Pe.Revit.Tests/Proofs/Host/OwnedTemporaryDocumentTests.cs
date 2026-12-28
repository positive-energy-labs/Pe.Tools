using Pe.Revit.Public.Db;
using Pe.Revit.Public.Ui;
using Pe.Revit.Public.Wire;

namespace Pe.Revit.Tests;

[TestFixture]
public sealed class OwnedTemporaryDocumentTests {
    [Test]
    public void Temporary_family_refuses_changes_before_explicit_discard_and_releases_cleanly(UIApplication ui) {
        using var scoped = new Pe.Revit.Tests.Proofs.ScopedTestTracker(ui);
        var tracker = scoped.Tracker;
        using var custody = new OwnedTemporaryDocuments();
        var directory = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory(nameof(OwnedTemporaryDocumentTests));
        var path = Path.Combine(directory, "Same Name.rfa");
        Document? editor = null;
        Document? project = null;
        Document? temporary = null;
        try {
            editor = RevitFamilyFixtureHarness.CreateFamilyDocument(ui.Application, BuiltInCategory.OST_GenericModel, "Same Name");
            using (var tx = new Transaction(editor, "Seed family")) {
                tx.Start();
                RevitFamilyFixtureHarness.EnsureFamilyType(editor, "Original");
                tx.Commit();
            }
            editor.SaveAs(path);
            var bytes = File.ReadAllBytes(path);
            Assert.That(editor.Close(false), Is.True);
            editor = null;
            project = RevitFamilyFixtureHarness.CreateProjectDocument(ui.Application);
            var family = RevitFamilyFixtureHarness.LoadFamilyIntoProject(ui.Application, project, path);
            editor = ui.Application.OpenDocumentFile(path);
            using (var tx = new Transaction(editor, "Human sentinel")) {
                tx.Start();
                editor.FamilyManager.RenameCurrentType("Human sentinel");
                tx.Commit();
            }

            temporary = project.EditFamily(family);
            tracker.SyncWithUiApplication(ui);
            var trackedTemp = tracker.TryGet(temporary)!;
            var info = custody.Acquire(temporary, "project:F", acquiredRevision: trackedTemp.Fence.RevisionSequence);
            Assert.That(info.CustodyState, Is.EqualTo(TemporaryDocumentCustodyStates.Held));
            Assert.That(temporary.FamilyManager.CurrentType.Name, Is.EqualTo("Original"));

            using (var tx = new Transaction(temporary, "Adaptive edit")) {
                tx.Start();
                temporary.FamilyManager.RenameCurrentType("Adaptive edit");
                tx.Commit();
            }
            tracker.SyncWithUiApplication(ui);
            var movedRev = tracker.TryGet(temporary)!.Fence.RevisionSequence;
            var automatic = custody.TryRelease(info.HandleId, discard: false, currentRevision: movedRev);
            Assert.That(automatic.Released, Is.False);
            Assert.That(automatic.CustodyState, Is.EqualTo(TemporaryDocumentCustodyStates.RecoveryRequired));
            Assert.That(automatic.ErrorCode, Is.EqualTo(PeErrorCodes.TempDocRecoveryRequired));
            Assert.That(temporary.IsValidObject, Is.True);

            var discarded = custody.TryRelease(info.HandleId, discard: true, currentRevision: movedRev);
            Assert.That(discarded.Released, Is.True);
            Assert.That(discarded.CustodyState, Is.EqualTo(TemporaryDocumentCustodyStates.Released));
            temporary = null;
            Assert.That(editor.IsValidObject && editor.IsModified, Is.True);
            Assert.That(editor.FamilyManager.CurrentType.Name, Is.EqualTo("Human sentinel"));
            Assert.That(File.ReadAllBytes(path), Is.EqualTo(bytes));
        } finally {
            if (temporary is { IsValidObject: true }) temporary.Close(false);
            if (editor is { IsValidObject: true }) editor.Close(false);
            if (project is { IsValidObject: true }) project.Close(false);
        }
    }
}
