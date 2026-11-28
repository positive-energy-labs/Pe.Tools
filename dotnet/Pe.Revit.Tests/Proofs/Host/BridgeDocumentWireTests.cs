using NUnit.Framework;
using Pe.Revit.Global.Services.Host;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Operations;
using Pe.Shared.HostContracts.Bridge;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Families;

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

    private static (object? Wrapper, (string Key, DocumentOpenFence Fence)? Lifetime) Resolve(BridgeRequest request, bool mutation) {
        Assert.That(OpRegistry.TryGet(request.OperationKey, out var op), Is.True);
        return (BridgeAgent.ResolveDocument(op, request, mutation, CancellationToken.None, out var lifetime), lifetime);
    }

    private static void AssertRefusal(TestDelegate run, string code) {
        var error = Assert.Throws<BridgeOperationException>(run);
        Assert.That(error!.Issues.Select(issue => issue.Code), Does.Contain(code));
    }
}
