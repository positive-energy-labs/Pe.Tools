using Autodesk.Revit.DB;
using Autodesk.Revit.UI;
using NUnit.Framework;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Global.Services.Document;
using Pe.Revit.Public.Ui;

namespace Pe.Revit.Tests.Proofs;

[TestFixture]
public class OpenDocumentIdentityTests {
    [Test]
    public void Open_identity_survives_saveas_but_not_close_and_reopen(UIApplication uiapp) {
        using var tracker = new UiDocumentTracker();
        tracker.SyncWithUiApplication(uiapp);
        Document? document = uiapp.Application.NewProjectDocument(UnitSystem.Imperial);
        var path = Path.Combine(Path.GetTempPath(), $"pe-open-id-{Guid.NewGuid():N}.rvt");
        try {
            tracker.SyncWithUiApplication(uiapp);
            var tracked = tracker.TryGet(document);
            Assert.That(tracked, Is.Not.Null);
            var openSeq = tracked!.Fence.OpenSequence;
            Assert.That(tracker.TryGet(tracked.Key.Id), Is.Not.Null);
            document.SaveAs(path);
            tracker.SyncWithUiApplication(uiapp);
            Assert.That(tracker.TryGet(document)!.Fence.OpenSequence, Is.EqualTo(openSeq));
            document.Close(false);
            document = null;
            tracker.SyncWithUiApplication(uiapp);
            Assert.That(tracker.TryGet(tracked.Key.Id), Is.Null);
            document = uiapp.Application.OpenDocumentFile(path);
            tracker.SyncWithUiApplication(uiapp);
            Assert.That(tracker.TryGet(document)!.Fence.OpenSequence, Is.Not.EqualTo(openSeq));
        } finally {
            document?.Close(false);
            if (File.Exists(path)) File.Delete(path);
        }
    }
}
