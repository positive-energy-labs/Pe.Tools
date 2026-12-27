using Pe.Revit.DocumentData.Families.Extraction;

namespace Pe.Revit.Tests;

[TestFixture]
public sealed class FamilyNotEditableTests {
    private UIApplication _ui = null!;

    [OneTimeSetUp]
    public void SetUp(UIApplication ui) => this._ui = ui;

    [Test]
    public void A_family_Revit_never_lets_anyone_edit_has_its_own_error_code() {
        var project = RevitFamilyFixtureHarness.CreateProjectDocument(this._ui.Application);
        try {
            var families = new FilteredElementCollector(project).OfClass(typeof(Family)).Cast<Family>()
                .Where(family => !family.IsInPlace && !family.IsEditable).ToList();
            Console.WriteLine($"[PE_FAMILY_NOT_EDITABLE] count={families.Count} categories={string.Join(", ", families.Select(family => family.FamilyCategory?.Name).Distinct())}");
            if (families.Count == 0) Assert.Ignore("The default project has no family that cannot be edited; use one with a curtain wall.");
            foreach (var family in families) {
                var name = family.Name;
                var snapshot = FamilySnapshotExtractor.ExtractFromProjectFamily(project, family);
                Assert.That(snapshot.IsPartial, Is.True, name);
                Assert.That(snapshot.Issues.Where(issue => issue.Severity == RevitDataIssueSeverity.Error).Select(issue => issue.Code),
                    Is.EqualTo(new[] { "FamilyNotEditable" }), name);
            }
        } finally { RevitFamilyFixtureHarness.CloseDocument(project); }
    }
}
