using Newtonsoft.Json;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Global.Services.Host;
using Pe.Revit.Public.Db;
using Pe.Revit.Public.Identity;
using Pe.Revit.Public.Ui;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Serialization;

namespace Pe.Revit.Tests;

public sealed class DocumentChangesProofTests {
    [Test]
    public void OnlyAnUnchangedDocumentWithCompleteHistoryCanReuseItsBasis(UIApplication uiApplication) {
        using var scope = new Pe.Revit.Tests.Proofs.ScopedTestTracker(uiApplication);
        var op = OpRegistry.Read([typeof(DocumentChangeOps).Assembly])["revit.context.document-changes"];
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            scope.Tracker.SyncWithUiApplication(uiApplication);
            var before = doc.CaptureBasis();
            Assert.That(Unchanged(before), Is.True);

            var other = new DocumentBasis(before.Opening,
                new(before.Fence.DocumentKeyId, OpenFence.NewIncarnationId(), before.Fence.OpenSequence, before.Fence.RevisionSequence, before.Fence.KeyEpoch),
                before.SavedRevision, before.DocumentVersionGuid, before.NumberOfSaves, before.Fingerprint, before.LinkedSources);
            Assert.That(doc.ChangesSince(other).Verdict, Is.EqualTo(DocumentChangeIntervalVerdict.Opaque));
            Assert.That(Unchanged(other), Is.False);

            using (var transaction = new Transaction(doc, "Edit outside ductwork")) {
                transaction.Start();
                _ = Level.Create(doc, 42);
                Assert.That(transaction.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }
            var after = doc.CaptureBasis();
            Assert.That(after.Revision, Is.GreaterThan(before.Revision));
            Assert.That(Unchanged(before), Is.False);
            Assert.That(Unchanged(after), Is.True);
            Assert.That(Check(before, DocumentChangeDomain.Ducts).Verdict, Is.EqualTo(DocumentChangeVerdict.Affected));

            var beforeBox = doc.CaptureBasis();
            using (var transaction = new Transaction(doc, "Unrelated DirectShape edit")) {
                transaction.Start();
                _ = DirectShape.CreateElement(doc, new ElementId(BuiltInCategory.OST_GenericModel));
                Assert.That(transaction.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }
            var ductsAfterBox = Check(beforeBox, DocumentChangeDomain.Ducts);
            Assert.That(ductsAfterBox.Unchanged, Is.False);
            Assert.That(ductsAfterBox.Verdict, Is.EqualTo(DocumentChangeVerdict.Unaffected));
            Assert.That(Check(other, DocumentChangeDomain.Ducts).Verdict, Is.EqualTo(DocumentChangeVerdict.Unknown));

            DocumentChangesData Check(DocumentBasis since, DocumentChangeDomain? domain = null) {
                var body = JsonConvert.SerializeObject(new DocumentChangesRequest(since.ToWire(), domain), RevitDataJson.Wire);
                var ran = OpRunner.RunAsync(op, body, ProductOpDispatcher.Wrap(op.Definition.Needs, doc),
                    CancellationToken.None).GetAwaiter().GetResult();
                Assert.That(ran.Response, Is.InstanceOf<DocumentChangesData>(), ran.Error?.ToString());
                return (DocumentChangesData)ran.Response!;
            }

            bool Unchanged(DocumentBasis since) => Check(since).Unchanged;
        } finally {
            doc.Close(false);
        }
    }

    [Test]
    public void ABasisFromBeforeADiscardedEditIsOpaqueAfterTheFileIsReopened(UIApplication uiApplication) {
        using var scope = new Pe.Revit.Tests.Proofs.ScopedTestTracker(uiApplication);
        var directory = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory(nameof(DocumentChangesProofTests));
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            var path = RevitFamilyFixtureHarness.SaveDocumentCopy(doc, directory, "reopened");
            var before = doc.CaptureBasis();
            using (var transaction = new Transaction(doc, "Edit that is never saved")) {
                transaction.Start();
                _ = Level.Create(doc, 42);
                Assert.That(transaction.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }
            Assert.That(doc.Close(false), Is.True);
            doc = uiApplication.Application.OpenDocumentFile(path);

            var since = doc.ChangesSince(before);
            Assert.That((since.Verdict, since.OpaqueReason),
                Is.EqualTo((DocumentChangeIntervalVerdict.Opaque, "incarnation_mismatch")));
        } finally {
            if (doc.IsValidObject) doc.Close(false);
        }
    }
}
