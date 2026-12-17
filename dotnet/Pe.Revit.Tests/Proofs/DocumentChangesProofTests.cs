using Newtonsoft.Json;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Global.Services.Host;
using Pe.Revit.Loader.Documents;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.RevitData;

namespace Pe.Revit.Tests;

public sealed class DocumentChangesProofTests {
    [Test]
    public void OnlyAnUnchangedDocumentWithCompleteHistoryCanReuseItsBasis(UIApplication uiApplication) {
        using var tracker = new DocumentTracker(uiApplication);
        _ = OpRegistry.RegisterFrom(typeof(DocumentChangeOps).Assembly);
        Assert.That(OpRegistry.TryGet("revit.context.document-changes", out var op), Is.True);
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            var before = PeDocumentIdentity.Observe(doc);
            Assert.That(Unchanged(before), Is.True);

            // Same revision, different fence: an empty history cannot prove continuity.
            var other = before with { Fence = before.Fence with { KeyEpoch = before.Fence.KeyEpoch + 1 } };
            Assert.That(PeDocumentIdentity.ChangesSince(doc, other).Complete, Is.False);
            Assert.That(Unchanged(other), Is.False);

            using (var transaction = new Transaction(doc, "Edit outside ductwork")) {
                transaction.Start();
                _ = Level.Create(doc, 42);
                Assert.That(transaction.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }
            var after = PeDocumentIdentity.Observe(doc);
            Assert.That(after.Revision, Is.GreaterThan(before.Revision));
            Assert.That(Unchanged(before), Is.False);
            Assert.That(Unchanged(after), Is.True);
            // A Level affects Ducts (DuctSnapshots reads Levels), so Domain=Ducts must return Affected.
            Assert.That(Check(before, DocumentChangeDomain.Ducts).Verdict, Is.EqualTo(DocumentChangeVerdict.Affected));

            // A non-MEP DirectShape edit is Unaffected for Ducts while Any still reports Affected.
            var beforeBox = PeDocumentIdentity.Observe(doc);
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
                var body = JsonConvert.SerializeObject(new DocumentChangesRequest(since.ToWire(), domain), SdkOperations.Json);
                var ran = OpRunner.RunAsync(op, body, SdkOperations.Wrap(op.Definition.Needs, doc),
                    CancellationToken.None).GetAwaiter().GetResult();
                Assert.That(ran.Response, Is.InstanceOf<DocumentChangesData>(), ran.Error?.ToString());
                return (DocumentChangesData)ran.Response!;
            }

            bool Unchanged(DocumentBasis since) => Check(since).Unchanged;
        } finally {
            doc.Close(false);
        }
    }
}
