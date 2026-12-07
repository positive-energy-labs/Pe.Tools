using NUnit.Framework;
using Pe.Revit.Global.Services.Host;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Operations;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Families;
using System.Reflection;
using Pe.Revit.Ui.Core;

namespace Pe.Revit.Tests.Proofs;

[TestFixture]
public sealed class BridgeDocumentWireTests {
    [OneTimeSetUp]
    public void RegisterOps() {
        _ = OpRegistry.RegisterFromLoadedPeAssemblies();
        _ = OpRegistry.Bind(new RevitDataRequestService());
    }

    [Test]
    public void Parameter_callback_refuses_the_admitted_fence_after_Save_As(UIApplication ui) {
        var document = ui.Application.NewProjectDocument(UnitSystem.Imperial);
        var folder = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory(nameof(BridgeDocumentWireTests));
        var runAsync = RevitTaskAccessor.RunAsync;
        try {
            var run = new TaskCompletionSource<bool>();
            Action? callback = null;
            RevitTaskAccessor.RunAsync = action => {
                callback = action;
                return run.Task;
            };
            var apply = typeof(Pe.App.AppCore).Assembly.GetType("Pe.App.Host.ParameterBridgeOps")!
                .GetMethod("Apply", BindingFlags.Static | BindingFlags.NonPublic)!;
            var result = (Task)apply.Invoke(null,
                [new ParameterValueApplyRequest([], DryRun: true), new RevitDocument(document), new ModelWrite(document), CancellationToken.None])!;
            Assert.That(callback, Is.Not.Null);
            document.SaveAs(Path.Combine(folder, "Successor.rvt"));
            try {
                callback!();
                run.SetResult(true);
            } catch (Exception exception) {
                run.SetException(exception);
            }
            AssertRefusal(() => result.GetAwaiter().GetResult(), "stale-fence");
        } finally {
            RevitTaskAccessor.RunAsync = runAsync;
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
