using Newtonsoft.Json.Linq;
using Pe.App.Host;
using Pe.Revit.FamilyFoundry.Verify;
using Pe.Revit.Operations;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.RevitData.Families;
using Pe.Shared.RevitData;

namespace Pe.Revit.Tests;

[TestFixture]
public sealed class FamilyUnnamedTypeTests {
    private const string FamilyName = "PE Unnamed Type";
    private UIApplication _ui = null!;

    [OneTimeSetUp]
    public void SetUp(UIApplication ui) => this._ui = ui;

    [Test]
    public void A_cell_edit_under_the_type_name_the_project_shows_writes_the_familys_only_unnamed_type() {
        var app = this._ui.Application;
        var directory = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory(nameof(FamilyUnnamedTypeTests));
        var project = RevitFamilyFixtureHarness.CreateProjectDocument(app);
        try {
            _ = Load(app, project, directory);
            var symbol = Symbols(project).Single();
            var native = NativeTypes(project);
            Assert.That(native, Is.EqualTo(new[] { " " }), "Revit names the only type of a family that never had one with one space");
            Assert.That(symbol.Name, Is.EqualTo(FamilyName), "the project shows that type under the family name");

            var filter = new LoadedFamiliesFilter { FamilyNames = [FamilyName] };
            var read = LoadedFamiliesReadTests.FreshRead(project, filter).Families.Single();
            Assert.That(read.TypeNames, Is.EqualTo(new[] { FamilyName }));
            Assert.That(LoadedFamiliesReadTests.ReadAuthored(project, filter).Single().TypeNames, Is.EqualTo(read.TypeNames),
                "the authored record names the type as the project does, so the matrix can reuse it");

            foreach (var value in new[] { "a", "b" }) {
                var patch = new JObject { ["patch"] = new JObject { ["types"] = new JObject { [read.TypeNames.Single()] = new JObject { ["Proof"] = value } } } }.ToString();
                var plan = FamilyFoundryBridgeOps.PlanFamilies(patch, project, [FamilyName]).Families.Single();
                var id = plan.FamilyId!.Value;
                var receipt = FamilyFoundryBridgeOps.ApplyFamilies(patch, new Dictionary<long, string> { [id] = plan.PlanHash }, project, null, null,
                    Path.Combine(directory, value), new Dictionary<long, string> { [id] = plan.FamilyName }).Receipts.Single();
                Assert.That(receipt.Success && receipt.Converged, Is.True, receipt.Error);
                Assert.That(plan.Changes.Select(c => (c.Section, c.Kind)), Is.EqualTo(new[] { ("types.cell", "Update") }), "the edit adds no type");
                var after = Symbols(project).Single();
                Assert.That((after.Id, after.Name, after.LookupParameter("Proof")?.AsString()), Is.EqualTo((symbol.Id, FamilyName, value)));
            }
        } finally { RevitFamilyFixtureHarness.CloseDocument(project); }
    }

    [Test]
    public void LoadTest_places_the_familys_only_unnamed_type() {
        var app = this._ui.Application;
        var directory = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory($"{nameof(FamilyUnnamedTypeTests)}-load");
        var project = RevitFamilyFixtureHarness.CreateProjectDocument(app);
        try {
            var family = project.EditFamily(Load(app, project, directory));
            try {
                var data = family.LoadTestFamily(new FamilyLoadTestRequest(Path.Combine(directory, "images"), Units: "in"), new ModelWrite(family));
                var row = data.Rows.Single();
                Assert.That((data.Units, row.Type, row.Error), Is.EqualTo(("in", FamilyName, (string?)null)));
                Assert.That(row.Id, Is.Not.Null);
                Assert.That(row.Extents, Is.Not.Null);
                Assert.That(row.Extents!.X, Is.EqualTo(24.0).Within(0.05));
                Assert.That(row.Extents.Y, Is.EqualTo(48.0).Within(0.05));
                Assert.That(row.Extents.Z, Is.EqualTo(48.0).Within(0.05));
                var metric = family.LoadTestFamily(new FamilyLoadTestRequest(Path.Combine(directory, "images-mm"), Units: "mm"), new ModelWrite(family));
                Assert.That(metric.Units, Is.EqualTo("mm"));
                Assert.That(metric.Rows.Single().Extents!.X, Is.EqualTo(609.6).Within(0.5));
                Assert.That(metric.Rows.Single().Extents!.Y, Is.EqualTo(1219.2).Within(0.5));
                Assert.That(metric.Rows.Single().MeasurementNote, Is.Null);
            } finally { _ = family.Close(false); }
        } finally { RevitFamilyFixtureHarness.CloseDocument(project); }
    }

    [Test]
    public void LoadTest_returns_null_extents_and_note_when_family_has_no_visible_solids() {
        var app = this._ui.Application;
        var directory = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory($"{nameof(FamilyUnnamedTypeTests)}-nosolid");
        var family = RevitFamilyFixtureHarness.CreateFamilyDocument(app, BuiltInCategory.OST_GenericModel, "PE Line Only");
        try {
            using (var t = new Transaction(family, "Line")) {
                _ = t.Start();
                using var plane = Plane.CreateByNormalAndOrigin(XYZ.BasisZ, XYZ.Zero);
                _ = family.FamilyCreate.NewModelCurve(Line.CreateBound(XYZ.Zero, new XYZ(2, 0, 0)), SketchPlane.Create(family, plane));
                Assert.That(t.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }
            var refusal = Assert.Throws<BridgeOperationException>(() =>
                _ = family.LoadTestFamily(new FamilyLoadTestRequest(Path.Combine(directory, "images-notypes"), Units: "in"), new ModelWrite(family)));
            Assert.That(refusal!.Issues.Select(i => i.Code), Does.Contain("NoTypes"));
            Assert.That(refusal.Message, Is.EqualTo("The family has no type yet. Add one with FamilyManager.NewType, then run this again."));
            using (var t = new Transaction(family, "Add type")) {
                _ = t.Start();
                _ = family.FamilyManager.NewType("LineOnly");
                Assert.That(t.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }
            var row = family.LoadTestFamily(new FamilyLoadTestRequest(Path.Combine(directory, "images"), Units: "in"), new ModelWrite(family)).Rows.Single();
            Assert.That((row.Type, row.Error), Is.EqualTo(("LineOnly", (string?)null)));
            Assert.That(row.Id, Is.Not.Null);
            Assert.That((row.Extents, row.Bounds), Is.EqualTo(((FamilyVerifyPoint?)null, (FamilyVerifyBounds?)null)));
            Assert.That(row.MeasurementNote, Does.Contain("No visible 3D solids"));
        } finally { RevitFamilyFixtureHarness.CloseDocument(family); }
    }

    private static List<FamilySymbol> Symbols(Document project) =>
        new FilteredElementCollector(project).OfClass(typeof(FamilySymbol)).Cast<FamilySymbol>().Where(s => s.Family.Name == FamilyName).ToList();

    private static List<string> NativeTypes(Document project) {
        var family = new FilteredElementCollector(project).OfClass(typeof(Family)).Cast<Family>().Single(f => f.Name == FamilyName);
        var document = project.EditFamily(family);
        try { return document.FamilyManager.Types.Cast<FamilyType>().Select(t => t.Name).ToList(); }
        finally { _ = document.Close(false); }
    }

    private static Family Load(Autodesk.Revit.ApplicationServices.Application app, Document project, string directory) {
        var familyDocument = RevitFamilyFixtureHarness.CreateFamilyDocument(app, BuiltInCategory.OST_GenericModel, FamilyName);
        string path;
        try {
            using (var t = new Transaction(familyDocument, "Seed")) {
                _ = t.Start();
                _ = familyDocument.FamilyManager.AddParameter("Proof", GroupTypeId.Data, SpecTypeId.String.Text, false);
                using var plane = Plane.CreateByNormalAndOrigin(XYZ.BasisZ, XYZ.Zero);
                var loop = new CurveArray();
                XYZ[] corners = [XYZ.Zero, new(2, 0, 0), new(2, 4, 0), new(0, 4, 0)];
                for (var i = 0; i < 4; i++) loop.Append(Line.CreateBound(corners[i], corners[(i + 1) % 4]));
                var profile = new CurveArrArray();
                profile.Append(loop);
                _ = familyDocument.FamilyCreate.NewExtrusion(true, profile, SketchPlane.Create(familyDocument, plane), 4);
                Assert.That(t.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }
            path = RevitFamilyFixtureHarness.SaveDocumentCopy(familyDocument, directory, FamilyName);
        } finally { RevitFamilyFixtureHarness.CloseDocument(familyDocument); }
        return RevitFamilyFixtureHarness.LoadFamilyIntoProject(app, project, path);
    }
}
