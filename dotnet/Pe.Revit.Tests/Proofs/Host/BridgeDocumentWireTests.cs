using NUnit.Framework;
using Pe.Revit.Global.Services.Host;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Operations;
using Pe.Shared.HostContracts.Bridge;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Families;
using System.Reflection;
using Newtonsoft.Json;
using Pe.Revit.Tasks;

namespace Pe.Revit.Tests.Proofs;

[TestFixture]
public sealed class BridgeDocumentWireTests {
    [OneTimeSetUp]
    public void RegisterOps() {
        _ = OpRegistry.RegisterFromLoadedPeAssemblies();
        _ = OpRegistry.Bind(new RevitDataRequestService());
    }

    [Test]
    public void An_act_without_a_fence_is_refused_on_the_Revit_thread() {
        var request = new BridgeRequest("missing-fence", "family.temporary.acquire", "{}", TargetDocumentKey: "project:unsaved:draft");
        AssertRefusal(() => Resolve(request, mutation: true), "stale-fence");
    }

    [Test]
    public void A_queue_outcome_replays_the_resolved_lifetime() {
        var fence = new DocumentOpenFence("process", "open", 2);
        var resolved = new BridgeAgent.ResolvedDocumentAct("project:file:c:/test.rvt", fence);
        var response = BridgeAgent.QueueOutcomeResponse("abandoned", 423, RevitTaskOutcome.AbandonedStillRunning,
            "Abandoned", 0, 0, new Touched.Unknown(TouchedUnknownReason.CancelledMidEffect), resolved);
        var bytes = JsonConvert.SerializeObject(response, SdkOperations.Json);
        var replay = JsonConvert.DeserializeObject<BridgeResponse>(bytes, SdkOperations.Json);
        Assert.That((replay!.ResolvedDocumentKey, replay.ResolvedFence), Is.EqualTo((resolved.Key, resolved.Fence)));
    }

    [Test]
    public void Read_and_act_use_the_SDK_key_and_return_the_exact_lifetime(UIApplication ui) {
        var document = ui.Application.NewProjectDocument(UnitSystem.Imperial);
        try {
            var key = PeDocumentIdentity.KeyOf(document);
            var row = PeDocumentIdentity.ReadSnapshot().Documents.Single(document => document.Key == key);
            var fence = new DocumentOpenFence(row.Fence.IncarnationId, row.Fence.OpenId, row.Fence.KeyEpoch);
            var read = new BridgeRequest("key-read", "revit.detail.elements", "{}", TargetDocumentKey: key.Value);
            var act = new BridgeRequest("key-act", "family.temporary.acquire", "{}", TargetDocumentKey: key.Value,
                TargetDocumentFence: fence);

            foreach (var (request, mutation) in new[] { (read, false), (act, true) }) {
                var (wrapper, lifetime) = Resolve(request, mutation);
                Assert.That(wrapper, Is.Not.Null);
                Assert.That(lifetime, Is.EqualTo((key.Value, fence)));
            }
        } finally {
            document.Close(false);
        }
    }

    [Test]
    public void A_read_refuses_duplicate_roster_keys(UIApplication ui) {
        var document = ui.Application.NewProjectDocument(UnitSystem.Imperial);
        try {
            var key = PeDocumentIdentity.KeyOf(document);
            var row = PeDocumentIdentity.ReadSnapshot().Documents.Single(document => document.Key == key);
            var duplicate = row with { Fence = row.Fence with { OpenId = "another-open" } };
            AssertRefusal(() => BridgeAgent.ResolveReadTarget(key.Value, [row, duplicate]), "ambiguous");
        } finally {
            document.Close(false);
        }
    }

    [Test]
    public void An_exact_read_refuses_a_stale_fence_on_the_Revit_thread(UIApplication ui) {
        var document = ui.Application.NewProjectDocument(UnitSystem.Imperial);
        try {
            var key = PeDocumentIdentity.KeyOf(document);
            var row = PeDocumentIdentity.ReadSnapshot().Documents.Single(doc => doc.Key == key);
            var stale = BridgeAgent.ProjectFence(row.Fence)! with { KeyEpoch = row.Fence.KeyEpoch + 1 };
            var request = new BridgeRequest("stale-read", "revit.detail.elements", "{}", TargetDocumentKey: key.Value,
                TargetDocumentFence: stale);
            AssertRefusal(() => Resolve(request, mutation: false), "stale-fence");
        } finally {
            document.Close(false);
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
                release with { ExpectedFence = new(successorKey.Value, BridgeAgent.ProjectFence(successor.Fence)!) }, null!), "stale-fence");
            Assert.That(editor.IsValidObject, Is.True);
        } finally {
            if (editor is { IsValidObject: true }) editor.Close(false);
            project.Close(false);
            Directory.Delete(folder, recursive: true);
        }
    }

    private static (object? Wrapper, (string Key, DocumentOpenFence Fence)? Lifetime) Resolve(BridgeRequest request, bool mutation) {
        Assert.That(OpRegistry.TryGet(request.OperationKey, out var op), Is.True);
        var wrapper = BridgeAgent.ResolveDocument(op, request, mutation, CancellationToken.None, out var lifetime);
        return (wrapper, lifetime is null ? null : (lifetime.Key, lifetime.Fence));
    }

    private static void AssertRefusal(TestDelegate run, string code) {
        var error = Assert.Throws<BridgeOperationException>(run);
        Assert.That(error!.Issues.Select(issue => issue.Code), Does.Contain(code));
    }
}
