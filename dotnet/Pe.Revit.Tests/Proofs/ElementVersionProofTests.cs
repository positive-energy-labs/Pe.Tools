using Autodesk.Revit.DB.Structure;
using Pe.Revit.Extensions.FamDocument;
using System.IO;

namespace Pe.Revit.Tests;

/// <summary>Reads Revit's element versions and actual geometry around edits and saves.</summary>
public sealed class ElementVersionProofTests {
    private const string Depth = "Proof Extrusion Depth";

    [Test]
    public void TypeParameterEditVersionsTheSymbolAndBothInstances(UIApplication uiApplication) =>
        ObserveFamilyEdit(uiApplication, reload: false);

    [Test]
    public void FamilyReloadVersionsTheSymbolAndBothInstances(UIApplication uiApplication) =>
        ObserveFamilyEdit(uiApplication, reload: true);

    private static void ObserveFamilyEdit(UIApplication uiApplication, bool reload) {
        var application = uiApplication.Application;
        var directory = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory("element-version-family");
        Document? project = null, familyDocument = null;
        try {
            project = RevitFamilyFixtureHarness.CreateProjectDocument(application);
            familyDocument = RevitFamilyFixtureHarness.CreateFamilyDocument(application,
                BuiltInCategory.OST_GenericModel, "Version Box");
            Edit(familyDocument, "Create a box with type-driven depth", () => {
                var manager = familyDocument.FamilyManager;
                RevitFamilyFixtureHarness.EnsureFamilyType(familyDocument, "Version Box");
                var depth = manager.AddParameter(Depth, GroupTypeId.Geometry, SpecTypeId.Length, false);
                using var plane = Plane.CreateByNormalAndOrigin(XYZ.BasisZ, XYZ.Zero);
                var sketchPlane = SketchPlane.Create(familyDocument, plane);
                using var rectangle = new CurveArray();
                XYZ[] corners = [XYZ.Zero, new(2, 0, 0), new(2, 2, 0), new(0, 2, 0)];
                for (var i = 0; i < corners.Length; i++)
                    rectangle.Append(Line.CreateBound(corners[i], corners[(i + 1) % corners.Length]));
                using var profile = new CurveArrArray();
                profile.Append(rectangle);
                var extrusion = familyDocument.FamilyCreate.NewExtrusion(true, profile, sketchPlane, 2);
                manager.AssociateElementParameterToFamilyParameter(
                    extrusion.get_Parameter(BuiltInParameter.EXTRUSION_END_PARAM), depth);
                manager.Set(depth, 2.0);
            });
            familyDocument.SaveAs(Path.Combine(directory, "Version Box.rfa"));
            var family = familyDocument.LoadFamily(project);
            RevitFamilyFixtureHarness.CloseDocument(familyDocument);
            familyDocument = null;

            var symbol = (FamilySymbol)project.GetElement(family.GetFamilySymbolIds().Single());
            ElementId[] instanceIds = [];
            Edit(project, "Place two instances", () => {
                symbol.Activate();
                instanceIds = new[] { XYZ.Zero, new XYZ(12, 0, 0) }
                    .Select(point => project.Create.NewFamilyInstance(point, symbol, StructuralType.NonStructural).Id)
                    .ToArray();
            });
            project.SaveAs(Path.Combine(directory, "project.rvt"));

            Snapshot[] ReadInstances(string phase) => instanceIds
                .Select(id => Read(project.GetElement(id), phase)).ToArray();
            var before = ReadInstances("before");
            var symbolBefore = Read(symbol, "symbol before");
            if (reload) {
                familyDocument = project.EditFamily(family);
                Edit(familyDocument, "Change extrusion depth in the family", () => {
                    using var collector = new FilteredElementCollector(familyDocument);
                    var extrusion = collector.OfClass(typeof(Extrusion)).Cast<Extrusion>().Single();
                    extrusion.StartOffset = -2;
                });
                _ = familyDocument.LoadFamily(project, new DefaultFamilyLoadOptions());
                RevitFamilyFixtureHarness.CloseDocument(familyDocument);
                familyDocument = null;
            } else {
                Edit(project, "Set a new depth on the symbol", () =>
                    Assert.That(symbol.LookupParameter(Depth).Set(4.0), Is.True));
            }
            var edited = ReadInstances("edited");
            var symbolEdited = Read(project.GetElement(symbol.Id), "symbol edited");
            project.Save();
            var saved = ReadInstances("saved");
            var symbolSaved = Read(project.GetElement(symbol.Id), "symbol saved");

            for (var i = 0; i < before.Length; i++) {
                Assert.That(before[i].Volume, Is.EqualTo(8).Within(1e-6));
                Assert.That(edited[i].Volume, Is.EqualTo(16).Within(1e-6));
                Assert.That(saved[i].Volume, Is.EqualTo(edited[i].Volume).Within(1e-6));
                AssertVersionChange(before[i], edited[i], saved[i]);
            }
            AssertVersionChange(symbolBefore, symbolEdited, symbolSaved);
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(familyDocument);
            RevitFamilyFixtureHarness.CloseDocument(project);
            Directory.Delete(directory, true);
        }
    }

    [Test]
    public void WallOpeningReducesVolumeAndVersionsTheHost(UIApplication uiApplication) =>
        ObserveWallEdit(uiApplication, (document, wall) => {
            var opening = document.Create.NewOpening(wall, new XYZ(3, 0, 2), new XYZ(6, 0, 7));
            Assert.That(opening.Host.Id, Is.EqualTo(wall.Id));
        }, (before, edited) => Assert.That(edited.Volume, Is.LessThan(before.Volume)));

    [Test]
    public void MovingJoinedWallChangesSolidAndVersionsTheNeighbor(UIApplication uiApplication) {
        ElementId joinedId = ElementId.InvalidElementId;
        ObserveWallEdit(uiApplication, (document, wall) => {
            var joined = (Wall)document.GetElement(joinedId);
            var location = (LocationCurve)joined.Location;
            Assert.That(location.get_ElementsAtJoin(0).Cast<Element>().Select(element => element.Id), Does.Contain(wall.Id));
            ElementTransformUtils.MoveElement(document, joinedId, new XYZ(-2, 0, 0));
        }, (before, edited) => Assert.That(edited.Volume, Is.Not.EqualTo(before.Volume).Within(1e-6)),
        (document, wall, level) => {
            joinedId = CreateWall(document, level, new XYZ(12, 0, 0), new XYZ(12, 8, 0)).Id;
        });
    }

    [Test]
    public void MovingBaseLevelShiftsBoundsAndVersionsTheWall(UIApplication uiApplication) =>
        ObserveWallEdit(uiApplication, (document, wall) =>
            ((Level)document.GetElement(wall.LevelId)).Elevation += 3,
            (before, edited) => {
                Assert.That(edited.MinZ - before.MinZ, Is.EqualTo(3).Within(1e-6));
                Assert.That(edited.Volume, Is.EqualTo(before.Volume).Within(1e-6));
            });

    private static void ObserveWallEdit(UIApplication uiApplication, Action<Document, Wall> edit,
        Action<Snapshot, Snapshot> assertGeometry, Action<Document, Wall, Level>? prepare = null) {
        var directory = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory("element-version-wall");
        Document? document = null;
        try {
            document = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
            var wall = CreateFixtureWall(document, prepare);
            document.SaveAs(Path.Combine(directory, "wall.rvt"));
            var before = Read(wall, "before");
            Assert.That(before.Volume, Is.Positive);
            Edit(document, "Edit the wall's dependency", () => edit(document, wall));
            var edited = Read(wall, "edited");
            document.Save();
            var saved = Read(wall, "saved");
            assertGeometry(before, edited);
            Assert.That(saved with { Version = edited.Version }, Is.EqualTo(edited));
            AssertVersionChange(before, edited, saved);
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(document);
            Directory.Delete(directory, true);
        }
    }

    [Test]
    public void SecondUnsavedWallMoveReusesDocumentGuidAndRollbackRestoresSavedVersion(UIApplication uiApplication) {
        var directory = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory("element-version-rollback");
        Document? document = null;
        try {
            document = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
            var wall = CreateFixtureWall(document);
            document.SaveAs(Path.Combine(directory, "wall.rvt"));
            var before = Read(wall, "before");
            var id = wall.Id;
            void Move() => Edit(document, "Move the wall", () =>
                ElementTransformUtils.MoveElement(document, id, new XYZ(0, 2, 0)));

            Snapshot withinGroup;
            using (var group = new TransactionGroup(document, "Undo the first move")) {
                Assert.That(group.Start(), Is.EqualTo(TransactionStatus.Started));
                Move();
                withinGroup = Read(document.GetElement(id), "unsaved in group");
                Assert.That(withinGroup.Version, Is.EqualTo(CurrentDocumentGuid(document)));
                Assert.That(group.RollBack(), Is.EqualTo(TransactionStatus.RolledBack));
            }
            var rolledBack = Read(document.GetElement(id), "rolled back");
            Move();
            var first = Read(document.GetElement(id), "unsaved first");
            Assert.That(first.Version, Is.EqualTo(CurrentDocumentGuid(document)));
            Move();
            var second = Read(document.GetElement(id), "unsaved second");
            Assert.That(second.Version, Is.EqualTo(CurrentDocumentGuid(document)));
            document.Save();
            var saved = Read(document.GetElement(id), "saved");

            Assert.That(withinGroup.MinY - before.MinY, Is.EqualTo(2).Within(1e-6));
            Assert.That(rolledBack, Is.EqualTo(before));
            Assert.That(first.MinY - before.MinY, Is.EqualTo(2).Within(1e-6));
            Assert.That(second.MinY - first.MinY, Is.EqualTo(2).Within(1e-6));
            Assert.That(withinGroup.Version, Is.EqualTo(first.Version));
            Assert.That(first.Version, Is.Not.EqualTo(before.Version));
            // FOOTGUN: A second unsaved edit can change geometry without changing Element.VersionGuid.
            Assert.That(second.Version, Is.EqualTo(first.Version));
            Assert.That(saved, Is.EqualTo(second));
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(document);
            Directory.Delete(directory, true);
        }
    }

    private static Guid CurrentDocumentGuid(Document document) {
        using var version = Document.GetDocumentVersion(document);
        return version.VersionGUID;
    }

    internal static void AssertVersionChange(Snapshot before, Snapshot edited, Snapshot saved) {
        Assert.That(edited.Version, Is.Not.EqualTo(before.Version));
        Assert.That(saved.Version, Is.EqualTo(edited.Version));
    }

    internal static Wall CreateFixtureWall(Document document, Action<Document, Wall, Level>? prepare = null) {
        Wall wall = null!;
        Edit(document, "Build wall fixture", () => {
            var level = Level.Create(document, 0);
            wall = CreateWall(document, level, XYZ.Zero, new XYZ(12, 0, 0));
            prepare?.Invoke(document, wall, level);
        });
        return wall;
    }

    private static Wall CreateWall(Document document, Level level, XYZ start, XYZ end) {
        var type = new FilteredElementCollector(document).OfClass(typeof(WallType)).Cast<WallType>()
            .First(candidate => candidate.Kind == WallKind.Basic);
        return Wall.Create(document, Line.CreateBound(start, end), type.Id, level.Id, 10, 0, false, false);
    }

    internal static void Edit(Document document, string name, Action edit) {
        using var transaction = new Transaction(document, name);
        Assert.That(transaction.Start(), Is.EqualTo(TransactionStatus.Started));
        edit();
        Assert.That(transaction.Commit(), Is.EqualTo(TransactionStatus.Committed), name);
    }

    internal static Snapshot Read(Element element, string phase) {
        using var options = new Options();
        using var geometry = element.get_Geometry(options);
        using var bounds = element.get_BoundingBox(null);
        var snapshot = new Snapshot(element.VersionGuid,
            bounds?.Min.X, bounds?.Min.Y, bounds?.Min.Z,
            bounds?.Max.X, bounds?.Max.Y, bounds?.Max.Z, Volume(geometry));
        using var documentVersion = Document.GetDocumentVersion(element.Document);
        Console.WriteLine(FormattableString.Invariant(
            $"[PE_IDENTITY] {phase}, id {element.Id}, doc {documentVersion.VersionGUID:D}/{documentVersion.NumberOfSaves}: {snapshot}"));
        return snapshot;
    }

    private static double Volume(GeometryElement? geometry) => geometry?.Sum(item => item switch {
        Solid solid when solid.Faces.Size > 0 => solid.Volume,
        GeometryInstance instance => Volume(instance.GetInstanceGeometry()),
        _ => 0
    }) ?? 0;

    internal sealed record Snapshot(Guid Version, double? MinX, double? MinY, double? MinZ,
        double? MaxX, double? MaxY, double? MaxZ, double Volume);
}
