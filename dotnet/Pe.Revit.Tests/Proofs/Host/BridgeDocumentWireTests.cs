using NUnit.Framework;
using Pe.Revit.Global.Services.Host;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Loader;
using Pe.Revit.Operations;
using Pe.Revit.Scripting.Transport;
using Pe.Shared.HostContracts.Bridge;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Families;
using System.Reflection;
using Newtonsoft.Json;
using Pe.Revit.Tasks;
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
    public void An_act_without_a_fence_is_refused_on_the_Revit_thread() {
        var request = new BridgeRequest("missing-fence", "family.temporary.acquire", "{}", TargetDocumentKey: "project:unsaved:draft");
        AssertRefusal(() => Resolve(request, mutation: true), "stale-fence");
    }

    [Test]
    public void A_queue_outcome_replays_the_resolved_lifetime() {
        var fence = new DocumentOpenFence("process", "open", 2);
        var resolved = new ResolvedDocumentAct("project:file:c:/test.rvt", fence);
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
    public void FirstMatchNotUnique(UIApplication ui) {
        var document = ui.Application.NewProjectDocument(UnitSystem.Imperial);
        var request = RequestFor(document);
        var sibling = ui.Application.NewProjectDocument(UnitSystem.Imperial);
        try {
            // Revit gives new projects distinct draft keys. Inject the collision in the native
            // tracker across the SDK load context, keeping both Revit wrappers and the real gate.
            var lookup = (Delegate)AppDomain.CurrentDomain.GetData("Pe.Revit.Loader.DocumentKeyByOpenId.v1")!;
            var tracker = lookup.Target!.GetType().GetField("tracker", BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic)!
                .GetValue(lookup.Target)!;
            var track = tracker.GetType().GetMethod(nameof(DocumentTracker.Track))!;
            var tracked = track.Invoke(tracker, [sibling])!;
            var keyProperty = tracked.GetType().GetProperty(nameof(TrackedDocument.Key))!;
            var key = keyProperty.GetValue(tracked);
            keyProperty.SetValue(tracked, Activator.CreateInstance(keyProperty.PropertyType, request.TargetDocumentKey!));
            try {
                Assert.That(PeDocumentIdentity.KeyOf(sibling).Value, Is.EqualTo(request.TargetDocumentKey));
                var rows = PeDocumentIdentity.ReadSnapshot().Documents
                    .Where(row => row.Key.Value == request.TargetDocumentKey).ToArray();
                Assert.That(rows, Has.Length.EqualTo(2));
                Assert.That(rows.Select(row => ProductOpDispatcher.ProjectFence(row.Fence)),
                    Does.Contain(request.TargetDocumentFence));
                AssertRefusal(() => Begin(request), "ambiguous");
                Assert.That(OpAttempt.Observe(request.RequestId), Is.TypeOf<OpAttempt.ObservationAbsent>());
            } finally {
                keyProperty.SetValue(tracked, key);
            }
        } finally {
            if (OpAttempt.Observe(request.RequestId) is OpAttempt.ObservationFound)
                Settle(request, BridgeWire.Verdicts.Refused);
            sibling.Close(false);
            document.Close(false);
        }
    }

    [Test]
    public void ValidateBeforeReplay(UIApplication ui) => RecordedAttempt(ui, nameof(ValidateBeforeReplay));

    [Test]
    public void ReplayAfterOpeningEnded(UIApplication ui) => RecordedAttempt(ui, nameof(ReplayAfterOpeningEnded));

    [Test]
    public void ReplayIgnoresDigest(UIApplication ui) => RecordedAttempt(ui, nameof(ReplayIgnoresDigest));

    [Test]
    public void RerunPendingOrUnknown(UIApplication ui) => RecordedAttempt(ui, nameof(RerunPendingOrUnknown));

    private static void RecordedAttempt(UIApplication ui, string mutant) {
        var document = ui.Application.NewProjectDocument(UnitSystem.Imperial);
        var folder = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory(nameof(BridgeDocumentWireTests));
        var request = RequestFor(document);
        try {
            Assert.That(Begin(request).Disposition, Is.EqualTo(OpAttempt.Disposition.Admitted));
            if (mutant == "RerunPendingOrUnknown") {
                Assert.That(Begin(request).Disposition, Is.EqualTo(OpAttempt.Disposition.Pending));
                Settle(request, BridgeWire.Verdicts.Abandoned);
                Assert.That(Begin(request).Disposition, Is.EqualTo(OpAttempt.Disposition.Unknown));
                return;
            }
            Settle(request, BridgeWire.Verdicts.Ok);
            if (mutant == "ReplayIgnoresDigest") {
                Assert.That(Begin(request with { PayloadJson = """{"changed":true}""" }).Disposition,
                    Is.EqualTo(OpAttempt.Disposition.Conflict));
                return;
            }
            if (mutant == "ValidateBeforeReplay")
                document.SaveAs(Path.Combine(folder, "Successor.rvt"));
            else
                document.Close(false);
            var answer = Begin(request);
            Assert.That(answer.Disposition, Is.EqualTo(mutant == "ValidateBeforeReplay"
                ? OpAttempt.Disposition.Replay : OpAttempt.Disposition.Ended));
        } finally {
            if (document.IsValidObject) document.Close(false);
            Directory.Delete(folder, recursive: true);
        }
    }

    [Test]
    public void A_recorded_refusal_replays_after_the_opening_ends(UIApplication ui) {
        var document = ui.Application.NewProjectDocument(UnitSystem.Imperial);
        var request = RequestFor(document);
        try {
            Assert.That(Begin(request).Disposition, Is.EqualTo(OpAttempt.Disposition.Admitted));
            Settle(request, BridgeWire.Verdicts.Refused);
        } finally {
            document.Close(false);
        }
        Assert.That(Begin(request).Disposition, Is.EqualTo(OpAttempt.Disposition.Replay));
    }

    [Test]
    public void BeginAttemptBeforeValidate(UIApplication ui) => StaleAttempt(ui, useWrongOpenId: false);

    [Test]
    public void IgnoreKeyEpoch(UIApplication ui) => StaleAttempt(ui, useWrongOpenId: false);

    [Test]
    public void IgnoreOpenId(UIApplication ui) => StaleAttempt(ui, useWrongOpenId: true);

    private static void StaleAttempt(UIApplication ui, bool useWrongOpenId) {
        var document = ui.Application.NewProjectDocument(UnitSystem.Imperial);
        try {
            var request = RequestFor(document);
            var fence = request.TargetDocumentFence!;
            var wrong = useWrongOpenId ? fence with { OpenId = "another-opening" }
                : fence with { KeyEpoch = fence.KeyEpoch + 1 };
            AssertRefusal(() => Begin(request with { TargetDocumentFence = wrong }), "stale-fence");
            Assert.That(OpAttempt.Observe(request.RequestId), Is.TypeOf<OpAttempt.ObservationAbsent>());
        } finally {
            document.Close(false);
        }
    }

    [Test]
    public void TrustHostCheck(UIApplication ui) {
        var folder = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory(nameof(BridgeDocumentWireTests));
        var path = Path.Combine(folder, "Reopened.rvt");
        var document = ui.Application.NewProjectDocument(UnitSystem.Imperial);
        BridgeRequest? request = null;
        try {
            document.SaveAs(path);
            request = RequestFor(document);
            var hostCut = PeDocumentIdentity.ReadSnapshot().Documents
                .Single(row => row.Key.Value == request.TargetDocumentKey);
            Assert.That(ProductOpDispatcher.ProjectFence(hostCut.Fence), Is.EqualTo(request.TargetDocumentFence));
            document.Close(false);
            document = ui.Application.OpenDocumentFile(path);
            var replacement = RequestFor(document);
            Assert.That(replacement.TargetDocumentKey, Is.EqualTo(request.TargetDocumentKey));
            Assert.That(replacement.TargetDocumentFence, Is.Not.EqualTo(request.TargetDocumentFence));
            AssertRefusal(() => Begin(request), "stale-fence");
            Assert.That(OpAttempt.Observe(request.RequestId), Is.TypeOf<OpAttempt.ObservationAbsent>());
        } finally {
            if (request is not null && OpAttempt.Observe(request.RequestId) is OpAttempt.ObservationFound)
                Settle(request, BridgeWire.Verdicts.Refused);
            if (document.IsValidObject) document.Close(false);
            Directory.Delete(folder, recursive: true);
        }
    }

    [Test]
    public void SkipCallbackFenceRecheck(UIApplication ui) {
        var document = ui.Application.NewProjectDocument(UnitSystem.Imperial);
        var folder = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory(nameof(BridgeDocumentWireTests));
        using var handler = new ScriptingBridgeMessageHandler(() => ui);
        try {
            var request = RequestFor(document);
            Assert.That(Begin(request).Disposition, Is.EqualTo(OpAttempt.Disposition.Admitted));
            var script = handler.ExecuteAsync(new ExecuteRevitScriptRequest("return null;"),
                new RevitDocument(document), new ModelWrite(document), CancellationToken.None);
            Assert.That(script.IsCompleted, Is.False, "The script must wait for its Revit callback.");
            document.SaveAs(Path.Combine(folder, "Successor.rvt"));
            handler.Execute(ui);
            AssertRefusal(() => script.GetAwaiter().GetResult(), "stale-fence");
            Settle(request, BridgeWire.Verdicts.Refused);
        } finally {
            document.Close(false);
            Directory.Delete(folder, recursive: true);
        }
    }

    [Test]
    public void Parameter_callback_refuses_the_admitted_fence_after_Save_As(UIApplication ui) {
        var document = ui.Application.NewProjectDocument(UnitSystem.Imperial);
        var folder = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory(nameof(BridgeDocumentWireTests));
        var runAsync = RevitTaskAccessor.RunAsync;
        var request = RequestFor(document) with { OperationKey = "revit.apply.parameter-values" };
        try {
            var (_, lifetime) = Resolve(request, mutation: true);
            Assert.That(lifetime, Is.Not.Null);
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

    private static BridgeRequest RequestFor(Document document) {
        var key = PeDocumentIdentity.KeyOf(document);
        var row = PeDocumentIdentity.ReadSnapshot().Documents.Single(doc => doc.Key == key);
        return new(Guid.NewGuid().ToString(), "family.temporary.acquire", "{}", TargetDocumentKey: row.Key.Value,
            TargetDocumentFence: ProductOpDispatcher.ProjectFence(row.Fence));
    }

    private static OpAttempt.Result Begin(BridgeRequest request) {
        Assert.That(OpRegistry.TryGet(request.OperationKey, out var op), Is.True);
        return ProductOpDispatcher.BeginAttempt(op, request, true, CancellationToken.None, out _, out _);
    }

    private static void Settle(BridgeRequest request, string verdict) =>
        OpAttempt.Complete(request.RequestId, "pe-tools/bridge", null, verdict, "{}");

    [Test]
    public void An_exact_read_refuses_a_stale_fence_on_the_Revit_thread(UIApplication ui) {
        var document = ui.Application.NewProjectDocument(UnitSystem.Imperial);
        try {
            var key = PeDocumentIdentity.KeyOf(document);
            var row = PeDocumentIdentity.ReadSnapshot().Documents.Single(doc => doc.Key == key);
            var stale = ProductOpDispatcher.ProjectFence(row.Fence)! with { KeyEpoch = row.Fence.KeyEpoch + 1 };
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
                release with { ExpectedFence = new(successorKey.Value, ProductOpDispatcher.ProjectFence(successor.Fence)!) }, null!), "stale-fence");
            Assert.That(editor.IsValidObject, Is.True);
        } finally {
            if (editor is { IsValidObject: true }) editor.Close(false);
            project.Close(false);
            Directory.Delete(folder, recursive: true);
        }
    }

    private static (object? Wrapper, (string Key, DocumentOpenFence Fence)? Lifetime) Resolve(BridgeRequest request, bool mutation) {
        Assert.That(OpRegistry.TryGet(request.OperationKey, out var op), Is.True);
        var wrapper = ProductOpDispatcher.ResolveDocument(op, request, mutation, CancellationToken.None, out var lifetime);
        return (wrapper, lifetime is null ? null : (lifetime.Key, lifetime.Fence));
    }

    private static void AssertRefusal(TestDelegate run, string code) {
        var error = Assert.Throws<BridgeOperationException>(run);
        Assert.That(error!.Issues.Select(issue => issue.Code), Does.Contain(code));
    }
}
