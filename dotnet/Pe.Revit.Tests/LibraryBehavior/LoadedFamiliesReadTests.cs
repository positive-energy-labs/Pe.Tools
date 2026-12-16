using Autodesk.Revit.DB.Structure;
using Newtonsoft.Json;
using Pe.Revit.DocumentData.Families.Extraction;
using Pe.Revit.Loader.Documents;
using Pe.Revit.DocumentData.Families.Loaded.Collectors;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Families;

namespace Pe.Revit.Tests;

[TestFixture]
public sealed class LoadedFamiliesReadTests {
    private UIApplication _ui = null!;
    [OneTimeSetUp] public void SetUp(UIApplication ui) => this._ui = ui;

    [Test]
    public void Bounded_reads_equal_the_matrix_and_preserve_the_saved_revision_boundary() {
        var project = RevitFamilyFixtureHarness.CreateProjectDocument(this._ui.Application);
        try {
            var family = RevitFamilyFixtureHarness.LoadFamilyFixtureIntoProject(this._ui.Application, project,
                Path.Combine("TagLabels", "Tag_Zone.rfa"));
            var filter = new LoadedFamiliesFilter { FamilyNames = [family.Name] };
            var output = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory(nameof(LoadedFamiliesReadTests));
            var path = Path.Combine(output, "source.rvt");
            project.SaveAs(path, new SaveAsOptions { OverwriteExistingFile = true });
            var prepared = project.PrepareFamilyRead(filter);
            Assert.That(prepared.Families, Is.Empty, "Prepare returns authored snapshots only, never matrix output records.");
            Assert.That(prepared.Source!.CopyPath, Is.EqualTo(path));
            Assert.That(prepared.Source.Families.Single().FamilyUniqueId, Is.EqualTo(family.UniqueId));
            var extracted = project.ReadLoadedFamilySnapshot(family.Id.Value());
            Assert.That(extracted.Families, Is.Empty, "Extract returns authored snapshots only, never matrix output records.");
            var budget = new RevitDataOutputBudget { MaxEntries = 100, MaxSamplesPerEntry = 1000 };
            var serial = LoadedFamiliesMatrixCollector.Collect(project, filter, budget: budget, includeTempPlacement: false);
            Assert.That(serial.AuthoredSnapshots, Is.Null, "Matrix returns project-enriched Families only, never AuthoredSnapshots.");
            var supplied = project.WithFamilySnapshots(extracted.AuthoredSnapshots!, new EmptyCache());
            var bounded = LoadedFamiliesMatrixCollector.Collect(project, filter, budget: budget,
                includeTempPlacement: false, snapshotCache: supplied);
            Assert.That(JsonConvert.SerializeObject(bounded), Is.EqualTo(JsonConvert.SerializeObject(serial)));
            Assert.That(() => project.WithFamilySnapshots([extracted.AuthoredSnapshots!.Single() with { FamilyUniqueId = "foreign" }], new EmptyCache()),
                Throws.InvalidOperationException);
            using (var group = new TransactionGroup(project, "read evaluation")) {
                group.Start();
                using (var transaction = new Transaction(project, "temporary project value")) {
                    transaction.Start();
                    project.ProjectInformation.Name = "temporary";
                    var temporarySymbol = (FamilySymbol)project.GetElement(family.GetFamilySymbolIds().First());
                    if (!temporarySymbol.IsActive) temporarySymbol.Activate();
                    project.Regenerate();
                    transaction.Commit();
                }
                group.RollBack();
            }
            Assert.That(project.IsModified, Is.False);
            var afterRollback = project.PrepareFamilyRead(filter).Source!;
            Assert.That(afterRollback.CopyPath, Is.EqualTo(path));
            Assert.That(afterRollback.Version, Is.EqualTo(prepared.Source.Version));
            using (var transaction = new Transaction(project, "unsaved change")) {
                transaction.Start(); project.ProjectInformation.Name = "unsaved"; transaction.Commit();
            }
            Assert.That(project.PrepareFamilyRead(filter).Source!.CopyPath, Is.Null);
            Assert.That(project.PrepareFamilyRead(filter).Source!.CopyRefusal, Does.Contain("unsaved"));
            project.Save();
            Assert.That(project.PrepareFamilyRead(filter).Source!.Version, Is.EqualTo(prepared.Source.Version),
                "Unrelated project metadata is not worker input.");
            using (var transaction = new Transaction(project, "change family type")) {
                transaction.Start();
                var symbol = (FamilySymbol)project.GetElement(family.GetFamilySymbolIds().First());
                symbol.Name += " - changed";
                transaction.Commit();
            }
            project.Save();
            Assert.That(project.PrepareFamilyRead(filter).Source!.Version, Is.Not.EqualTo(prepared.Source.Version),
                "A saved type edit must change the worker input identity.");
        } finally { RevitFamilyFixtureHarness.CloseDocument(project); }
    }

    /// <summary>
    ///     Each edit's Check verdict over the SDK history must lead to the reading a fresh Prepare/Extract/Matrix
    ///     produces: Unaffected reuses the prior reading; Counts keeps every authored record, so a Matrix over the
    ///     records extracted before the edit (what the shadow still serves) equals a fresh read. A reading's own
    ///     records are Matrix output, never authored input (mk-j3-1).
    /// </summary>
    [Test]
    public void Check_verdicts_lead_to_the_reading_a_fresh_read_produces() {
        var application = this._ui.Application;
        using var tracker = new DocumentTracker(this._ui);
        var project = RevitFamilyFixtureHarness.CreateProjectDocument(application);
        try {
            var output = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory(nameof(LoadedFamiliesReadTests));
            var first = LoadBox(application, project, output, "PE Relevance A");
            var second = LoadBox(application, project, output, "PE Relevance B");
            FamilySymbol Symbol(Family family) => (FamilySymbol)project.GetElement(family.GetFamilySymbolIds().First());
            var level = new FilteredElementCollector(project).OfClass(typeof(Level)).Cast<Level>().First();
            Edit(project, "activate", () => {
                foreach (var symbol in new[] { Symbol(first), Symbol(second) }.Where(symbol => !symbol.IsActive))
                    symbol.Activate();
            });
            var filter = new LoadedFamiliesFilter { FamilyNames = [first.Name, second.Name] };
            var authored = ReadAuthored(project, filter);
            var prior = Matrix(project, filter, authored);
            var basis = PeDocumentIdentity.Observe(project);
            FamilyInstance placed = null!;

            void Step(string edit, FamiliesRelevanceVerdict expected, long[] familyIds, Action act) {
                act();
                var after = PeDocumentIdentity.Observe(project);
                var check = FamiliesRelevance.Check(project, basis);
                var freshAuthored = ReadAuthored(project, filter);
                var fresh = Matrix(project, filter, freshAuthored);
                var reused = expected switch {
                    FamiliesRelevanceVerdict.Unaffected => prior,
                    FamiliesRelevanceVerdict.Counts => Matrix(project, filter, authored),
                    _ => null
                };
                Assert.Multiple(() => {
                    Assert.That(check.Verdict, Is.EqualTo(expected), $"{edit}: {check.Reason}");
                    Assert.That(check.FamilyIds, Is.EqualTo(familyIds), edit);
                    Assert.That(check.Span.Before, Is.EqualTo(basis.ToWire()), $"{edit}: span starts at the prior basis");
                    Assert.That(check.Span.After, Is.EqualTo(after.ToWire()), $"{edit}: span ends at the current basis");
                    if (reused != null)
                        Assert.That(JsonConvert.SerializeObject(reused), Is.EqualTo(JsonConvert.SerializeObject(fresh)),
                            $"{edit}: the {expected} reading differs from a fresh read");
                });
                (authored, prior, basis) = (freshAuthored, fresh, after);
            }

            // An edit whose elements Revit may or may not list: it must never read as Unaffected, and a Counts
            // reading must still equal a fresh one.
            void Refreshes(string edit, Action act) {
                act();
                var check = FamiliesRelevance.Check(project, basis);
                var fresh = FreshRead(project, filter);
                Assert.That(check.Verdict, Is.Not.EqualTo(FamiliesRelevanceVerdict.Unaffected), $"{edit}: {check.Reason}");
                if (check.Verdict == FamiliesRelevanceVerdict.Counts)
                    Assert.That(JsonConvert.SerializeObject(Matrix(project, filter, authored)), Is.EqualTo(JsonConvert.SerializeObject(fresh)), edit);
                (authored, prior, basis) = (ReadAuthored(project, filter), fresh, PeDocumentIdentity.Observe(project));
            }

            Step("place an instance in empty space", FamiliesRelevanceVerdict.Counts, [], () => Edit(project, "place",
                () => placed = project.Create.NewFamilyInstance(new XYZ(100, 100, 0), Symbol(first), level, StructuralType.NonStructural)));
            Step("retype the instance to the other family", FamiliesRelevanceVerdict.Counts, [],
                () => Edit(project, "retype", () => placed.Symbol = Symbol(second)));
            Step("edit a type parameter", FamiliesRelevanceVerdict.Authored, [first.Id.Value()], () => Edit(project, "type parameter",
                () => Symbol(first).get_Parameter(BuiltInParameter.ALL_MODEL_DESCRIPTION).Set("relevance")));
            Step("delete the instance", FamiliesRelevanceVerdict.Counts, [], () => Edit(project, "delete", () => project.Delete(placed.Id)));
            // Unaffected is earned by kind (FamiliesRelevance.ClassifyElement): project values a matrix can read
            // (project info, level and material names, display units) refresh; a wall move does not.
            Wall wall = null!;
            void Settle(Action act) {
                act();
                (authored, prior, basis) = (ReadAuthored(project, filter), FreshRead(project, filter), PeDocumentIdentity.Observe(project));
            }
            Settle(() => Edit(project, "wall", () => wall = Wall.Create(project,
                Line.CreateBound(new XYZ(200, 0, 0), new XYZ(220, 0, 0)), level.Id, false)));
            Step("move a wall no family hosts", FamiliesRelevanceVerdict.Unaffected, [],
                () => Edit(project, "move wall", () => ElementTransformUtils.MoveElement(project, wall.Id, new XYZ(0, 5, 0))));
            Step("rename the project", FamiliesRelevanceVerdict.Counts, [],
                () => Edit(project, "project name", () => project.ProjectInformation.Name = "relevance"));
            Step("rename a level", FamiliesRelevanceVerdict.Counts, [],
                () => Edit(project, "level name", () => level.Name = "Relevance Level"));
            Material material = null!;
            Settle(() => Edit(project, "material", () => material = (Material)project.GetElement(Material.Create(project, "Relevance Material"))));
            Step("rename a material", FamiliesRelevanceVerdict.Counts, [],
                () => Edit(project, "material name", () => material.Name = "Relevance Material Renamed"));
            var units = project.GetUnits();
            var length = units.GetFormatOptions(SpecTypeId.Length);
            var nextUnit = length.GetUnitTypeId() == UnitTypeId.Millimeters ? UnitTypeId.Feet : UnitTypeId.Millimeters;
            Refreshes("change project length units", () => Edit(project, "units", () => {
                units.SetFormatOptions(SpecTypeId.Length, new FormatOptions(nextUnit));
                project.SetUnits(units);
            }));

            // An empty group rollback either moves nothing (an empty span, unaffected) or names no elements
            // (unknown). It is never read as a family or count change.
            using (var group = new TransactionGroup(project, "empty")) {
                group.Start();
                group.RollBack();
            }
            var empty = FamiliesRelevance.Check(project, basis);
            Assert.That(empty.Verdict, Is.EqualTo(empty.Span.After == empty.Span.Before
                ? FamiliesRelevanceVerdict.Unaffected
                : FamiliesRelevanceVerdict.Unknown), empty.Reason);

            // A rolled-back authored edit must never read as unaffected.
            using (var group = new TransactionGroup(project, "rolled back")) {
                group.Start();
                Edit(project, "type parameter", () => Symbol(second).get_Parameter(BuiltInParameter.ALL_MODEL_DESCRIPTION).Set("gone"));
                group.RollBack();
            }
            var rolledBack = FamiliesRelevance.Check(project, basis);
            Assert.That(rolledBack.Verdict, Is.AnyOf(FamiliesRelevanceVerdict.Authored, FamiliesRelevanceVerdict.Unknown),
                rolledBack.Reason);
            Assert.That(JsonConvert.SerializeObject(FreshRead(project, filter)), Is.EqualTo(JsonConvert.SerializeObject(prior)));
        } finally { RevitFamilyFixtureHarness.CloseDocument(project); }
    }

    private static readonly RevitDataOutputBudget Budget = new() { MaxEntries = 100, MaxSamplesPerEntry = 1000 };

    internal static LoadedFamiliesMatrixData FreshRead(Document project, LoadedFamiliesFilter filter) =>
        Matrix(project, filter, ReadAuthored(project, filter));

    /// <summary>The authored snapshots a fresh Prepare/Extract yields: the only type a Matrix takes as snapshots.</summary>
    internal static IReadOnlyList<AuthoredFamilySnapshot> ReadAuthored(Document project, LoadedFamiliesFilter filter) =>
        project.PrepareFamilyRead(filter).Source!.Families
            .Select(family => project.ReadLoadedFamilySnapshot(family.FamilyId).AuthoredSnapshots!.Single()).ToList();

    internal static LoadedFamiliesMatrixData Matrix(Document project, LoadedFamiliesFilter filter,
        IReadOnlyList<AuthoredFamilySnapshot> records) =>
        LoadedFamiliesMatrixCollector.Collect(project, filter, budget: Budget, includeTempPlacement: false,
            snapshotCache: project.WithFamilySnapshots(records, new EmptyCache()));

    private static void Edit(Document project, string name, Action act) {
        using var transaction = new Transaction(project, name);
        transaction.Start();
        act();
        transaction.Commit();
    }

    internal static Family LoadBox(Application application, Document project, string output, string name) {
        var path = Path.Combine(output, name + ".rfa");
        var family = RevitFamilyFixtureHarness.CreateFamilyDocument(application, BuiltInCategory.OST_GenericModel, name);
        try {
            family.SaveAs(path, new SaveAsOptions { OverwriteExistingFile = true });
        } finally { RevitFamilyFixtureHarness.CloseDocument(family); }
        return RevitFamilyFixtureHarness.LoadFamilyIntoProject(application, project, path);
    }

    private sealed class EmptyCache : IFamilySnapshotCache {
        public bool TryGet(long id, out AuthoredFamilySnapshot record) { record = null!; return false; }
        public void Store(AuthoredFamilySnapshot record) { }
    }
}
