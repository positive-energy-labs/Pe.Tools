using Newtonsoft.Json.Linq;
using Pe.Revit.Scripting.Execution;
using Pe.Shared.HostContracts.Scripting;

namespace Pe.Revit.Tests;

/// <summary>
///     Compare returned element ids and failures with the document and Revit's own messages.
/// </summary>
[TestFixture]
public sealed class ScriptChangesTests {
    private const string TwoTransactions = """
        var level = new FilteredElementCollector(doc!).OfClass(typeof(Level)).FirstElementId();
        var ids = new List<long>();
        foreach (var y in new[] { 100.0, 105.0 }) {
            using var transaction = new Transaction(doc, $"Wall at {y}");
            _ = transaction.Start();
            ids.Add(Wall.Create(doc, Line.CreateBound(new XYZ(0, y, 0), new XYZ(10, y, 0)), level, false).Id.Value);
            WriteLine(transaction.Commit().ToString());
        }
        Result(new { walls = ids });
        """;

    [Test]
    public void An_explicit_group_answers_both_commits_and_one_undo_entry(UIApplication uiApplication) {
        var document = OpenBlankProject(uiApplication, "two-transactions");
        var before = Walls(document);

        var result = Run(uiApplication, document, "TransactGroup(\"Two walls\", () => { " + TwoTransactions + " });", "two-walls");

        var walls = JToken.FromObject(result.Data!)["walls"]!.Values<long>().ToList();
        Assert.Multiple(() => {
            Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.Succeeded), Words(result));
            Assert.That(result.Changes, Is.Not.Null);
            Assert.That(walls, Has.Count.EqualTo(2));
            Assert.That(result.Changes!.Added.Ids, Is.SupersetOf(walls), "both walls are in the added ids");
            Assert.That(result.Changes.Added.Total, Is.EqualTo(result.Changes.Added.Ids.Count));
            Assert.That(result.Changes.Transactions, Is.EqualTo(new[] { "Wall at 100", "Wall at 105" }));
            Assert.That(result.Changes.Kept, Is.True);
            Assert.That(result.Changes.Undo, Is.EqualTo("Two walls"));
            Assert.That(result.Changes.Ungrouped, Is.Null);
            Assert.That(result.Failures, Is.Empty);
            Assert.That(Walls(document), Is.EqualTo(before + 2));
        });
        TestContext.Out.WriteLine(result.Changes!.Summary);
    }

    // D5, found on a real session: a script's Transaction.Commit() answered RolledBack with no exception and no
    // words, because a handler outside the script rolled the failure back. Here the test failure guard is that handler.
    [Test]
    public void A_commit_revit_rolled_back_is_reported_in_revits_words(UIApplication uiApplication) =>
        CheckRejection(uiApplication, false);

    [Test]
    public void A_preview_still_reports_a_commit_rejected_by_Revit(UIApplication uiApplication) =>
        CheckRejection(uiApplication, true);

    private static void CheckRejection(UIApplication uiApplication, bool preview) {
        var document = OpenBlankProject(uiApplication, "rolled-back");
        var before = Walls(document);

        var result = Run(uiApplication, document, """
            var level = new FilteredElementCollector(doc!).OfClass(typeof(Level)).FirstElementId();
            var error = Autodesk.Revit.ApplicationServices.Application.GetFailureDefinitionRegistry().ListAllFailureDefinitions()
                .First(definition => definition.GetSeverity() == FailureSeverity.Error
                    && definition.IsResolutionApplicable(FailureResolutionType.DeleteElements));
            using var transaction = new Transaction(doc, "Doomed wall");
            _ = transaction.Start();
            var wall = Wall.Create(doc, Line.CreateBound(new XYZ(0, 200, 0), new XYZ(10, 200, 0)), level, false);
            var message = new FailureMessage(error.GetId());
            message.SetFailingElement(wall.Id);
            _ = doc.PostFailure(message);
            var wallId = wall.Id.Value;
            var status = transaction.Commit();
            Result(new { status = status.ToString(), wall = wallId, definition = error.GetId().Guid.ToString(), text = error.GetDescriptionText() });
            """, "doomed", preview);

        Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.Succeeded), Words(result));
        var data = JToken.FromObject(result.Data!);
        Assert.Multiple(() => {
            Assert.That(data.Value<string>("status"), Is.EqualTo("RolledBack"), "the script saw only a status");
            Assert.That(Walls(document), Is.EqualTo(before));
            Assert.That(result.Failures, Has.Count.EqualTo(1));
            Assert.That(result.Changes!.Added.Total + result.Changes.Modified.Total + result.Changes.Deleted.Total, Is.Zero);
            Assert.That(result.Changes.Undo, Is.Null);
        });
        var failure = result.Failures![0];
        var said = result.Changes!.Summary;
        Assert.Multiple(() => {
            Assert.That(failure.Message, Is.EqualTo(data.Value<string>("text")).And.Not.Empty);
            Assert.That(failure.Severity, Is.EqualTo("Error"));
            Assert.That(failure.DefinitionId, Is.EqualTo(data.Value<string>("definition")));
            Assert.That(failure.ElementIds, Is.EqualTo(new[] { data.Value<long>("wall") }));
            Assert.That(failure.Transaction, Is.EqualTo("Doomed wall"));
            Assert.That(failure.Outcome, Is.EqualTo(ScriptFailureOutcome.RolledBack));
            Assert.That(said, Does.Contain("Doomed wall").And.Contain(data.Value<string>("text")));
            Assert.That(result.Diagnostics.Any(diagnostic => diagnostic.Stage == "transaction"
                && diagnostic.Severity == ScriptDiagnosticSeverity.Warning && diagnostic.Message == said), Is.True, Words(result));
        });
        TestContext.Out.WriteLine(result.Changes!.Summary);
    }

    [Test]
    public void A_preview_answers_what_it_would_have_changed(UIApplication uiApplication) {
        var document = OpenBlankProject(uiApplication, "read-only");
        var name = document.ProjectInformation.Name;

        var result = Run(uiApplication, document, """Transact("Preview", () => doc!.ProjectInformation.Name = "__pe_would_change__");""", "would", rollback: true);

        Assert.Multiple(() => {
            Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.Succeeded), Words(result));
            Assert.That(document.ProjectInformation.Name, Is.EqualTo(name));
            Assert.That(result.Changes!.Kept, Is.False);
            Assert.That(result.Changes.Modified.Ids, Does.Contain(document.ProjectInformation.Id.Value));
            Assert.That(result.Changes.Transactions, Does.Contain("Preview"));
            Assert.That(result.Changes.Undo, Is.Null);
            Assert.That(result.Changes.Summary, Does.Contain("rolled back"));
        });
    }

    [Test]
    public void Transact_creates_a_named_undo_entry(UIApplication uiApplication) {
        var document = OpenBlankProject(uiApplication, "host-owned");

        var result = Run(uiApplication, document, """Transact("Rename", () => doc!.ProjectInformation.Name = "__pe_host_owned__");""", "rename");

        Assert.Multiple(() => {
            Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.Succeeded), Words(result));
            Assert.That(document.ProjectInformation.Name, Is.EqualTo("__pe_host_owned__"));
            Assert.That(result.Changes!.Modified.Ids, Does.Contain(document.ProjectInformation.Id.Value));
            Assert.That(result.Changes.Transactions, Is.EqualTo(new[] { "Rename" }));
            Assert.That(result.Changes.Undo, Is.EqualTo("Rename"));
        });
    }

    [Test]
    public void Native_SaveAs_persists_a_committed_edit(UIApplication uiApplication) {
        var document = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        var path = Path.Combine(RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory("script-save"), "Saved.rvt");
        try {
            var result = Run(uiApplication, document, $$"""
                Transact("Before SaveAs", () => doc!.ProjectInformation.Name = "Saved by script");
                doc!.SaveAs(@"{{path}}", new SaveAsOptions { OverwriteExistingFile = true });
                """, "save-as");
            Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.Succeeded), Words(result));
            Assert.That(document.PathName, Is.EqualTo(path));
        } finally { _ = document.Close(false); }
        var reopened = uiApplication.Application.OpenDocumentFile(path);
        try { Assert.That(reopened.ProjectInformation.Name, Is.EqualTo("Saved by script")); }
        finally { _ = reopened.Close(false); }
    }

    [Test]
    public void Project_save_and_overwrite_survive_close_and_reopen(UIApplication uiApplication) {
        var path = Path.Combine(RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory("script-replace"), "Existing.rvt");
        var document = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            document.SaveAs(path, new SaveAsOptions { OverwriteExistingFile = true });
            var save = Run(uiApplication, document, """
                Transact("Edit", () => doc!.ProjectInformation.Name = "Original");
                doc!.Save();
                """, "save");
            Assert.That(save.Status, Is.EqualTo(ScriptExecutionStatus.Succeeded), Words(save));
        } finally { _ = document.Close(false); }
        var original = uiApplication.Application.OpenDocumentFile(path);
        try { Assert.That(original.ProjectInformation.Name, Is.EqualTo("Original")); }
        finally { _ = original.Close(false); }

        var replacement = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            var overwrite = Run(uiApplication, replacement, $$"""
                Transact("Replace", () => doc!.ProjectInformation.Name = "Replacement");
                doc!.SaveAs(@"{{path}}", new SaveAsOptions { OverwriteExistingFile = true });
                """, "overwrite");
            Assert.That(overwrite.Status, Is.EqualTo(ScriptExecutionStatus.Succeeded), Words(overwrite));
        } finally { _ = replacement.Close(false); }
        var reopened = uiApplication.Application.OpenDocumentFile(path);
        try { Assert.That(reopened.ProjectInformation.Name, Is.EqualTo("Replacement")); }
        finally { _ = reopened.Close(false); }
    }

    [Test]
    public void Family_save_preserves_the_new_type(UIApplication uiApplication) {
        var path = Path.Combine(RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory("script-family"), "Saved.rfa");
        var family = RevitFamilyFixtureHarness.CreateFamilyDocument(uiApplication.Application, BuiltInCategory.OST_GenericModel, "Saved");
        try {
            family.SaveAs(path, new SaveAsOptions { OverwriteExistingFile = true });
            var result = Run(uiApplication, family, """
                Transact("Add type", () => doc!.FamilyManager.NewType("Script type"));
                doc!.Save();
                """, "save-family");
            Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.Succeeded), Words(result));
        } finally { _ = family.Close(false); }
        var reopened = uiApplication.Application.OpenDocumentFile(path);
        try { Assert.That(reopened.FamilyManager.Types.Cast<FamilyType>().Select(t => t.Name), Does.Contain("Script type")); }
        finally { _ = reopened.Close(false); }
    }

    [Test]
    public void A_read_only_document_can_be_read_without_opening_a_transaction(UIApplication uiApplication) {
        var document = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        ExecuteRevitScriptData? read = null;
        void Observe(object? sender, Autodesk.Revit.DB.Events.DocumentChangedEventArgs args) {
            if (read == null && args.GetDocument().Equals(document) && document.IsReadOnly)
                read = Run(uiApplication, document, """Result(new { IsReadOnly = doc!.IsReadOnly, doc.IsModifiable, doc.ProjectInformation.Name });""", "read-only");
        }
        uiApplication.Application.DocumentChanged += Observe;
        try {
            using var tx = new Transaction(document, "Trigger read-only event");
            _ = tx.Start();
            document.ProjectInformation.Name = "Read this";
            Assert.That(tx.Commit(), Is.EqualTo(TransactionStatus.Committed));
            Assert.That(read, Is.Not.Null, "Revit must have exposed a read-only document.");
            Assert.That(read!.Status, Is.EqualTo(ScriptExecutionStatus.Succeeded), Words(read));
            var data = JToken.FromObject(read.Data!);
            Assert.That(data.Value<bool>("IsReadOnly"), Is.True);
            Assert.That(data.Value<bool>("IsModifiable"), Is.False);
            Assert.That(data.Value<string>("Name"), Is.EqualTo("Read this"));
            Assert.That(read.Changes!.Transactions, Is.Empty);
        } finally {
            uiApplication.Application.DocumentChanged -= Observe;
            _ = document.Close(false);
        }
    }

    // The shape of a family heal: EditFamily and LoadFamily back, which Revit allows inside the run's undo group.
    [Test]
    public void A_family_round_trip_runs_inside_the_undo_group(UIApplication uiApplication) {
        var document = OpenBlankProject(uiApplication, "family-round-trip");
        if (new FilteredElementCollector(document).OfClass(typeof(Family)).Cast<Family>().All(family => !family.IsEditable))
            Assert.Ignore("The blank project carries no editable family.");

        var result = Run(uiApplication, document, """
            public sealed class RoundTrip : PeScriptContainer {
                public override void Execute() => TransactGroup("Family round-trip", () => {
                    var family = new FilteredElementCollector(doc!).OfClass(typeof(Family)).Cast<Family>().First(each => each.IsEditable);
                    var familyDocument = doc.EditFamily(family);
                    try {
                        using (var transaction = new Transaction(familyDocument, "Touch family")) {
                            _ = transaction.Start();
                            _ = familyDocument.FamilyManager.NewType("pe-round-trip-" + System.Guid.NewGuid().ToString("N"));
                            _ = transaction.Commit();
                        }
                        Result(new { loaded = familyDocument.LoadFamily(doc, new Overwrite())?.Name });
                    } finally { _ = familyDocument.Close(false); }
                });
                private sealed class Overwrite : IFamilyLoadOptions {
                    public bool OnFamilyFound(bool familyInUse, out bool overwriteParameterValues) { overwriteParameterValues = true; return true; }
                    public bool OnSharedFamilyFound(Family sharedFamily, bool familyInUse, out FamilySource source, out bool overwriteParameterValues) {
                        source = FamilySource.Family; overwriteParameterValues = true; return true;
                    }
                }
            }
            """, "round-trip");

        Assert.Multiple(() => {
            Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.Succeeded), Words(result));
            Assert.That(JToken.FromObject(result.Data!).Value<string>("loaded"), Is.Not.Null.And.Not.Empty);
            Assert.That(result.Changes!.Added.Total + result.Changes.Modified.Total, Is.GreaterThan(0), "the reload changed the project");
            Assert.That(result.Changes.Undo, Is.EqualTo("Family round-trip"), result.Changes.Summary);
        });
    }

    // A warning under Transact is read by its preprocessor and may reach the event too.
    // It is one failure, acknowledged, and its transaction goes on.
    [Test]
    public void A_warning_in_Transact_is_dismissed_once_and_the_write_is_kept(UIApplication uiApplication) =>
        CheckWarning(uiApplication, false);

    [Test]
    public void A_warning_in_a_preview_is_dismissed_before_the_outer_rollback(UIApplication uiApplication) =>
        CheckWarning(uiApplication, true);

    private static void CheckWarning(UIApplication uiApplication, bool preview) {
        var document = OpenBlankProject(uiApplication, "warning");
        var before = document.ProjectInformation.Name;

        var result = Run(uiApplication, document, """
            Transact("Warn", () => {
            doc!.ProjectInformation.Name = "__pe_warned__";
            var warning = Autodesk.Revit.ApplicationServices.Application.GetFailureDefinitionRegistry().ListAllFailureDefinitions()
                .First(definition => definition.GetSeverity() == FailureSeverity.Warning);
            var message = new FailureMessage(warning.GetId());
            message.SetFailingElement(doc.ProjectInformation.Id);
            _ = doc.PostFailure(message);
            Result(new { definition = warning.GetId().Guid.ToString() });
            });
            """, "warned", preview);

        Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.Succeeded), Words(result));
        Assert.Multiple(() => {
            Assert.That(document.ProjectInformation.Name, Is.EqualTo(preview ? before : "__pe_warned__"));
            Assert.That(result.Failures, Has.Count.EqualTo(1), string.Join(" | ", result.Failures!.Select(failure => $"{failure.Outcome} {failure.Message}")));
            Assert.That(result.Failures![0].Outcome, Is.EqualTo(ScriptFailureOutcome.Dismissed));
            Assert.That(result.Failures[0].Severity, Is.EqualTo("Warning"));
            Assert.That(result.Failures[0].DefinitionId, Is.EqualTo(JToken.FromObject(result.Data!).Value<string>("definition")));
            Assert.That(result.Changes!.Kept, Is.EqualTo(!preview));
            Assert.That(result.Changes.Modified.Ids, Does.Contain(document.ProjectInformation.Id.Value()));
            Assert.That(result.Changes.Overlapped, Is.False);
            Assert.That(result.Changes.Summary, Does.Not.Contain("Revit rolled back"));
            Assert.That(result.Changes.Summary.Contains("Changes rolled back"), Is.EqualTo(preview));
            Assert.That(result.Diagnostics.Select(d => d.Message), Has.None.Contain("Revit rolled back"));
        });
    }

    [Test]
    public void The_undo_group_changes_nothing_about_view_activation_view_close_and_image_export(UIApplication uiApplication) {
        const string script = """
            string Try(Action act) { try { act(); return "ok"; } catch (Exception e) { return $"{e.GetType().Name}: {e.Message}"; } }
            var start = uidoc!.ActiveView;
            var other = new FilteredElementCollector(doc!).OfClass(typeof(ViewPlan)).Cast<View>().First(view => !view.IsTemplate && view.Id != start.Id);
            using (var transaction = new Transaction(doc, "Probe change")) { _ = transaction.Start(); doc.ProjectInformation.Name = "__pe_probe__"; _ = transaction.Commit(); }
            var image = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "pe-probe-" + System.Guid.NewGuid().ToString("N"));
            Result(new {
                activate = Try(() => uidoc.ActiveView = other),
                close = Try(() => uidoc.GetOpenUIViews().First(view => view.ViewId == start.Id).Close()),
                export = Try(() => {
                    var options = new ImageExportOptions { FilePath = image, ExportRange = ExportRange.SetOfViews, ZoomType = ZoomFitType.FitToPage, PixelSize = 256 };
                    options.SetViewsAndSheets(new List<ElementId> { other.Id });
                    doc.ExportImage(options);
                })
            });
            """;
        JToken Answers(string name, string source) {
            var result = Run(uiApplication, OpenBlankProject(uiApplication, name), source, name);
            Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.Succeeded), Words(result));
            Assert.That(result.Changes!.Undo, Is.EqualTo(name == "views-grouped" ? "View group" : "Probe change"));
            TestContext.Out.WriteLine($"{name}: {JToken.FromObject(result.Data!).ToString(Newtonsoft.Json.Formatting.None)}");
            return JToken.FromObject(result.Data!);
        }

        var ungrouped = Answers("views-ungrouped", script);
        var grouped = Answers("views-grouped", "TransactGroup(\"View group\", () => {" + script + "});");

        Assert.That(grouped.ToString(), Is.EqualTo(ungrouped.ToString()), "the group refuses a call that runs without it");
    }

    private static ExecuteRevitScriptData Run(UIApplication uiApplication, Document document, string script, string name, bool rollback = false) =>
        RevitScriptExecutionService.CreateDefault(() => uiApplication).Execute(document,
            new ExecuteRevitScriptRequest(script, SourceName: name, Rollback: rollback), "changes-" + Guid.NewGuid().ToString("N"));

    private static int Walls(Document document) => new FilteredElementCollector(document).OfClass(typeof(Wall)).GetElementCount();

    private static string Words(ExecuteRevitScriptData result) =>
        string.Join("; ", result.Diagnostics.Select(diagnostic => $"{diagnostic.Stage} {diagnostic.Severity}: {diagnostic.Message}"));

    /// <summary>A blank project this test owns, saved under a temp folder and made the active document.</summary>
    private static Document OpenBlankProject(UIApplication uiApplication, string name) {
        var path = Path.Combine(RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory("script-changes-" + name), "Changes.rvt");
        var blank = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        blank.SaveAs(path, new SaveAsOptions { OverwriteExistingFile = true });
        _ = blank.Close(false);
        return uiApplication.OpenAndActivateDocument(path).Document;
    }
}
