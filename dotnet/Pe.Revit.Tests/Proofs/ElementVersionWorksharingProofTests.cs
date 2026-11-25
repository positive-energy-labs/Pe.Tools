using Autodesk.Revit.DB.Events;
using System.IO;
using static Pe.Revit.Tests.ElementVersionProofTests;

namespace Pe.Revit.Tests;

/// <summary>Reads workset membership and fetched versions from disposable file-based models.</summary>
public sealed class ElementVersionWorksharingProofTests {
    [Test]
    public void ClosedWorksetWallIsCollectedWithItsSavedVersionAndGeometry(UIApplication uiApplication) {
        var application = uiApplication.Application;
        var directory = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory("version-closed-workset");
        var centralPath = Path.Combine(directory, "central.rvt");
        Document? document = null;
        try {
            document = RevitFamilyFixtureHarness.CreateProjectDocument(application);
            document.EnableWorksharing("Shared Levels and Grids", "Workset1");
            var wall = CreateFixtureWall(document);
            var id = wall.Id;
            var uniqueId = wall.UniqueId;
            var before = Read(wall, "before assignment");
            WorksetId worksetId = WorksetId.InvalidWorksetId;
            Edit(document, "Assign a wall to the second user workset", () => {
                worksetId = Workset.Create(document, "Proof workset").Id;
                Assert.That(wall.get_Parameter(BuiltInParameter.ELEM_PARTITION_PARAM).Set(worksetId.IntegerValue), Is.True);
            });
            Assert.That(wall.WorksetId, Is.EqualTo(worksetId));
            var assigned = Read(wall, "after assignment");
            SaveCentral(document, centralPath);
            var saved = Read(wall, "after save");
            RevitFamilyFixtureHarness.CloseDocument(document);
            document = null;

            using var path = ModelPathUtils.ConvertUserVisiblePathToModelPath(centralPath);
            using var worksets = new WorksetConfiguration(WorksetConfigurationOption.OpenAllWorksets);
            worksets.Close([worksetId]);
            using var options = new OpenOptions();
            options.SetOpenWorksetsConfiguration(worksets);
            document = application.OpenDocumentFile(path, options);
            Assert.That(document.GetWorksetTable().GetWorkset(worksetId).IsOpen, Is.False);
            using var collector = new FilteredElementCollector(document);
            var collected = collector.WhereElementIsNotElementType().ToElementIds().Contains(id);
            var direct = document.GetElement(uniqueId);
            Console.WriteLine($"[PE_IDENTITY] Closed workset: collector returned wall = {collected}, direct lookup returned wall = {direct is not null}");
            Assert.That(collected, Is.True);
            Assert.That(direct, Is.Not.Null);
            Assert.That(assigned, Is.EqualTo(before));
            Assert.That(saved, Is.EqualTo(assigned));
            Assert.That(Read(direct!, "closed workset direct lookup"), Is.EqualTo(saved));
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(document);
            Directory.Delete(directory, true);
        }
    }

    [Test]
    public void ReloadLatestReportsTheMovedWallAndMatchesTheSynchronizedVersion(UIApplication uiApplication) {
        var application = uiApplication.Application;
        var directory = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory("version-reload-latest");
        Document? central = null, a = null, b = null;
        var events = new List<(ElementId[] Added, ElementId[] Modified, ElementId[] Deleted)>();
        try {
            central = RevitFamilyFixtureHarness.CreateProjectDocument(application);
            central.EnableWorksharing("Shared Levels and Grids", "Workset1");
            var uniqueId = CreateFixtureWall(central).UniqueId;
            var centralPath = Path.Combine(directory, "central.rvt");
            SaveCentral(central, centralPath);
            RevitFamilyFixtureHarness.CloseDocument(central);
            central = null;
            using var centralModel = ModelPathUtils.ConvertUserVisiblePathToModelPath(centralPath);
            using var localA = ModelPathUtils.ConvertUserVisiblePathToModelPath(Path.Combine(directory, "local-a.rvt"));
            using var localB = ModelPathUtils.ConvertUserVisiblePathToModelPath(Path.Combine(directory, "local-b.rvt"));
            WorksharingUtils.CreateNewLocal(centralModel, localA);
            WorksharingUtils.CreateNewLocal(centralModel, localB);
            using var open = new OpenOptions();
            a = application.OpenDocumentFile(localA, open);
            b = application.OpenDocumentFile(localB, open);
            var aWall = a.GetElement(uniqueId);
            var aBefore = Read(aWall, "local A before edit");
            var bWall = b.GetElement(uniqueId);
            var bWallId = bWall.Id;
            var bBefore = Read(bWall, "local B before edit");
            using var transact = new TransactWithCentralOptions();
            using var relinquish = new RelinquishOptions(true);
            _ = WorksharingUtils.RelinquishOwnership(a, relinquish, transact);
            Edit(a, "Move the wall in local A", () =>
                ElementTransformUtils.MoveElement(a, aWall.Id, new XYZ(0, 5, 0)));
            var aEdited = Read(aWall, "local A edited");
            using var sync = new SynchronizeWithCentralOptions();
            sync.SetRelinquishOptions(relinquish);
            a.SynchronizeWithCentral(transact, sync);
            var aSaved = Read(a.GetElement(uniqueId), "local A synchronized");
            var bStale = Read(b.GetElement(uniqueId), "local B before Reload Latest");

            EventHandler<DocumentChangedEventArgs> changed = (_, args) => {
                if (!args.GetDocument().Equals(b))
                    return;
                events.Add((args.GetAddedElementIds().ToArray(), args.GetModifiedElementIds().ToArray(),
                    args.GetDeletedElementIds().ToArray()));
            };
            using var reload = new ReloadLatestOptions();
            application.DocumentChanged += changed;
            try {
                b.ReloadLatest(reload);
            } finally {
                application.DocumentChanged -= changed;
            }
            var bReloaded = Read(b.GetElement(uniqueId), "local B after Reload Latest");
            b.Save();
            var bSaved = Read(b.GetElement(uniqueId), "local B saved");
            Console.WriteLine($"[PE_IDENTITY] Reload Latest DocumentChanged events for wall {bWallId}: {events.Count}");
            foreach (var change in events)
                Console.WriteLine($"[PE_IDENTITY] add={Ids(change.Added)},mod={Ids(change.Modified)},del={Ids(change.Deleted)}");

            Assert.That(aBefore, Is.EqualTo(bBefore));
            Assert.That(bStale, Is.EqualTo(bBefore));
            Assert.That(aEdited.MinY - aBefore.MinY, Is.EqualTo(5).Within(1e-6));
            AssertVersionChange(aBefore, aEdited, aSaved);
            Assert.That(bReloaded, Is.EqualTo(aSaved));
            Assert.That(bSaved, Is.EqualTo(bReloaded));
            Assert.That(events, Has.Count.EqualTo(1));
            Assert.That(events[0].Added, Is.Empty);
            Assert.That(events[0].Deleted, Is.Empty);
            Assert.That(events[0].Modified, Is.EqualTo(new[] { bWallId }));
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(a);
            RevitFamilyFixtureHarness.CloseDocument(central);
            if (b is null || !b.Equals(uiApplication.ActiveUIDocument?.Document)) {
                RevitFamilyFixtureHarness.CloseDocument(b);
                Directory.Delete(directory, true);
            } else {
                CloseActiveFixture(uiApplication, b, directory);
            }
        }
    }

    private static void CloseActiveFixture(UIApplication uiApplication, Document document, string directory) {
        // ReloadLatest can activate the local. Revit runs its own Close after the test callback returns.
        var application = uiApplication.Application;
        var close = RevitCommandId.LookupPostableCommandId(PostableCommand.Close);
        Assert.That(uiApplication.CanPostCommand(close), Is.True);
        Assert.That(document.IsModified, Is.False, "The active fixture must close without a save prompt.");
        int? closingId = null;
        void Closing(object? sender, DocumentClosingEventArgs args) {
            if (args.Document.Equals(document))
                closingId = args.DocumentId;
        }
        void Closed(object? sender, DocumentClosedEventArgs args) {
            if (args.DocumentId != closingId)
                return;
            Unsubscribe();
            Directory.Delete(directory, true);
        }
        void Unsubscribe() {
            application.DocumentClosing -= Closing;
            application.DocumentClosed -= Closed;
        }
        application.DocumentClosing += Closing;
        application.DocumentClosed += Closed;
        try {
            uiApplication.PostCommand(close);
        } catch {
            Unsubscribe();
            throw;
        }
    }

    private static void SaveCentral(Document document, string path) {
        using var options = new SaveAsOptions();
        using var worksharing = new WorksharingSaveAsOptions { SaveAsCentral = true };
        options.SetWorksharingOptions(worksharing);
        document.SaveAs(path, options);
    }

    private static string Ids(IEnumerable<ElementId> ids) => string.Join(",", ids.OrderBy(id => id.Value()));
}
