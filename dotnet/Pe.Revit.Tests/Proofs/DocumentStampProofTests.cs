using System.IO;
using static Pe.Revit.Tests.ElementVersionProofTests;

namespace Pe.Revit.Tests;

/// <summary>Reads the document stamps Revit exposes in memory and on disk.</summary>
public sealed class DocumentStampProofTests {
    [Test]
    public void EditedSavesAdvanceCountAndSameProcessReopenMatchesClosedFileStamp(UIApplication uiApplication) {
        var application = uiApplication.Application;
        var directory = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory("document-stamp-saves");
        var path = Path.Combine(directory, "saves.rvt");
        Document? document = null;
        try {
            document = RevitFamilyFixtureHarness.CreateProjectDocument(application);
            var wall = CreateFixtureWall(document);
            var uniqueId = wall.UniqueId;
            document.SaveAs(path);
            var firstSave = OpenStamp(document, "first save");
            MoveAndSave(document, wall, 2);
            var secondSave = OpenStamp(document, "second save");
            var lastWall = MoveAndSave(document, wall, 2);
            var thirdSave = OpenStamp(document, "third save");
            RevitFamilyFixtureHarness.CloseDocument(document);
            document = null;

            var onDisk = DiskStamp(path);
            document = application.OpenDocumentFile(path);
            var reopened = OpenStamp(document, "reopened");
            Assert.That(Read(document.GetElement(uniqueId), "wall reopened"), Is.EqualTo(lastWall));
            Assert.That(secondSave.Saves, Is.EqualTo(firstSave.Saves + 1));
            Assert.That(thirdSave.Saves, Is.EqualTo(secondSave.Saves + 1));
            Assert.That(secondSave.Guid, Is.Not.EqualTo(firstSave.Guid));
            Assert.That(thirdSave.Guid, Is.Not.EqualTo(secondSave.Guid));
            Assert.That(reopened, Is.EqualTo(thirdSave));
            Assert.That(onDisk, Is.EqualTo(thirdSave));
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(document);
            Directory.Delete(directory, true);
        }
    }

    [Test]
    public void ByteCopyPreservesElementVersionsAndDivergentSavesSeparateDocumentGuids(UIApplication uiApplication) {
        var application = uiApplication.Application;
        var directory = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory("document-stamp-copy");
        var originalPath = Path.Combine(directory, "original.rvt");
        var copyPath = Path.Combine(directory, "copy.rvt");
        Document? original = null, copy = null;
        try {
            original = RevitFamilyFixtureHarness.CreateProjectDocument(application);
            var uniqueId = CreateFixtureWall(original).UniqueId;
            original.SaveAs(originalPath);
            RevitFamilyFixtureHarness.CloseDocument(original);
            original = null;
            File.Copy(originalPath, copyPath);
            var originalBefore = DiskStamp(originalPath);
            var copyBefore = DiskStamp(copyPath);
            original = application.OpenDocumentFile(originalPath);
            copy = application.OpenDocumentFile(copyPath);
            Assert.That(OpenStamp(original, "original opened"), Is.EqualTo(originalBefore));
            Assert.That(OpenStamp(copy, "copy opened"), Is.EqualTo(copyBefore));

            var originalVersions = Versions(original);
            var copyVersions = Versions(copy);
            var originalOnly = originalVersions.Keys.Except(copyVersions.Keys).ToArray();
            var copyOnly = copyVersions.Keys.Except(originalVersions.Keys).ToArray();
            var mismatched = originalVersions.Keys.Intersect(copyVersions.Keys)
                .Where(id => originalVersions[id] != copyVersions[id]).ToArray();
            Console.WriteLine(
                $"[PE_IDENTITY] Original/copy elements {originalVersions.Count}/{copyVersions.Count}, unique IDs only in original/copy {originalOnly.Length}/{copyOnly.Length}, different versions {mismatched.Length}");
            foreach (var id in mismatched)
                Console.WriteLine($"[PE_IDENTITY] Different version at {id}: {originalVersions[id]:D} / {copyVersions[id]:D}");
            Assert.That(originalOnly, Is.Empty);
            Assert.That(copyOnly, Is.Empty);
            Assert.That(mismatched, Is.Empty);
            Assert.That(copyVersions.ContainsKey(uniqueId), Is.True);

            var originalWall = MoveAndSave(original, original.GetElement(uniqueId), 2);
            var copyWall = MoveAndSave(copy, copy.GetElement(uniqueId), 4);
            var originalSaved = OpenStamp(original, "original saved");
            var copySaved = OpenStamp(copy, "copy saved");
            RevitFamilyFixtureHarness.CloseDocument(copy);
            copy = null;
            RevitFamilyFixtureHarness.CloseDocument(original);
            original = null;
            var originalDisk = DiskStamp(originalPath);
            var copyDisk = DiskStamp(copyPath);

            Assert.That(copyBefore, Is.EqualTo(originalBefore));
            Assert.That(originalSaved.Saves, Is.EqualTo(originalBefore.Saves + 1));
            Assert.That(copySaved.Saves, Is.EqualTo(originalSaved.Saves));
            Assert.That(originalDisk, Is.EqualTo(originalSaved));
            Assert.That(copyDisk, Is.EqualTo(copySaved));
            Assert.That(copyDisk.Guid, Is.Not.EqualTo(originalDisk.Guid));
            Assert.That(copyWall.Version, Is.Not.EqualTo(originalWall.Version));
            Assert.That(copyWall.MinY - originalWall.MinY, Is.EqualTo(2).Within(1e-6));
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(copy);
            RevitFamilyFixtureHarness.CloseDocument(original);
            Directory.Delete(directory, true);
        }
    }

    private static Dictionary<string, Guid> Versions(Document document) {
        using var collector = new FilteredElementCollector(document);
        using var filter = new LogicalOrFilter(new ElementIsElementTypeFilter(), new ElementIsElementTypeFilter(true));
        return collector.WherePasses(filter).ToDictionary(element => element.UniqueId, element => element.VersionGuid);
    }

    private static Snapshot MoveAndSave(Document document, Element element, double feet) {
        var id = element.Id;
        var before = Read(element, $"{document.Title} before move");
        Edit(document, "Move the wall", () => ElementTransformUtils.MoveElement(document, id, new XYZ(0, feet, 0)));
        var edited = Read(document.GetElement(id), $"{document.Title} after move");
        document.Save();
        var saved = Read(document.GetElement(id), $"{document.Title} after save");
        Assert.That(edited.MinY - before.MinY, Is.EqualTo(feet).Within(1e-6));
        Assert.That(saved with { Version = edited.Version }, Is.EqualTo(edited));
        AssertVersionChange(before, edited, saved);
        return saved;
    }

    private static Stamp OpenStamp(Document document, string phase) {
        using var version = Document.GetDocumentVersion(document);
        return ReadStamp(version, phase);
    }

    private static Stamp DiskStamp(string path) {
        using var info = BasicFileInfo.Extract(path);
        using var version = info.GetDocumentVersion();
        return ReadStamp(version, $"closed file {Path.GetFileName(path)}");
    }

    private static Stamp ReadStamp(DocumentVersion version, string phase) {
        var stamp = new Stamp(version.VersionGUID, version.NumberOfSaves);
        Console.WriteLine($"[PE_IDENTITY] {phase}: {stamp}");
        return stamp;
    }

    private sealed record Stamp(Guid Guid, int Saves);
}
