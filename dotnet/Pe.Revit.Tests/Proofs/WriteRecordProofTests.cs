using Pe.Revit.Failures;
using Pe.Revit.Global.Services.Host;
using Pe.Revit.Operations;
using Pe.Revit.Tasks;
using Pe.Shared.HostContracts.Bridge;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.RevitData;

namespace Pe.Revit.Tests;

public sealed partial class ScriptRunProofTests {
    [Test]
    public void A_script_and_its_operation_record_the_same_elements_by_unique_id() {
        var (document, delete, keep) = Seeded();
        try {
            var kept = document.GetElement(keep.ToElementId()).UniqueId;
            var deleted = document.GetElement(delete.ToElementId()).UniqueId;
            var (ran, result) = Run(document, Seeds(Walls + DeleteAndModify, delete, keep), "record");
            var operation = (ran.Touched as Touched.Wrote)?.Record;
            var script = result.Changes;
            Row("record", new { operation, script });
            Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.Succeeded), result.Output);
            Assert.That(operation, Is.Not.Null);
            Assert.That(script, Is.Not.Null);
            var gone = operation!.Deleted.Elements.Single(element => element.Id == delete);
            Assert.Multiple(() => {
                foreach (var (mine, theirs) in new[] {
                             (operation.Added, script!.Added), (operation.Modified, script.Modified), (operation.Deleted, script.Deleted) }) {
                    Assert.That(mine.Elements, Is.EqualTo(theirs.Elements));
                    Assert.That((mine.Total, mine.Unknown), Is.EqualTo((theirs.Total, theirs.Unknown)));
                }
                Assert.That(operation.Kept, Is.True);
                Assert.That(script!.Kept, Is.True);
                Assert.That(operation.Gap, Is.False);
                Assert.That(operation.Added.Total, Is.GreaterThanOrEqualTo(2));
                Assert.That(operation.Added.Unknown, Is.Zero);
                Assert.That(operation.Added.Elements.Select(element => element.UniqueId),
                    Is.EqualTo(operation.Added.Elements.Select(element => document.GetElement(element.Id.ToElementId()).UniqueId)));
                Assert.That(operation.Modified.Elements, Does.Contain(new WriteElement(keep, kept)));
                Assert.That(gone.UniqueId, Is.EqualTo(deleted).Or.Null, "a deletion is named correctly or stated as unknown, never guessed");
                Assert.That(operation.Deleted.Unknown, Is.EqualTo(operation.Deleted.Elements.Count(element => element.UniqueId is null)));
                Assert.That(operation.Before!.Basis.Fence, Is.EqualTo(operation.After!.Basis.Fence));
                Assert.That(operation.After.Basis.Revision, Is.GreaterThan(operation.Before.Basis.Revision));
                Assert.That((operation.After.VersionGuid, operation.After.SaveNumber),
                    Is.EqualTo((operation.Before.VersionGuid, operation.Before.SaveNumber)), "no save happened inside the request");
            });
            Console.WriteLine($"[PE_PROOF] deletion-before-seed named={gone.UniqueId is not null} unknown={operation.Deleted.Unknown}");
        } finally { _ = document.Close(false); }
    }

    [Test]
    public void A_script_with_more_transactions_than_the_feed_remembers_still_names_every_wall() {
        var (document, _, _) = Seeded();
        try {
            var (ran, result) = Run(document, """
                var level = new FilteredElementCollector(doc!).OfClass(typeof(Level)).FirstElementId();
                for (var n = 0; n < 140; n++)
                    Transact($"Wall {n}", () => Wall.Create(doc, Line.CreateBound(new XYZ(0, 200 + n, 0), new XYZ(10, 200 + n, 0)), level, false));
                """, "many-transactions");
            var record = (ran.Touched as Touched.Wrote)?.Record;
            Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.Succeeded), result.Output);
            Assert.That(record, Is.Not.Null);
            Assert.Multiple(() => {
                Assert.That(record!.Transactions, Has.Count.EqualTo(140));
                Assert.That(record.Added.Total, Is.GreaterThanOrEqualTo(140));
                Assert.That(record.Added.Unknown, Is.Zero, "every wall is named although the feed kept 128 changes");
                Assert.That(record.Added.Elements.Select(element => element.UniqueId),
                    Is.EqualTo(record.Added.Elements.Select(element => document.GetElement(element.Id.ToElementId()).UniqueId)));
                Assert.That(result.Changes!.Added.Unknown, Is.Zero);
            });
            Console.WriteLine($"[PE_PROOF] many-transactions gap={record!.Gap} added={record.Added.Total}");
        } finally { _ = document.Close(false); }
    }

    [Test]
    public void A_write_that_Revit_warned_about_records_the_warning_and_a_rolled_back_one_records_no_write() {
        var (document, _, keep) = Seeded();
        try {
            var warning = Autodesk.Revit.ApplicationServices.Application.GetFailureDefinitionRegistry().ListAllFailureDefinitions()
                .First(definition => definition.GetSeverity() == FailureSeverity.Warning);
            Touched Write(bool commit) {
                var scope = new ModelWrite(document);
                using var window = OperationMonitor.Watch(scope);
                using (var transaction = DocumentSandbox.BeginCommit(document, "Proof warned write", DocumentTx.RejectErrors)) {
                    document.ProjectInformation.Name = "__pe_warned__" + commit;
                    var message = new FailureMessage(warning.GetId());
                    message.SetFailingElement(keep.ToElementId());
                    _ = document.PostFailure(message);
                    if (commit) _ = transaction.CommitOrThrow();
                }
                return OpRunner.Touch(OpEffect.ModelWrite, scope.Facts(), window);
            }
            var wrote = Write(true) as Touched.Wrote;
            var undone = Write(false);
            Row("warned", new { wrote, undone });
            Assert.Multiple(() => {
                Assert.That(wrote, Is.Not.Null);
                Assert.That(wrote!.Record.Transactions, Is.EqualTo(new[] { "Proof warned write" }));
                Assert.That(wrote.Record.Modified.Elements, Does.Contain(
                    new WriteElement(document.ProjectInformation.Id.Value(), document.ProjectInformation.UniqueId)));
                Assert.That(wrote.Record.Failures.Select(failure => (failure.Severity, failure.Fate, failure.Definition)),
                    Is.EqualTo(new[] { ("Warning", WriteFailureFate.Dismissed, warning.GetId().Guid) }));
                Assert.That(wrote.Record.Failures.Single().Elements.Select(element => element.UniqueId),
                    Is.EqualTo(new[] { document.GetElement(keep.ToElementId()).UniqueId }));
                Assert.That(undone, Is.Not.InstanceOf<Touched.Wrote>(), "a transaction that never committed is not a write");
            });
        } finally { _ = document.Close(false); }
    }
}
