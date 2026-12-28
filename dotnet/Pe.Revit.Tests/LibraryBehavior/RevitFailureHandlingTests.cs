using Pe.Revit.Failures;
using Pe.Revit.Public.Db;

namespace Pe.Revit.Tests;

[TestFixture]
public sealed class RevitFailureHandlingTests {
    [Test]
    public void Commit_with_warning_suppresses_dialog_and_captures_description(UIApplication uiApplication) {
        var application = uiApplication.Application;
        var document = RevitFamilyFixtureHarness.CreateProjectDocument(application);

        try {
            var level = new FilteredElementCollector(document)
                .OfClass(typeof(Level))
                .Cast<Level>()
                .First();
            var diagnostics = new List<(bool IsError, string Message)>();

            using (var transaction = DocumentTx.Begin(document, "Create overlapping walls", DocumentTx.RejectErrors)) {
                var line = Line.CreateBound(XYZ.Zero, new XYZ(10, 0, 0));
                _ = Wall.Create(document, line, level.Id, false);
                _ = Wall.Create(document, line, level.Id, false);
                var result = transaction.Commit();
                Assert.That(result.Committed, Is.True);
                foreach (var failure in result.Failures)
                    diagnostics.Add((failure.Severity == "Error", $"Acknowledged warning: {failure.Description}"));
            }

            Assert.That(diagnostics, Is.Not.Empty);
            Assert.That(diagnostics.All(entry => !entry.IsError), Is.True);
            Assert.That(diagnostics.Any(entry => entry.Message.StartsWith("Acknowledged warning:", StringComparison.Ordinal)),
                Is.True);
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(document);
        }
    }
}
