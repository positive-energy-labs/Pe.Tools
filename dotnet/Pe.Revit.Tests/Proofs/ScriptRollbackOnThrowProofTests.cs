using Pe.Revit.Global.Services.Host;
using PeSdk.Public.Wire;
using Pe.Shared.HostContracts.Bridge;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.RevitData.Rehearsal;

namespace Pe.Revit.Tests;

public sealed partial class ScriptRunProofTests {
    private const string LoadFamily = """
        using (var t = new Transaction(doc, "Proof 2 load family")) {
            _ = t.Start();
            var loaded = doc.LoadFamily(@"FAMILY_PATH", out var family);
            WriteLine("LoadFamily: " + loaded + " " + family?.Name);
            WriteLine("commit 2: " + t.Commit());
        }
        """;

    private const string RoundTrip = """
        public sealed class RoundTrip : PeScriptContainer {
            public override void Execute() => TransactGroup("Family round-trip", () => {
                var level = new FilteredElementCollector(doc!).OfClass(typeof(Level)).FirstElementId();
                using (var t = new Transaction(doc, "Proof 1 add wall")) {
                    _ = t.Start();
                    _ = Wall.Create(doc, Line.CreateBound(new XYZ(0, 100, 0), new XYZ(10, 100, 0)), level, false);
                    WriteLine("commit 1: " + t.Commit());
                }
                var family = new FilteredElementCollector(doc).OfClass(typeof(Family)).Cast<Family>().First(each => each.Name == "PeProofFam");
                var familyDocument = doc.EditFamily(family);
                try {
                    using (var t = new Transaction(familyDocument, "Proof touch family")) {
                        _ = t.Start();
                        _ = familyDocument.FamilyManager.NewType("proof-type");
                        WriteLine("family commit: " + t.Commit());
                    }
                    WriteLine("loaded back: " + familyDocument.LoadFamily(doc, new Overwrite())?.Name);
                } finally { _ = familyDocument.Close(false); }
                throw new System.InvalidOperationException("PROOF-THROW C: after EditFamily and load back");
            });
            private sealed class Overwrite : IFamilyLoadOptions {
                public bool OnFamilyFound(bool familyInUse, out bool overwriteParameterValues) { overwriteParameterValues = true; return true; }
                public bool OnSharedFamilyFound(Family sharedFamily, bool familyInUse, out FamilySource source, out bool overwriteParameterValues) {
                    source = FamilySource.Family; overwriteParameterValues = true; return true;
                }
            }
        }
        """;

    [Test]
    public void Preview_rolls_back_both_commits_on_normal_return() {
        var (document, delete, keep) = Seeded();
        try {
            var before = Snapshot.Of(document, delete, keep);
            var (ran, result) = Run(document, Seeds(Walls + DeleteAndModify, delete, keep), "preview", rollback: true);
            Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.Succeeded), result.Output);
            Assert.That(result.Output, Does.Contain("commit 1: Committed").And.Contain("commit 2: Committed"));
            Assert.That(Snapshot.Of(document, delete, keep).Facts, Is.EqualTo(before.Facts));
            Assert.That(result.Changes!.Deleted.Elements.Select(element => element.Id), Does.Contain(delete));
            Assert.That(result.Changes.Kept, Is.False);
            Assert.That(ran.Touched, Is.InstanceOf<Touched.RolledBack>());
        } finally { _ = document.Close(false); }
    }

    [TestCase("System.OperationCanceledException")]
    [TestCase("System.Threading.Tasks.TaskCanceledException")]
    public void Local_cancellation_is_a_runtime_failure_on_the_scripts_own_line(string exceptionType) {
        var (document, _, _) = Seeded();
        try {
            var script = $"throw new {exceptionType}(\"cancelled by the script\");";
            var (ran, result) = Run(document, script, "local-cancellation");
            var diagnostic = Said(result, "runtime", ScriptDiagnosticSeverity.Error).Single();
            Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.RuntimeFailed));
            Assert.That(diagnostic, Does.Contain(exceptionType).And.Contain("cancelled by the script").And.StartWith("local-cancellation.cs(1): "));
            Assert.That(Said(result, "cancel", ScriptDiagnosticSeverity.Error), Is.Empty);
            Assert.That(ProductOpDispatcher.OutcomeFromRun(_ops["scripting.execute"], ran, after: null).Verdict, Is.Not.EqualTo(OpVerdict.Cancelled));
        } finally { _ = document.Close(false); }
    }

    [Test]
    public void Caller_Stop_after_two_commits_unwinds_the_group() {
        var (document, delete, keep) = Seeded();
        using var stop = new CancellationTokenSource();
        void Cancel(object? sender, Autodesk.Revit.DB.Events.DocumentChangedEventArgs args) {
            if (document.Equals(args.GetDocument()) && args.GetTransactionNames().Contains("Proof 2 delete+modify"))
                stop.Cancel();
        }
        var before = Snapshot.Of(document, delete, keep);
        _ui.Application.DocumentChanged += Cancel;
        try {
            var script = Group(Walls + DeleteAndModify + "ct.ThrowIfCancellationRequested();");
            var (ran, result) = Run(document, Seeds(script, delete, keep), "stop", cancellation: stop.Token);
            Assert.That(result.Output, Does.Contain("commit 1: Committed").And.Contain("commit 2: Committed"));
            Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.Cancelled));
            Assert.That(ProductOpDispatcher.OutcomeFromRun(_ops["scripting.execute"], ran, after: null).Verdict, Is.EqualTo(OpVerdict.Cancelled));
            Assert.That(Snapshot.Of(document, delete, keep).Facts, Is.EqualTo(before.Facts));
            Assert.That(ran.Touched, Is.InstanceOf<Touched.RolledBack>());
            Assert.That(result.Changes!.Kept, Is.False);
        } finally {
            _ui.Application.DocumentChanged -= Cancel;
            _ = document.Close(false);
        }
    }

    private const string OpenInUsing = """
        using (var t = new Transaction(doc, "Proof 2 open in using")) {
            _ = t.Start();
            _ = Wall.Create(doc, Line.CreateBound(new XYZ(0, 110, 0), new XYZ(10, 110, 0)), level, false);
            throw new System.InvalidOperationException("PROOF-THROW D2: thrown inside a using transaction");
        }
        """;

    private const string Throw = "throw new System.InvalidOperationException(\"PROOF-THROW: after the commits\");";
    private const string TimeOut = "System.Threading.Thread.Sleep(2500); ct.ThrowIfCancellationRequested();";

    private static string Group(string body) => "TransactGroup(\"Script proof\", () => {\n" + body + "\n});";

    private static string Script(string arm) => arm switch {
        "two-commits" => Group(Walls + DeleteAndModify + Throw),
        "family-load" => Group(Walls + LoadFamily + Throw),
        "family-round-trip" => RoundTrip,
        "throw-in-using" => Group(Walls + OpenInUsing),
        "timeout" => Group(Walls + DeleteAndModify + TimeOut),
        _ => throw new ArgumentOutOfRangeException(nameof(arm))
    };

    [TestCase("two-commits"), TestCase("family-load"), TestCase("family-round-trip"), TestCase("throw-in-using"), TestCase("timeout")]
    public void B_explicit_group_that_does_not_finish_is_rolled_back_whole(string arm) {
        var (document, seedDelete, seedKeep) = Seeded(withFamily: arm == "family-round-trip");
        try {
            var before = Snapshot.Of(document, seedDelete, seedKeep);
            var (ran, result) = Run(document, Seeds(Script(arm), seedDelete, seedKeep), arm, timeoutSeconds: arm == "timeout" ? 1 : 0);
            var after = Snapshot.Of(document, seedDelete, seedKeep);
            Row(arm, new { read = after.Versus(before), touched = ran.Touched, status = result.Status.ToString(), result.Output, changes = result.Changes,
                errors = result.Diagnostics.Where(diagnostic => diagnostic.Severity != ScriptDiagnosticSeverity.Info).Select(diagnostic => $"{diagnostic.Stage}: {diagnostic.Message.Split('\n')[0].Trim()}") });
            Assert.Multiple(() => {
                Assert.That(result.Status, Is.EqualTo(arm == "timeout" ? ScriptExecutionStatus.TimedOut : ScriptExecutionStatus.RuntimeFailed));
                Assert.That(result.Output, Does.Contain("commit 1: Committed"), "the script did commit before it ended");
                if (arm is "two-commits" or "family-load" or "timeout")
                    Assert.That(result.Output, Does.Contain("commit 2: Committed"));
                Assert.That(after.Facts, Is.EqualTo(before.Facts));
                Assert.That(after.Versions.Keys, Is.EquivalentTo(before.Versions.Keys));
                if (arm == "family-round-trip") {
                    var others = (ran.Touched as Touched.Wrote)?.Record.OtherDocuments;
                    Assert.That((ran.Touched as Touched.Wrote)?.Record.Kept, Is.False, "the target was rolled back");
                    Assert.That(others?.Select(other => other.Transactions), Is.EqualTo(new[] { new[] { "Proof touch family" } }));
                    Assert.That(others?.Sum(other => other.Added + other.Modified + other.Deleted), Is.Positive,
                        "the family document's changes are counted, not folded into an empty target record");
                } else
                    Assert.That(ran.Touched, Is.InstanceOf<Touched.RolledBack>());
                if (arm != "timeout")
                    Assert.That(Said(result, "runtime", ScriptDiagnosticSeverity.Error).Single(), Does.Contain("PROOF-THROW"));
                Assert.That(result.Changes!.Kept, Is.False);
                Assert.That(result.Changes.Undo, Is.Null);
                Assert.That(result.Changes.Ungrouped, Is.Null);
                Assert.That(result.Changes.Summary, Does.Contain("rolled back").And.Contain(document.Title));
                if (arm == "family-round-trip")
                    Assert.That(result.Changes.OtherDocuments!.Single().Transactions, Does.Contain("Proof touch family"));
                if (arm != "family-round-trip")
                    Assert.That(ScriptFailureText.Of(result), Does.Not.StartWith("Revit kept"));
            });
        } finally {
            _ = document.Close(false);
        }
    }

    [Test]
    public void B_transact_that_throws_changes_nothing_and_keeps_nothing() {
        var (document, seedDelete, seedKeep) = Seeded();
        try {
            var before = Snapshot.Of(document, seedDelete, seedKeep);
            var (ran, result) = Run(document, "Transact(\"Rename\", () => { doc!.ProjectInformation.Name = \"__proof_modified__\";" + Throw + " });", "transact-throw");
            var after = Snapshot.Of(document, seedDelete, seedKeep);
            Row("host-owned-throw", new { read = after.Versus(before), touched = ran.Touched, status = result.Status.ToString(), changes = result.Changes });
            Assert.Multiple(() => {
                Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.RuntimeFailed));
                Assert.That(after.Facts, Is.EqualTo(before.Facts));
                Assert.That(result.Changes!.Kept, Is.False);
                Assert.That(result.Changes.Transactions, Is.Empty);
            });
        } finally {
            _ = document.Close(false);
        }
    }

    [Test]
    public void B_leak_and_throw_puts_the_scripts_own_exception_first() {
        var (document, _, _) = Seeded();
        try {
            AppDomain.CurrentDomain.SetData(OpenTransactionKey, null);
            var (_, result) = Run(document, Walls + LeftOpen + Throw, "leak-order");
            var open = (Transaction)AppDomain.CurrentDomain.GetData(OpenTransactionKey)!;
            _ = open.RollBack();
            open.Dispose();
            var errors = result.Diagnostics.Where(diagnostic => diagnostic.Severity == ScriptDiagnosticSeverity.Error).ToList();
            Assert.Multiple(() => {
                Assert.That(errors[0].Stage, Is.EqualTo("runtime"));
                Assert.That(errors[0].Message, Does.Contain("System.InvalidOperationException: PROOF-THROW"));
                Assert.That(errors[1].Message, Does.Contain("still open on"));
            });
        } finally {
            _ = document.Close(false);
        }
    }

    [Test]
    public void A_native_rollback_with_no_known_commit_range_never_claims_the_writes_survived() {
        var (document, delete, keep) = Seeded();
        try {
            var before = Snapshot.Of(document, delete, keep);
            var (ran, result) = Run(document, """
                using var group = new TransactionGroup(doc!, "Native group");
                group.Start();
                """ + Walls + """
                WriteLine("native rollback: " + group.RollBack());
                """, "raw-group");
            Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.Succeeded), result.Output);
            Assert.That(result.Output, Does.Contain("commit 1: Committed").And.Contain("native rollback: RolledBack"));
            Assert.That(Snapshot.Of(document, delete, keep).Facts, Is.EqualTo(before.Facts));
            Assert.That(result.Changes!.Kept, Is.Null);
            Assert.That(result.Changes.Undo, Is.Null);
            Assert.That(ran.Touched, Is.InstanceOf<Touched.Unknown>());
        } finally { _ = document.Close(false); }
    }

    [Test]
    public void B_ungrouped_run_that_throws_keeps_its_commits_and_says_so() {
        var (document, seedDelete, seedKeep) = Seeded();
        try {
            var before = Snapshot.Of(document, seedDelete, seedKeep);
            var (ran, result) = Run(document, Seeds(Walls + DeleteAndModify + Throw, seedDelete, seedKeep), "ungrouped");
            var after = Snapshot.Of(document, seedDelete, seedKeep);
            Row("ungrouped", new { read = after.Versus(before), touched = ran.Touched, status = result.Status.ToString(), changes = result.Changes });
            Assert.Multiple(() => {
                Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.RuntimeFailed));
                Assert.That(after.Walls, Is.EqualTo(before.Walls + 1), "two walls added, one deleted: the commits are in the document");
                Assert.That(after.ProjectName, Is.EqualTo("__proof_modified__"));
                Assert.That(ran.Touched, Is.InstanceOf<Touched.Wrote>());
                Assert.That(result.Changes!.Kept, Is.True);
                Assert.That(result.Changes.Summary, Does.Contain("did not finish").And.Contain(document.Title));
                Assert.That(ScriptFailureText.Of(result), Does.StartWith("Revit kept: 2 added, 2 modified, 1 deleted ("));
                Assert.That(result.Changes.Transactions.Count, Is.EqualTo(2));
                Assert.That((result.Changes.Added.Total, result.Changes.Modified.Total, result.Changes.Deleted.Total), Is.EqualTo((2, 2, 1)));
                Assert.That(Said(result, "transaction", ScriptDiagnosticSeverity.Warning), Has.Some.EqualTo(result.Changes.Summary));
            });
        } finally {
            _ = document.Close(false);
        }
    }

    [Test]
    public void B_leaked_transaction_keeps_the_commits_and_says_so() {
        var (document, _, _) = Seeded();
        try {
            AppDomain.CurrentDomain.SetData(OpenTransactionKey, null);
            var (ran, result) = Run(document, Walls + LeftOpen + Throw, "leak-throw");
            var open = (Transaction)AppDomain.CurrentDomain.GetData(OpenTransactionKey)!;
            _ = open.RollBack();
            open.Dispose();
            Row("leak-throw", new { touched = ran.Touched, status = result.Status.ToString(), changes = result.Changes });
            Assert.Multiple(() => {
                Assert.That(new FilteredElementCollector(document).OfClass(typeof(Wall)).GetElementCount(), Is.EqualTo(4), "two seed walls and the two committed");
                Assert.That(ran.Touched, Is.InstanceOf<Touched.Wrote>());
                Assert.That(result.Changes!.Kept, Is.True);
                Assert.That(result.Changes.Transactions, Is.EqualTo(new[] { "Proof 1 add+modify" }));
            });
        } finally {
            _ = document.Close(false);
        }
    }

    [Test]
    public void B_workshared_run_that_throws_is_rolled_back_and_synchronize_sends_nothing() {
        var (document, dir, central) = LocalOfCentral("ws");
        var second = Path.Combine(dir, "second.rvt");
        try {
            var level = new FilteredElementCollector(document).OfClass(typeof(Level)).FirstElementId();
            var info = document.ProjectInformation.Id;
            var before = Workshared.Of(document, level, info);
            var (ran, result) = Run(document, Group("""
                var level = (Level)new FilteredElementCollector(doc!).OfClass(typeof(Level)).FirstElement();
                using (var t = new Transaction(doc, "WS 1 borrow and add")) {
                    _ = t.Start();
                    doc.ProjectInformation.Name = "__ws_modified__";
                    level.Name = "__ws_level__";
                    _ = Wall.Create(doc, Line.CreateBound(new XYZ(0, 100, 0), new XYZ(10, 100, 0)), level.Id, false);
                    WriteLine("commit 1: " + t.Commit());
                }
                WriteLine("info checkout: " + WorksharingUtils.GetCheckoutStatus(doc, doc.ProjectInformation.Id));
                WriteLine("level checkout: " + WorksharingUtils.GetCheckoutStatus(doc, level.Id));
                using (var t = new Transaction(doc, "WS 2 load family")) {
                    _ = t.Start();
                    WriteLine("LoadFamily: " + doc.LoadFamily(@"FAMILY_PATH", out var family) + " " + family?.Name);
                    WriteLine("commit 2: " + t.Commit());
                }
                throw new System.InvalidOperationException("WS-THROW: after a borrow and a family load");
                """.Replace("FAMILY_PATH", _familyPath)), "workshared");
            var after = Workshared.Of(document, level, info);
            var centralWritten = File.GetLastWriteTimeUtc(central);
            var (_, sync) = Run(document, """
                var options = new SynchronizeWithCentralOptions();
                options.SetRelinquishOptions(new RelinquishOptions(true));
                doc!.SynchronizeWithCentral(new TransactWithCentralOptions(), options);
                """, "sync");
            Assert.That(sync.Status, Is.EqualTo(ScriptExecutionStatus.Succeeded), string.Join(" | ", sync.Diagnostics.Select(d => d.Message)));
            var afterSync = Workshared.Of(document, level, info);
            var centralChangedBySync = File.GetLastWriteTimeUtc(central) != centralWritten;
            WorksharingUtils.CreateNewLocal(ModelPathUtils.ConvertUserVisiblePathToModelPath(central), ModelPathUtils.ConvertUserVisiblePathToModelPath(second));
            var other = _ui.Application.OpenDocumentFile(ModelPathUtils.ConvertUserVisiblePathToModelPath(second), new OpenOptions());
            Workshared fromCentral;
            try { fromCentral = Workshared.Of(other, level, info); } finally { _ = other.Close(false); }
            Row("workshared", new { before, after, afterSync, fromCentral, centralChangedBySync, touched = ran.Touched, status = result.Status.ToString(), result.Output, changes = result.Changes });
            Assert.Multiple(() => {
                Assert.That(result.Output, Does.Contain("info checkout: OwnedByCurrentUser").And.Contain("LoadFamily: True"), "the run did borrow and load before it threw");
                Assert.That(after.Model, Is.EqualTo(before.Model), "the local reads as before the run");
                Assert.That(fromCentral.Model, Is.EqualTo(before.Model), "the synchronize sent none of the run's changes to the central");
                Assert.That(ran.Touched, Is.InstanceOf<Touched.RolledBack>());
                Assert.That(result.Changes!.Kept, Is.False);
                Assert.That((after.InfoCheckout, after.LevelCheckout), Is.EqualTo(("OwnedByCurrentUser", "OwnedByCurrentUser")));
                Assert.That(after.OwnedElements, Is.EqualTo(2));
                Assert.That(result.Changes.Summary, Does.Contain("rolled back").And.Contain(RehearsalPolicy.ReservationNote(true, false, true, true)));
                Assert.That(Said(result, "transaction", ScriptDiagnosticSeverity.Warning), Has.Some.EqualTo(result.Changes.Summary));
                Assert.That(after.OwnedWorksets, Is.Empty);
                Assert.That(afterSync.OwnedElements, Is.Zero, "a synchronize that relinquishes gives back whatever the run borrowed");
            });
        } finally { CloseLocal(document); }
    }

    private const string BorrowTwo = """
        Transact("WS borrow", () => {
            doc!.ProjectInformation.Name = "__ws_modified__";
            new FilteredElementCollector(doc).OfClass(typeof(Level)).FirstElement().Name = "__ws_level__";
        });
        WriteLine("borrowed");
        """;

    [Test]
    public void Workshared_preview_is_refused_before_the_script_runs_and_reserves_nothing() {
        var (document, _, _) = LocalOfCentral("ws-preview");
        try {
            var level = new FilteredElementCollector(document).OfClass(typeof(Level)).FirstElementId();
            var before = Workshared.Of(document, level, document.ProjectInformation.Id);
            var (ran, result) = Run(document, BorrowTwo, "workshared-preview", rollback: true);
            var after = Workshared.Of(document, level, document.ProjectInformation.Id);
            Row("workshared-preview", new { before, after, touched = ran.Touched, status = result.Status.ToString(), said = result.Diagnostics.Select(d => d.Message) });
            Assert.Multiple(() => {
                Assert.That((document.IsWorkshared, document.IsDetached), Is.EqualTo((true, false)));
                Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.Rejected));
                Assert.That(result.Diagnostics.Select(d => d.Message), Has.Some.EqualTo(RehearsalPolicy.ScriptPreviewRefusal(true, false, false)));
                Assert.That(result.Output, Does.Not.Contain("borrowed"));
                Assert.That(result.Changes, Is.Null);
                Assert.That(before.OwnedElements, Is.Zero, "the local starts with nothing reserved");
                Assert.That(after, Is.EqualTo(before with { OwnedWorksets = after.OwnedWorksets }));
                Assert.That(after.OwnedWorksets, Is.EqualTo(before.OwnedWorksets));
            });
        } finally { CloseLocal(document); }
    }

    [Test]
    public void Workshared_transact_that_throws_leaves_nothing_reserved_and_keeps_the_cautious_note() {
        var (document, _, _) = LocalOfCentral("ws-transact");
        try {
            var level = new FilteredElementCollector(document).OfClass(typeof(Level)).FirstElementId();
            var info = document.ProjectInformation.Id;
            var before = Workshared.Of(document, level, info);
            var (_, read) = Run(document, "WriteLine(doc!.ProjectInformation.Name);", "workshared-read");
            var (ran, result) = Run(document, BorrowTwo.Replace("});", Throw + "\n});"), "workshared-transact-throw");
            var after = Workshared.Of(document, level, info);
            Row("workshared-transact-throw", new { before, after, touched = ran.Touched, status = result.Status.ToString(), changes = result.Changes, read = read.Changes });
            Assert.Multiple(() => {
                Assert.That(read.Status, Is.EqualTo(ScriptExecutionStatus.Succeeded));
                Assert.That(read.Changes!.Summary, Does.Contain("No committed element changes").And.Not.Contain("reserved"));
                Assert.That(before.OwnedElements, Is.Zero, "the local starts with nothing reserved");
                Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.RuntimeFailed));
                Assert.That(Said(result, "runtime", ScriptDiagnosticSeverity.Error).Single(), Does.Contain("PROOF-THROW"));
                Assert.That(after.Model, Is.EqualTo(before.Model));
                Assert.That((after.InfoCheckout, after.LevelCheckout), Is.EqualTo(("NotOwned", "NotOwned")));
                Assert.That(result.Changes!.Kept, Is.False);
                Assert.That(result.Changes.Summary, Does.Contain("No committed element changes").And.EndWith(RehearsalPolicy.ReservationNote(true, false, true, false)));
                Assert.That(Said(result, "transaction", ScriptDiagnosticSeverity.Warning), Has.Some.EqualTo(result.Changes.Summary));
            });
        } finally { CloseLocal(document); }
    }

    [Test]
    public void Workshared_run_that_throws_after_a_commit_keeps_it_and_mentions_reservations() {
        var (document, _, _) = LocalOfCentral("ws-partial");
        try {
            var level = new FilteredElementCollector(document).OfClass(typeof(Level)).FirstElementId();
            var info = document.ProjectInformation.Id;
            var before = Workshared.Of(document, level, info);
            var levelName = document.GetElement(level).Name;
            var (ran, result) = Run(document, """
                Transact("WS kept", () => doc!.ProjectInformation.Name = "__ws_kept__");
                Transact("WS undone", () => {
                    new FilteredElementCollector(doc!).OfClass(typeof(Level)).FirstElement().Name = "__ws_level__";
                """ + Throw + "\n});", "workshared-partial");
            var after = Workshared.Of(document, level, info);
            Row("workshared-partial", new { before, after, touched = ran.Touched, status = result.Status.ToString(), changes = result.Changes });
            Assert.Multiple(() => {
                Assert.That(before.OwnedElements, Is.Zero, "the local starts with nothing reserved");
                Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.RuntimeFailed));
                Assert.That(document.ProjectInformation.Name, Is.EqualTo("__ws_kept__"));
                Assert.That(document.GetElement(level).Name, Is.EqualTo(levelName));
                Assert.That((after.InfoCheckout, after.LevelCheckout), Is.EqualTo(("OwnedByCurrentUser", "NotOwned")));
                Assert.That(result.Changes!.Kept, Is.True);
                Assert.That(result.Changes.Transactions, Is.EqualTo(new[] { "WS kept" }));
                Assert.That(result.Changes.Summary, Does.Contain("The script did not finish").And.EndWith(RehearsalPolicy.ReservationNote(true, true, true, false)));
                Assert.That(Said(result, "transaction", ScriptDiagnosticSeverity.Warning), Has.Some.EqualTo(result.Changes.Summary));
            });
        } finally { CloseLocal(document); }
    }

    [TestCase(DetachFromCentralOption.DetachAndPreserveWorksets, true, true)]
    [TestCase(DetachFromCentralOption.DetachAndPreserveWorksets, true, false)]
    [TestCase(DetachFromCentralOption.DetachAndDiscardWorksets, false, true)]
    public void Detached_workshared_copy_rolls_back_without_mentioning_reservations(DetachFromCentralOption how, bool workshared, bool rollback) {
        var (local, dir, central) = LocalOfCentral("ws-detached");
        CloseLocal(local);
        var copy = Path.Combine(dir, "copy.rvt");
        File.Copy(central, copy);
        using var options = new OpenOptions { DetachFromCentralOption = how };
        var document = _ui.Application.OpenDocumentFile(ModelPathUtils.ConvertUserVisiblePathToModelPath(copy), options);
        try {
            var project = document.ProjectInformation.Name;
            var level = new FilteredElementCollector(document).OfClass(typeof(Level)).FirstElement();
            var name = level.Name;
            var (ran, result) = Run(document, rollback ? BorrowTwo : Group(BorrowTwo + Throw), "detached", rollback: rollback);
            Row($"detached {how} rollback={rollback}", new { document.IsWorkshared, document.IsDetached, touched = ran.Touched, status = result.Status.ToString(), result.Output, changes = result.Changes });
            Assert.Multiple(() => {
                Assert.That(document.IsWorkshared, Is.EqualTo(workshared));
                if (workshared) Assert.That(document.IsDetached, Is.True, "a preserved copy still reports worksharing, so only IsDetached tells it apart");
                Assert.That(result.Status, Is.EqualTo(rollback ? ScriptExecutionStatus.Succeeded : ScriptExecutionStatus.RuntimeFailed),
                    string.Join(" | ", result.Diagnostics.Select(d => d.Message)));
                Assert.That(result.Output, Does.Contain("borrowed"));
                Assert.That((document.ProjectInformation.Name, level.Name), Is.EqualTo((project, name)));
                Assert.That(ran.Touched, Is.InstanceOf<Touched.RolledBack>());
                Assert.That(result.Changes!.Kept, Is.False);
                Assert.That(result.Changes.Summary, Does.Contain("rolled back").And.Not.Contain("reserved"));
            });
        } finally { _ = document.Close(false); }
    }

    private static (Document Local, string Directory, string Central) LocalOfCentral(string name) {
        var dir = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory(name);
        string central = Path.Combine(dir, "central.rvt"), local = Path.Combine(dir, "local.rvt");
        var seed = RevitFamilyFixtureHarness.CreateProjectDocument(_ui.Application);
        seed.EnableWorksharing("Shared Levels and Grids", "Workset1");
        var save = new SaveAsOptions { OverwriteExistingFile = true, MaximumBackups = 1 };
        save.SetWorksharingOptions(new WorksharingSaveAsOptions { SaveAsCentral = true });
        seed.SaveAs(central, save);
        _ = seed.Close(false);
        WorksharingUtils.CreateNewLocal(ModelPathUtils.ConvertUserVisiblePathToModelPath(central), ModelPathUtils.ConvertUserVisiblePathToModelPath(local));
        var document = _ui.Application.OpenDocumentFile(ModelPathUtils.ConvertUserVisiblePathToModelPath(local), new OpenOptions());
        WorksharingUtils.RelinquishOwnership(document, new RelinquishOptions(true), new TransactWithCentralOptions());
        return (document, dir, central);
    }

    private static void CloseLocal(Document document) {
        try { WorksharingUtils.RelinquishOwnership(document, new RelinquishOptions(true), new TransactWithCentralOptions()); } catch { }
        _ = document.Close(false);
    }

    private sealed record Workshared(string Model, string InfoCheckout, string LevelCheckout, int OwnedElements, List<string> OwnedWorksets, bool IsModified) {
        public static Workshared Of(Document document, ElementId level, ElementId info) {
            var ids = new FilteredElementCollector(document).WhereElementIsNotElementType().ToElementIds()
                .Concat(new FilteredElementCollector(document).WhereElementIsElementType().ToElementIds()).ToList();
            return new Workshared(
                $"elements={ids.Count} walls={new FilteredElementCollector(document).OfClass(typeof(Wall)).GetElementCount()} projectName={document.ProjectInformation.Name} "
                + $"levelName={document.GetElement(level)?.Name} familyLoaded={new FilteredElementCollector(document).OfClass(typeof(Family)).Any(each => each.Name == FamilyName)}",
                WorksharingUtils.GetCheckoutStatus(document, info).ToString(),
                WorksharingUtils.GetCheckoutStatus(document, level).ToString(),
                ids.Count(id => WorksharingUtils.GetCheckoutStatus(document, id) == CheckoutStatus.OwnedByCurrentUser),
                new FilteredWorksetCollector(document).Where(workset => workset.IsEditable).Select(workset => $"{workset.Kind}:{workset.Name}").ToList(),
                document.IsModified);
        }
    }
}
