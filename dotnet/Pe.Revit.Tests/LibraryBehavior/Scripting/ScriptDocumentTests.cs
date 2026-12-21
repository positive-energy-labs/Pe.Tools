using Pe.Revit.Loader.Documents;
using Pe.Revit.Global.Services.Host;
using Pe.Revit.Scripting.Execution;
using Pe.Shared.HostContracts.Scripting;

namespace Pe.Revit.Tests;

[TestFixture]
public sealed class ScriptDocumentTests {
    private const string Original = "__pe_original__";
    private const string SiblingChanged = "__pe_sibling_changed__";
    private const string TargetChanged = "__pe_target_changed__";

    private static string CommitOnSibling(string siblingTitle) => $$"""
        var sibling = app.Application.Documents.Cast<Document>().First(each => each.Title == "{{siblingTitle}}");
        using (var transaction = new Transaction(sibling, "Rename sibling")) {
            _ = transaction.Start();
            sibling.ProjectInformation.Name = "{{SiblingChanged}}";
            WriteLine("sibling commit " + transaction.Commit());
        }
        WriteLine("sibling inside " + sibling.ProjectInformation.Name);

        """;

    private const string CommitOnTarget =
        $"using (var own = new Transaction(doc, \"Rename target\")) {{ _ = own.Start(); doc!.ProjectInformation.Name = \"{TargetChanged}\"; _ = own.Commit(); }}";

    [Test]
    public void A_script_can_commit_in_two_documents(UIApplication uiApplication) => Verify(uiApplication, false);

    [Test]
    public void Preview_rolls_back_only_the_target_and_reports_the_other_write(UIApplication uiApplication) => Verify(uiApplication, true);

    private static void Verify(UIApplication uiApplication, bool preview) {
        using var tracker = new DocumentTracker(uiApplication);
        tracker.Observed += (tracked, change) => DocumentCacheMaintenance.Observe(tracked, change, false);
        var (target, sibling) = OpenPair(uiApplication);
        static bool Cached(Document doc) => DocShadow.For(doc).GetParameterEvidencePrimitives(doc, true).CacheHit;
        try {
            _ = Cached(target);
            _ = Cached(sibling);
            Assert.That(Cached(target) && Cached(sibling), Is.True);
            var result = Run(uiApplication, target, CommitOnSibling(sibling.Title) + CommitOnTarget, "both", preview);
            Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.Succeeded), Words(result));
            Assert.That(result.Output, Does.Contain("sibling commit Committed"));
            Assert.That(sibling.ProjectInformation.Name, Is.EqualTo(SiblingChanged));
            Assert.That(target.ProjectInformation.Name, Is.EqualTo(preview ? Original : TargetChanged));
            Assert.That(result.Failures, Is.Empty);
            var changes = result.Changes!;
            Assert.That(changes.DocumentKey, Is.EqualTo(PeDocumentIdentity.KeyOf(target).Value));
            Assert.That(changes.Kept, Is.EqualTo(!preview));
            Assert.That(changes.Modified.Ids, Does.Contain(target.ProjectInformation.Id.Value));
            Assert.That(changes.Transactions, Is.EqualTo(new[] { "Rename target" }));
            var other = changes.OtherDocuments!.Single();
            Assert.That(other.DocumentKey, Is.EqualTo(PeDocumentIdentity.KeyOf(sibling).Value));
            Assert.That(other.Transactions, Is.EqualTo(new[] { "Rename sibling" }));
            Assert.That(other.Kept, Is.True);
            Assert.That(Cached(target), Is.EqualTo(preview), "Only the previewed target was restored.");
            Assert.That(Cached(sibling), Is.False, "The sibling edit must invalidate its own cache.");
        } finally { _ = sibling.Close(false); }
    }

    [Test]
    public void A_document_opened_by_the_script_is_identified_and_keeps_its_commit(UIApplication uiApplication) {
        var (target, sibling) = OpenPair(uiApplication);
        var before = uiApplication.Application.Documents.Cast<Document>().ToList();

        var result = Run(uiApplication, target, """
            var opened = app.Application.NewProjectDocument(UnitSystem.Imperial);
            using (var transaction = new Transaction(opened, "Rename opened")) {
                _ = transaction.Start();
                opened.ProjectInformation.Name = "__pe_opened_by_run__";
                WriteLine("opened commit " + transaction.Commit());
            }
            """, "opens");

        var opened = uiApplication.Application.Documents.Cast<Document>().Single(each => before.All(known => !known.Equals(each)));
        try {
            Assert.Multiple(() => {
                Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.Succeeded), Words(result));
                Assert.That(result.Output, Does.Contain("opened commit Committed"));
                Assert.That(opened.ProjectInformation.Name, Is.EqualTo("__pe_opened_by_run__"), "the run's own document keeps its commit");
                Assert.That(result.Failures, Is.Empty);
                Assert.That(result.Changes!.OtherDocuments!.Single().DocumentKey, Is.EqualTo(PeDocumentIdentity.KeyOf(opened).Value));
                Assert.That(result.Changes.Summary, Does.Not.Contain("rolled back"));
                Assert.That(sibling.ProjectInformation.Name, Is.EqualTo(Original));
            });
        } finally {
            _ = opened.Close(false);
            _ = sibling.Close(false);
        }
    }

    private static ExecuteRevitScriptData Run(UIApplication uiApplication, Document document, string script, string name, bool rollback = false) =>
        RevitScriptExecutionService.CreateDefault(() => uiApplication).Execute(document,
            new ExecuteRevitScriptRequest(script, SourceName: name, Rollback: rollback), "multi-" + Guid.NewGuid().ToString("N"));

    private static string Words(ExecuteRevitScriptData result) =>
        string.Join("; ", result.Diagnostics.Select(diagnostic => $"{diagnostic.Stage} {diagnostic.Severity}: {diagnostic.Message}"));

    /// <summary>Two saved blank projects this test owns: the active target, and a sibling open beside it.</summary>
    private static (Document Target, Document Sibling) OpenPair(UIApplication uiApplication) {
        var token = Guid.NewGuid().ToString("N").Substring(0, 8);
        Document Open(string role, bool activate) {
            var path = Path.Combine(RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory("script-multi-" + role), $"Fence-{token}-{role}.rvt");
            var blank = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
            using (var transaction = new Transaction(blank, "Name the fixture")) {
                _ = transaction.Start();
                blank.ProjectInformation.Name = Original;
                _ = transaction.Commit();
            }
            blank.SaveAs(path, new SaveAsOptions { OverwriteExistingFile = true });
            _ = blank.Close(false);
            return activate ? uiApplication.OpenAndActivateDocument(path).Document : uiApplication.Application.OpenDocumentFile(path);
        }

        var sibling = Open("sibling", activate: false);
        return (Open("target", activate: true), sibling);
    }
}
