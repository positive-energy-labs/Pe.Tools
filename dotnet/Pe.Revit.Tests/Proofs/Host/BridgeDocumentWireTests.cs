using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using NUnit.Framework;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Global.Services.Document;
using Pe.Revit.Global.Services.Host;
using Pe.Revit.Operations;
using PeSdk.Public.Db;
using PeSdk.Public.Identity;
using PeSdk.Public.Operations;
using PeSdk.Public.Ui;
using PeSdk.Public.Wire;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Families;
using Pe.Shared.RevitData.Serialization;
using System.Reflection;

namespace Pe.Revit.Tests.Proofs;

internal sealed class InlineRevitTaskQueue(UIApplication ui) : RevitTaskQueue("PeRevitTestInline") {
    public override bool IsReady => true;

    public override Task<T> InvokeAsync<T>(
        Func<UIApplication, CancellationToken, T> action,
        TimeSpan? timeout = null,
        CancellationToken cancellationToken = default) {
        cancellationToken.ThrowIfCancellationRequested();
        return Task.FromResult(action(ui, cancellationToken));
    }
}

internal sealed class ScopedTestTracker : IDisposable {
    private readonly IUiDocumentTracker? _previousHost;
    private readonly UIApplication _ui;
    public UiDocumentTracker Tracker { get; }

    public ScopedTestTracker(UIApplication ui) {
        this._ui = ui;
        this.Tracker = new UiDocumentTracker();
        this.Tracker.DbTracker.Attach(ui.Application);
        this.Tracker.SyncWithUiApplication(ui);
        this._previousHost = DocumentTrackerHost.Current;
        DocumentTrackerHost.Current = this.Tracker;
    }

    public void Dispose() {
        DocumentTrackerHost.Current = this._previousHost;
        this.Tracker.DbTracker.Detach();
        this.Tracker.Dispose();
    }
}

[TestFixture]
public sealed class BridgeDocumentWireTests {
    [Test]
    public void Sdk_dispatch_refuses_a_parameter_write_at_the_pre_Save_As_fence(UIApplication ui) {
        using var scoped = new ScopedTestTracker(ui);
        var tracker = scoped.Tracker;
        var document = ui.Application.NewProjectDocument(UnitSystem.Imperial);
        var folder = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory(nameof(BridgeDocumentWireTests));
        try {
            tracker.SyncWithUiApplication(ui);
            var tracked = tracker.TryGet(document);
            Assert.That(tracked, Is.Not.Null);
            var staleFence = tracked!.Fence;
            var metadataJson = new JObject {
                ["via"] = "test-parameter-write",
                ["key"] = tracked.Key.Id
            }.ToString(Formatting.None);
            document.SaveAs(Path.Combine(folder, "Successor.rvt"));
            tracker.SyncWithUiApplication(ui);
            var members = new Pe.Shared.HostContracts.Run.CsMemberRegistry();
            var apply = members.Add(Pe.App.Host.ParameterBridgeOps.Apply, requiresVia: true).Descriptor.MemberId;
            var body = JsonConvert.SerializeObject(new { member = apply, input = new ParameterValueApplyRequest([], DryRun: true), mode = "commit" }, RevitDataJson.Wire);
            using var queue = new InlineRevitTaskQueue(ui);
            var context = new PeBasicOperationContext(
                Guid.NewGuid().ToString("D"),
                "pe.run",
                body,
                staleFence,
                CancellationToken.None,
                metadataJson);
            var reply = new Pe.Revit.Scripting.Run.PeRunDispatcher(new Pe.Revit.Scripting.Transport.ScriptingBridgeMessageHandler(() => ui).ExecutionService, members, queue, tracker).ExecuteAsync(context);
            Assert.That(reply.IsCompleted, Is.True);
            var outcome = reply.GetAwaiter().GetResult();
            Assert.That(outcome.Verdict, Is.EqualTo(OpVerdict.Rejected));
            Assert.That(outcome.Error?.Code, Is.EqualTo(PeErrorCodes.DocFenceMismatch).Or.EqualTo(PeErrorCodes.DocumentNotFound));
        } finally {
            document.Close(false);
            Directory.Delete(folder, recursive: true);
        }
    }

    [Test]
    public void Temporary_release_refuses_a_stale_key_epoch(UIApplication ui) {
        using var scoped = new ScopedTestTracker(ui);
        var tracker = scoped.Tracker;
        using var custody = new OwnedTemporaryDocuments();
        var prevTracker = DocumentTrackerAccessor.Current;
        var prevCustody = DocumentTrackerAccessor.TemporaryDocuments;
        DocumentTrackerAccessor.Current = tracker;
        DocumentTrackerAccessor.TemporaryDocuments = custody;
        Document? document = null;
        try {
            document = ui.Application.NewProjectDocument(UnitSystem.Imperial);
            tracker.SyncWithUiApplication(ui);
            var tracked = tracker.TryGet(document)!;
            var info = custody.Acquire(document, "wave-c-proof", acquiredRevision: tracked.Fence.RevisionSequence);
            var wireFence = tracked.Fence.ToWireFence();
            var stale = new DocumentOpenFence(wireFence.IncarnationId, wireFence.OpenId, wireFence.KeyEpoch + 1);
            var request = new TemporaryDocumentReleaseRequest(info.HandleId, Guid.NewGuid().ToString(),
                new TemporaryDocumentRef(tracked.Key.Id, stale), Discard: true);
            AssertRefusal(() => RevitDataRequestService.ReleaseTemporaryDocument(request, null!), "stale-fence");
            Assert.That(document.IsValidObject, Is.True);
        } finally {
            DocumentTrackerAccessor.Current = prevTracker;
            DocumentTrackerAccessor.TemporaryDocuments = prevCustody;
            if (document is { IsValidObject: true }) document.Close(false);
        }
    }

    [Test]
    public void Temporary_status_cannot_refresh_an_acquisition_after_Save_As(UIApplication ui) {
        using var scoped = new ScopedTestTracker(ui);
        var tracker = scoped.Tracker;
        using var custody = new OwnedTemporaryDocuments();
        var prevTracker = DocumentTrackerAccessor.Current;
        var prevCustody = DocumentTrackerAccessor.TemporaryDocuments;
        DocumentTrackerAccessor.Current = tracker;
        DocumentTrackerAccessor.TemporaryDocuments = custody;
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
            tracker.SyncWithUiApplication(ui);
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
            var release = new TemporaryDocumentReleaseRequest(id, Guid.NewGuid().ToString(), initial.Document!, Discard: true);
            Assert.That(RevitDataRequestService.ResolveTemporaryRelease(release), Is.EqualTo(initial.Document));
            editor.SaveAs(Path.Combine(folder, "Successor.rfa"));
            tracker.SyncWithUiApplication(ui);
            var successor = tracker.TryGet(editor)!;
            Assert.That(successor.Key.Id, Is.Not.EqualTo(initial.Document!.Key));
            var recovered = (TemporaryDocumentData)status.Invoke(null, [new TemporaryDocumentStatusRequest(id)])!;
            Assert.That(recovered.Document, Is.Null);
            AssertRefusal(() => RevitDataRequestService.ReleaseTemporaryDocument(
                release with { ExpectedFence = new(successor.Key.Id, successor.Fence.ToWireFence()) }, null!), "stale-fence");
            Assert.That(editor.IsValidObject, Is.True);
        } finally {
            DocumentTrackerAccessor.Current = prevTracker;
            DocumentTrackerAccessor.TemporaryDocuments = prevCustody;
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
