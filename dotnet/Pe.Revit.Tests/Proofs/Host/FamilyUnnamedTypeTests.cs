using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.App.Host;
using Pe.Revit.DocumentData.Families.Extraction;
using Pe.Shared.HostContracts.Operations;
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
            Console.WriteLine($"[PE_UNNAMED] project symbols=[{symbol.Name}] family types={JsonConvert.SerializeObject(native)}");
            Assert.That(native, Is.EqualTo(new[] { " " }), "Revit names the only type of a family that never had one with one space");
            Assert.That(symbol.Name, Is.EqualTo(FamilyName), "the project shows that type under the family name");

            var filter = new LoadedFamiliesFilter { FamilyNames = [FamilyName] };
            var read = LoadedFamiliesReadTests.FreshRead(project, filter).Families.Single();
            Console.WriteLine($"[PE_UNNAMED] matrix types={JsonConvert.SerializeObject(read.TypeNames)} proof={JsonConvert.SerializeObject(read.Parameters.Where(p => p.Definition.Identity.Name == "Proof").Select(p => p.ValuesPerType))}");
            Assert.That(read.TypeNames, Is.EqualTo(new[] { FamilyName }));

            foreach (var value in new[] { "a", "b" }) {
                var patch = new JObject { ["patch"] = new JObject { ["types"] = new JObject { [read.TypeNames.Single()] = new JObject { ["Proof"] = value } } } }.ToString();
                var plan = FamilyFoundryBridgeOps.PlanFamilies(patch, project, [FamilyName]).Families.Single();
                Console.WriteLine($"[PE_UNNAMED] plan={JsonConvert.SerializeObject(plan)}");
                var id = plan.FamilyId!.Value;
                var receipt = FamilyFoundryBridgeOps.ApplyFamilies(patch, new Dictionary<long, string> { [id] = plan.PlanHash }, project, null, null,
                    Path.Combine(directory, value), new Dictionary<long, string> { [id] = plan.FamilyName }).Receipts.Single();
                Console.WriteLine($"[PE_UNNAMED] receipt={JsonConvert.SerializeObject(receipt)}");
                Console.WriteLine($"[PE_UNNAMED] after symbols=[{string.Join("|", Symbols(project).Select(s => $"{s.Id.Value()}:{s.Name}={s.LookupParameter("Proof")?.AsString()}"))}] family types={JsonConvert.SerializeObject(NativeTypes(project))}");
                Assert.That(receipt.Success && receipt.Converged, Is.True, receipt.Error);
                Assert.That(plan.Changes.Select(c => (c.Section, c.Kind)), Is.EqualTo(new[] { ("types.cell", "Update") }), "the edit adds no type");
                var after = Symbols(project).Single();
                Assert.That((after.Id, after.Name, after.LookupParameter("Proof")?.AsString()), Is.EqualTo((symbol.Id, FamilyName, value)));
            }
        } finally { RevitFamilyFixtureHarness.CloseDocument(project); }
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
                Assert.That(t.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }
            path = RevitFamilyFixtureHarness.SaveDocumentCopy(familyDocument, directory, FamilyName);
        } finally { RevitFamilyFixtureHarness.CloseDocument(familyDocument); }
        return RevitFamilyFixtureHarness.LoadFamilyIntoProject(app, project, path);
    }
}
