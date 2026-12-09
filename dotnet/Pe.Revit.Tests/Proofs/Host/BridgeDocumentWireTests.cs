using Newtonsoft.Json;
using NUnit.Framework;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Global.Services.Host;
using Pe.Revit.Loader;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Operations;
using Pe.Revit.Scripting.Transport;
using Pe.Revit.Tasks;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Families;
using System.Reflection;

namespace Pe.Revit.Tests.Proofs;

[TestFixture]
public sealed class BridgeDocumentWireTests {
    [OneTimeSetUp]
    public void RegisterOps() {
        _ = OpRegistry.RegisterFromLoadedPeAssemblies();
        _ = OpRegistry.Bind(new RevitDataRequestService());
    }

    [Test]
    public void Sdk_dispatch_refuses_a_parameter_write_at_the_pre_Save_As_fence(UIApplication ui) {
        var document = ui.Application.NewProjectDocument(UnitSystem.Imperial);
        var folder = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory(nameof(BridgeDocumentWireTests));
        try {
            Assert.That(document.TryGetOpenLifetime(out var key, out var fence), Is.True);
            var target = JsonConvert.SerializeObject(new SdkOperationTarget(key.Value, ProductOpDispatcher.ProjectFence(fence)!), SdkOperations.Json);
            document.SaveAs(Path.Combine(folder, "Successor.rvt"));
            var op = OpRegistry.All.Single(op => op.Key == "revit.apply.parameter-values");
            var body = JsonConvert.SerializeObject(new ParameterValueApplyRequest([], DryRun: true), SdkOperations.Json);
            using var queue = new RevitTaskQueue(ui);
            using var scripting = new ScriptingBridgeMessageHandler(() => ui);
            var reply = ProductOpDispatcher.RunSdkAsync(op, ui, Guid.NewGuid().ToString(), body,
                target, "test-parameter-write", (_, _, _, _, _, _) => { }, CancellationToken.None, queue, scripting);
            Assert.That(reply.IsCompleted, Is.True, "The SDK must dispatch inline in this Revit API context.");
            var result = reply.GetAwaiter().GetResult();
            Assert.That(result.Verdict, Is.EqualTo(BridgeWire.Verdicts.Refused));
            Assert.That(result.Code, Is.EqualTo("stale-fence"));
        } finally {
            document.Close(false);
            Directory.Delete(folder, recursive: true);
        }
    }

    [Test]
    public void Temporary_release_refuses_a_stale_key_epoch(UIApplication ui) {
        using var tracker = new DocumentTracker(ui);
        Document? document = null;
        try {
            var id = Guid.NewGuid().ToString();
            var receipt = OwnedTemporaryDocuments.Acquire(ui, tracker, id, "wave-c-proof",
                () => document = ui.Application.NewProjectDocument(UnitSystem.Imperial));
            var key = PeDocumentIdentity.KeyOf(document!);
            var row = PeDocumentIdentity.ReadSnapshot().Documents.Single(document => document.Key == key);
            var stale = new DocumentOpenFence(row.Fence.IncarnationId, row.Fence.OpenId, row.Fence.KeyEpoch + 1);
            var request = new TemporaryDocumentReleaseRequest(receipt.AcquisitionId, Guid.NewGuid().ToString(),
                new TemporaryDocumentRef(key.Value, stale), Discard: true);
            AssertRefusal(() => RevitDataRequestService.ReleaseTemporaryDocument(request, null!), "stale-fence");
            Assert.That(document!.IsValidObject, Is.True);
        } finally {
            if (document is { IsValidObject: true }) document.Close(false);
        }
    }

    [Test]
    public void Temporary_status_cannot_refresh_an_acquisition_after_Save_As(UIApplication ui) {
        var folder = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory(nameof(BridgeDocumentWireTests));
        var sourcePath = Path.Combine(folder, "Source.rfa");
        using (var source = RevitFamilyFixtureHarness.CreateFamilyDocument(ui.Application, BuiltInCategory.OST_GenericModel, "Source")) {
            using (var tx = new Transaction(source, "Seed family")) {
                tx.Start();
                RevitFamilyFixtureHarness.EnsureFamilyType(source, "Original");
                tx.Commit();
            }
            source.SaveAs(sourcePath);
            source.Close(false);
        }
        var project = RevitFamilyFixtureHarness.CreateProjectDocument(ui.Application);
        Document? editor = null;
        try {
            var family = RevitFamilyFixtureHarness.LoadFamilyIntoProject(ui.Application, project, sourcePath);
            var id = Guid.NewGuid().ToString();
            var acquire = typeof(RevitDataRequestService).GetMethod("AcquireTemporaryFamily", BindingFlags.Static | BindingFlags.NonPublic)!;
            var status = typeof(RevitDataRequestService).GetMethod("TemporaryDocumentStatus", BindingFlags.Static | BindingFlags.NonPublic)!;
            var documentsBefore = ui.Application.Documents.Cast<Document>().ToArray();
            var acquired = (TemporaryDocumentData)acquire.Invoke(null,
                [new TemporaryFamilyAcquireRequest(id, family.Id.Value()), new ProjectDocument(project), null])!;
            editor = ui.Application.Documents.Cast<Document>().Single(doc => !documentsBefore.Any(before => before.Equals(doc)));
            var initial = (TemporaryDocumentData)status.Invoke(null, [new TemporaryDocumentStatusRequest(id)])!;
            Assert.That(initial.Document, Is.Not.Null);
            Assert.That(initial.Document, Is.EqualTo(acquired.Document));
            var release = new TemporaryDocumentReleaseRequest(id, Guid.NewGuid().ToString(), initial.Document, Discard: true);
            Assert.That(RevitDataRequestService.ResolveTemporaryRelease(release), Is.EqualTo(initial.Document));
            editor.SaveAs(Path.Combine(folder, "Successor.rfa"));
            var successorKey = PeDocumentIdentity.KeyOf(editor);
            Assert.That(successorKey.Value, Is.Not.EqualTo(initial.Document!.Key));
            var recovered = (TemporaryDocumentData)status.Invoke(null, [new TemporaryDocumentStatusRequest(id)])!;
            Assert.That(recovered.Document, Is.Null);
            var successor = PeDocumentIdentity.ReadSnapshot().Documents.Single(doc => doc.Key == successorKey);
            AssertRefusal(() => RevitDataRequestService.ReleaseTemporaryDocument(
                release with { ExpectedFence = new(successorKey.Value, ProductOpDispatcher.ProjectFence(successor.Fence)!) }, null!), "stale-fence");
            Assert.That(editor.IsValidObject, Is.True);
        } finally {
            if (editor is { IsValidObject: true }) editor.Close(false);
            project.Close(false);
            Directory.Delete(folder, recursive: true);
        }
    }

    private static void AssertRefusal(TestDelegate run, string code) {
        var error = Assert.Throws<BridgeOperationException>(run);
        Assert.That(error!.Issues.Select(issue => issue.Code), Does.Contain(code));
    }
}
