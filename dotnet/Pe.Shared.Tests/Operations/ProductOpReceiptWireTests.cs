using Newtonsoft.Json.Linq;
using Pe.Revit.Global.Services.Host;
using Pe.Revit.Tasks;
using Pe.Shared.HostContracts.Bridge;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.RevitData;

namespace Pe.Revit.Tests;

[TestFixture]
public sealed class ProductOpReceiptWireTests {
    [Test]
    public void Sdk_result_preserves_touched_and_raw_evidence() {
        const string evidence = """{"documentKey":"project:test","elementIds":[17]}""";
        var run = new OpRun(new { Updated = 1 }, new Touched.Wrote(["Apply"], 0, 1, 0), evidence, null);

        var (verdict, _, _, result, touched, observed) = SdkOperationReply.FromRun(run).ToWire();

        Assert.That(verdict, Is.EqualTo("ok"));
        Assert.That(JToken.DeepEquals(JToken.Parse(result!), JObject.Parse("""{"updated":1}""")), Is.True);
        Assert.That(JToken.DeepEquals(JToken.Parse(touched!),
            JObject.Parse("""{"kind":"wrote","transactions":["Apply"],"added":0,"modified":1,"deleted":0}""")), Is.True);
        Assert.That(observed, Is.EqualTo(evidence));
        Assert.That(SdkOperationReply.FromRun(run with { EvidenceJson = null }).EvidenceJson, Is.Null);
    }

    [Test]
    public void Parses_the_wire_target_and_rejects_each_changed_fence_component() {
        var target = SdkOperationTarget.Parse("""
            {"key":"project:test","fence":{"incarnationId":"session","openId":"opening","keyEpoch":0}}
            """, required: true)!;
        Assert.That(target.Fence, Is.EqualTo(new DocumentOpenFence("session", "opening", 0)));
        var expected = new Pe.Shared.RevitData.Families.TemporaryDocumentRef("project:test", target.Fence);
        Assert.DoesNotThrow(() => target.RequireMatch(expected));
        foreach (var mismatch in new[] {
                     expected with { Key = "project:other" },
                     expected with { Fence = expected.Fence with { IncarnationId = "restarted" } },
                     expected with { Fence = expected.Fence with { OpenId = "reopened" } },
                     expected with { Fence = expected.Fence with { KeyEpoch = 1 } }
                 })
            Assert.That(Assert.Throws<BridgeOperationException>(() => target.RequireMatch(mismatch))!.Issues.Single().Code,
                Is.EqualTo("stale-fence"));
    }

    [TestCase(null)]
    [TestCase("""{"key":"project:test"}""")]
    [TestCase("""{"key":"project:test","fence":{"incarnationId":"session","openId":"opening","keyEpoch":"0"}}""")]
    [TestCase("""{"key":"project:test","fence":{"incarnationId":"session","openId":"opening","keyEpoch":0,"keyEpoch":1}}""")]
    [TestCase("""{"key":"project:test","fence":{"incarnationId":"session","openId":"opening","keyEpoch":-1}}""")]
    public void Refuses_missing_or_malformed_targets(string? json) {
        var error = Assert.Throws<BridgeOperationException>(() => SdkOperationTarget.Parse(json, required: true))!;
        var reply = SdkOperationReply.FromError(error);
        Assert.That((reply.Verdict, reply.Code), Is.EqualTo(("refused", "stale-fence")));
        if (json is null)
            Assert.That(reply.Message, Is.EqualTo("This operation requires a document target: pass --doc <openId>."));
        Assert.That(JObject.Parse(reply.TouchedJson!)["kind"]!.Value<string>(), Is.EqualTo("none"));
        Assert.That(SdkOperationTarget.Parse(null, required: false), Is.Null);
    }

    [Test]
    public void Refusal_does_not_disguise_an_execution_failure_that_wrote() {
        var refusal = BridgeOperationExceptions.Conflict("Occupied.",
            [BridgeOperationExceptions.Issue("$", "AttemptConflict", "Occupied.", null)]);
        var error = SdkOperationReply.FromError(refusal);
        Assert.That((error.Verdict, error.Code, error.Message), Is.EqualTo(("refused", "AttemptConflict", refusal.Message)));
        Assert.That(SdkOperationReply.FromError(BridgeOperationExceptions.BadRequest("Call gate refused.")).Code,
            Is.EqualTo("OperationRefused"));

        var touched = new Touched.Unauthorized(["Unexpected write"], 0, 1, 0);
        const string evidence = """{"documentKey":"project:test","revision":2}""";
        foreach (var (exception, verdict, code) in new (Exception, string, string)[] {
                     (refusal, "failed", "AttemptConflict"),
                     (BridgeOperationExceptions.Unexpected("UnauthorizedCommit", new Exception("Unexpected write"), ""),
                         "failed", "UnauthorizedCommit"),
                     (new InvalidOperationException("Execution failed."), "failed", "InvalidOperationException"),
                     (new OperationCanceledException("Cancelled after a commit."), "cancelled", "OperationCanceledException")
                 }) {
            var reply = SdkOperationReply.FromRun(new OpRun(null, touched, evidence, exception));
            Assert.That((reply.Verdict, reply.Code, reply.Message, reply.EvidenceJson),
                Is.EqualTo((verdict, code, exception.Message, evidence)));
            Assert.That(JObject.Parse(reply.TouchedJson!)["kind"]!.Value<string>(), Is.EqualTo("unauthorized"));
        }
    }

    [Test]
    public async Task Abandoned_queue_turn_keeps_evidence_until_late_settlement() {
        var abandoned = await SdkOperationReply.FromQueueAsync(new(RevitTaskOutcome.AbandonedStillRunning, null, null, "Still running"));
        Assert.That((abandoned.Verdict, abandoned.Code), Is.EqualTo(("abandoned", "AbandonedStillRunning")));
        Assert.That(JObject.Parse(abandoned.TouchedJson!)["kind"]!.Value<string>(), Is.EqualTo("unknown"));
        var timedOut = await SdkOperationReply.FromQueueAsync(new(RevitTaskOutcome.TimedOut, null, null, "Never started"));
        Assert.That((timedOut.Verdict, timedOut.Code), Is.EqualTo(("timed-out", Pe.Revit.Loader.BridgeWire.Codes.TimedOutBeforeDispatch)));
        Assert.That(JObject.Parse(timedOut.TouchedJson!)["kind"]!.Value<string>(), Is.EqualTo("none"));
        var cancelled = await SdkOperationReply.FromQueueAsync(new(RevitTaskOutcome.CancelledBeforeDispatch, null, null, "Never started"));
        Assert.That((cancelled.Verdict, cancelled.Code), Is.EqualTo(("cancelled", Pe.Revit.Loader.BridgeWire.Codes.CancelledBeforeDispatch)));
        Assert.That(JObject.Parse(cancelled.TouchedJson!)["kind"]!.Value<string>(), Is.EqualTo("none"));

        const string id = "late-request";
        var evidence = new BridgeRequestEvidence();
        evidence.Begin(id);
        var late = new TaskCompletionSource<SdkOperationReply>(TaskCreationOptions.RunContinuationsAsynchronously);
        var observed = new List<(string, string?, string?, string?, string?, string?)>();
        var settle = SdkOperationReply.SettleLateAsync(evidence, id, late.Task,
            (verdict, code, detail, result, touched, observation) => observed.Add((verdict, code, detail, result, touched, observation)));
        Assert.That(evidence.Snapshot().Requests.Single().State, Is.EqualTo("AbandonedStillRunning"));
        Assert.That(observed, Is.Empty);

        var terminal = SdkOperationReply.FromRun(new OpRun(new { Updated = 1 }, new Touched.Wrote(["Apply"], 0, 1, 0),
            """{"documentKey":"project:test","revision":2}""", null));
        late.SetResult(terminal);
        await settle;
        Assert.That(observed.Single(), Is.EqualTo(terminal.ToWire()));
        Assert.That(evidence.Snapshot().Requests, Is.Empty);
    }

    [Test]
    public void Binding_requires_an_initialized_module_registry() {
        Assert.Throws<InvalidOperationException>(() => HostRuntime.RequireModuleRegistry(null));
        var registry = new Pe.Shared.StorageRuntime.Modules.SettingsRuntimeRegistry();
        Assert.That(HostRuntime.RequireModuleRegistry(registry), Is.SameAs(registry));
    }
}
