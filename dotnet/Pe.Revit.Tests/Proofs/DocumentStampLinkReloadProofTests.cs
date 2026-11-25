using Autodesk.Revit.DB.Events;
using System.IO;
using static Pe.Revit.Tests.ElementVersionProofTests;

namespace Pe.Revit.Tests;

/// <summary>Observes a loaded link before and after a save to its source path and an explicit reload.</summary>
public sealed class DocumentStampLinkReloadProofTests {
    [Test]
    public void ReloadUpdatesTheLinkedVersionAndSaveCountAndReportsTheHostLinkType(UIApplication uiApplication) {
        var application = uiApplication.Application;
        var directory = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory("link-reload-version");
        var sourcePath = Path.Combine(directory, "source.rvt");
        Document? source = null, host = null;
        var events = new List<string>();
        try {
            source = RevitFamilyFixtureHarness.CreateProjectDocument(application);
            var uniqueId = CreateFixtureWall(source).UniqueId;
            source.SaveAs(sourcePath);
            RevitFamilyFixtureHarness.CloseDocument(source);
            source = null;

            host = RevitFamilyFixtureHarness.CreateProjectDocument(application);
            ElementId linkId = ElementId.InvalidElementId, linkInstanceId = ElementId.InvalidElementId;
            Edit(host, "Add the Revit link", () => {
                using var path = ModelPathUtils.ConvertUserVisiblePathToModelPath(sourcePath);
                using var options = new RevitLinkOptions(false);
                linkId = RevitLinkType.Create(host, path, options).ElementId;
                linkInstanceId = RevitLinkInstance.Create(host, linkId).Id;
            });
            host.SaveAs(Path.Combine(directory, "host.rvt"));
            Console.WriteLine($"[PE_IDENTITY] Host link type {linkId}, instance {linkInstanceId}");

            Document LinkedDocument() => ((RevitLinkInstance)host.GetElement(linkInstanceId)).GetLinkDocument()
                ?? throw new InvalidOperationException("The fixture link is not loaded.");
            var linkBefore = LinkedDocument();
            var before = Read(linkBefore.GetElement(uniqueId), "link before");
            using var beforeStamp = Document.GetDocumentVersion(linkBefore);

            // Revit returns the read-only link if the same process opens its exact path.
            // Save a writable byte copy, then install that revision at the original link path.
            var writablePath = Path.Combine(directory, "source-edit.rvt");
            File.Copy(sourcePath, writablePath);
            source = application.OpenDocumentFile(writablePath);
            Assert.That(source.IsLinked, Is.False);
            var sourceWall = source.GetElement(uniqueId);
            Assert.That(Read(sourceWall, "source before edit"), Is.EqualTo(before));
            Edit(source, "Move the source wall", () =>
                ElementTransformUtils.MoveElement(source, sourceWall.Id, new XYZ(0, 5, 0)));
            var edited = Read(sourceWall, "source edited");
            source.Save();
            var saved = Read(sourceWall, "source saved");
            using var sourceStamp = Document.GetDocumentVersion(source);
            RevitFamilyFixtureHarness.CloseDocument(source);
            source = null;
            File.Copy(writablePath, sourcePath, overwrite: true);
            using (var info = BasicFileInfo.Extract(sourcePath))
            using (var disk = info.GetDocumentVersion()) {
                Assert.That(disk.VersionGUID, Is.EqualTo(sourceStamp.VersionGUID));
                Assert.That(disk.NumberOfSaves, Is.EqualTo(sourceStamp.NumberOfSaves));
            }
            var stillLoaded = Read(LinkedDocument().GetElement(uniqueId), "link before reload");

            EventHandler<DocumentChangedEventArgs> changed = (_, args) => {
                events.Add($"DocumentChanged:{args.GetDocument().Title}:add={Ids(args.GetAddedElementIds())},mod={Ids(args.GetModifiedElementIds())},del={Ids(args.GetDeletedElementIds())}");
            };
            EventHandler<DocumentOpeningEventArgs> opening = (_, args) => events.Add($"DocumentOpening:{Path.GetFileName(args.PathName)}");
            EventHandler<DocumentOpenedEventArgs> opened = (_, args) => events.Add($"DocumentOpened:{args.Document.Title}");
            EventHandler<DocumentClosingEventArgs> closing = (_, args) => events.Add($"DocumentClosing:{args.Document.Title}");
            EventHandler<DocumentClosedEventArgs> closed = (_, _) => events.Add("DocumentClosed");
            EventHandler<DocumentSavingEventArgs> saving = (_, args) => events.Add($"DocumentSaving:{args.Document.Title}");
            EventHandler<DocumentSavedEventArgs> savedEvent = (_, args) => events.Add($"DocumentSaved:{args.Document.Title}");
            application.DocumentChanged += changed;
            application.DocumentOpening += opening;
            application.DocumentOpened += opened;
            application.DocumentClosing += closing;
            application.DocumentClosed += closed;
            application.DocumentSaving += saving;
            application.DocumentSaved += savedEvent;
            try {
                using var result = ((RevitLinkType)host.GetElement(linkId)).Reload();
                Assert.That(result.LoadResult, Is.EqualTo(LinkLoadResultType.LinkLoaded));
            } finally {
                application.DocumentChanged -= changed;
                application.DocumentOpening -= opening;
                application.DocumentOpened -= opened;
                application.DocumentClosing -= closing;
                application.DocumentClosed -= closed;
                application.DocumentSaving -= saving;
                application.DocumentSaved -= savedEvent;
            }
            var linkAfter = LinkedDocument();
            var reloaded = Read(linkAfter.GetElement(uniqueId), "link after reload");
            using var afterStamp = Document.GetDocumentVersion(linkAfter);
            Console.WriteLine($"[PE_IDENTITY] Link saves before/source/reloaded: {beforeStamp.NumberOfSaves}/{sourceStamp.NumberOfSaves}/{afterStamp.NumberOfSaves}");

            Assert.That(stillLoaded, Is.EqualTo(before));
            Assert.That(edited.MinY - before.MinY, Is.EqualTo(5).Within(1e-6));
            AssertVersionChange(before, edited, saved);
            Assert.That(reloaded, Is.EqualTo(saved));
            Assert.That(sourceStamp.NumberOfSaves, Is.EqualTo(beforeStamp.NumberOfSaves + 1));
            Assert.That(afterStamp.NumberOfSaves, Is.EqualTo(sourceStamp.NumberOfSaves));
            Assert.That(afterStamp.VersionGUID, Is.EqualTo(sourceStamp.VersionGUID));
            Assert.That(events, Is.EqualTo(new[] { $"DocumentChanged:{host.Title}:add=,mod={linkId},del=" }));
        } finally {
            Console.WriteLine($"[PE_IDENTITY] Link reload events ({events.Count}): {string.Join(" | ", events)}");
            RevitFamilyFixtureHarness.CloseDocument(host);
            RevitFamilyFixtureHarness.CloseDocument(source);
            Directory.Delete(directory, true);
        }
    }

    private static string Ids(IEnumerable<ElementId> ids) => string.Join(",", ids.OrderBy(id => id.Value()));
}
