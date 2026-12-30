using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.Revit.Operations;
using Pe.Shared.HostContracts.Run;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Serialization;
using PeSdk.Public.Operations;
using PeSdk.Public.Wire;

namespace Pe.Shared.Portable.Tests.Run;

[TestFixture]
public sealed class RunEnvelopePolicyTests {
    [TestCase(RunMode.Read)]
    [TestCase(RunMode.Preview)]
    [TestCase(RunMode.Commit)]
    public void Uncaught_failure_preserves_rollback_evidence_and_effects(RunMode mode) {
        var failure = new InvalidOperationException("work failed");
        var settled = false;
        int Work() {
            try { throw failure; }
            finally { settled = true; }
        }
        var result = RunEnvelopeResult<int>.Capture(Work,
            () => (new RunEnvelopeDiagnostics(mode, true, false, null, null, settled, false, null, [], [], false, true, []), []),
            _ => RunEnvelopePolicy.EvaluatePostRollbackChecks(settled, false, false, false, [], []), []);
        Assert.That(result.Succeeded, Is.False);
        Assert.That(result.Failure, Is.SameAs(failure));
        Assert.That(result.Diagnostics.Knowledge(), Is.EqualTo(EffectKnowledge.Unchanged));
        var response = RunResponse.Failure("throw", RunOutcome.Failed, mode, new("SCRIPT_RUNTIME_FAILED", result.Failure!.Message), envelope: result.Diagnostics);
        var wire = JObject.Parse(JsonConvert.SerializeObject(response, RevitDataJson.Wire));
        Assert.That(wire["envelope"]!["rolledBack"]!.Value<bool>(), Is.True);
        Assert.That(wire["envelope"]!["postRollbackRestored"]!.Value<bool>(), Is.True);
        Assert.That(wire["envelope"]!["postRollbackChecks"]!.Count(), Is.EqualTo(5));
        Assert.That(wire["envelope"]!["blockedIrreversibleEvents"], Is.TypeOf<JArray>());
        Assert.That(wire.Value<string>("failureClass"), Is.EqualTo("SCRIPT_RUNTIME_FAILED"));
        Assert.That((result.Diagnostics with { RecoveryUncertain = true }).Knowledge(), Is.EqualTo(EffectKnowledge.Unknown));
        Assert.That((result.Diagnostics with { PostRollbackRestored = false }).Knowledge(), Is.EqualTo(EffectKnowledge.Unknown));
        Assert.That((result.Diagnostics with { RolledBack = false }).Knowledge(), Is.EqualTo(EffectKnowledge.Unknown));
        Assert.That(RunEnvelopeDiagnostics.Skipped(mode, "allow-irreversible").Knowledge(), Is.EqualTo(EffectKnowledge.Unknown));
    }

    [Test]
    public void Failed_inspection_retains_the_original_exception_and_guard_events() {
        var failure = new OperationCanceledException();
        var result = RunEnvelopeResult<int>.Capture(() => throw failure,
            () => (new RunEnvelopeDiagnostics(RunMode.Commit, true, false, null, null, true, false, null, [], [], false, true,
                [new("DocumentSaving", null, true, true)]), []), _ => throw new InvalidOperationException("closed"), []);
        Assert.That(result.Failure, Is.SameAs(failure));
        Assert.That(result.Diagnostics.PostRollbackRestored, Is.False);
        Assert.That(result.Diagnostics.PostRollbackResidue.Single().Kind, Is.EqualTo("inspection-failed"));
        Assert.That(result.Diagnostics.RecoveryUncertain, Is.True);
        Assert.That(result.Diagnostics.Knowledge(), Is.EqualTo(EffectKnowledge.Unknown));
        Assert.That(result.ViolationCode, Is.EqualTo(RunEnvelopePolicy.IrreversibleEventBlockedCode));
    }

    [Test]
    public void Preview_refuses_attached_workshared_model_with_detached_guidance() {
        var refusal = RunEnvelopePolicy.ValidateDocumentForMode(
            RunMode.Preview,
            hasDocument: true,
            isWorkshared: true,
            isDetached: false,
            isReadOnly: false,
            isModifiable: false
        );

        Assert.That(refusal, Is.Not.Null);
        Assert.That(refusal!.Code, Is.EqualTo(RunEnvelopePolicy.PreviewWorksharedAttachedCode));
        Assert.That(refusal.Message, Does.Contain("detached-discard-worksets"));
    }

    [Test]
    public void Preview_allows_detached_workshared_model_and_refuses_readonly_or_modifiable() {
        Assert.That(
            RunEnvelopePolicy.ValidateDocumentForMode(
                RunMode.Preview, hasDocument: true, isWorkshared: true, isDetached: true, isReadOnly: false, isModifiable: false),
            Is.Null
        );

        Assert.That(
            RunEnvelopePolicy.ValidateDocumentForMode(
                RunMode.Preview, hasDocument: true, isWorkshared: false, isDetached: false, isReadOnly: true, isModifiable: false)?.Code,
            Is.EqualTo(RunEnvelopePolicy.PreviewRefusedCode)
        );

        Assert.That(
            RunEnvelopePolicy.ValidateDocumentForMode(
                RunMode.Preview, hasDocument: true, isWorkshared: false, isDetached: false, isReadOnly: false, isModifiable: true)?.Code,
            Is.EqualTo(RunEnvelopePolicy.PreviewRefusedCode)
        );

        Assert.That(
            RunEnvelopePolicy.ValidateDocumentForMode(
                RunMode.Preview, hasDocument: false, isWorkshared: false, isDetached: false, isReadOnly: false, isModifiable: false)?.Code,
            Is.EqualTo(RunEnvelopePolicy.PreviewRefusedCode)
        );

        Assert.That(
            RunEnvelopePolicy.ValidateDocumentForMode(
                RunMode.Commit, hasDocument: true, isWorkshared: true, isDetached: false, isReadOnly: false, isModifiable: false),
            Is.Null
        );
    }

    [Test]
    public void OuterTransactionGroup_opens_for_read_preview_and_default_commit_and_skips_only_when_allowed() {
        var readWritable = RunEnvelopePolicy.DecideOuterTransactionGroup(RunMode.Read, false, true, false, false);
        Assert.That(readWritable, Is.EqualTo(new OuterTransactionGroupDecision(true, false, null)));

        var readOnly = RunEnvelopePolicy.DecideOuterTransactionGroup(RunMode.Read, false, true, true, false);
        Assert.That(readOnly, Is.EqualTo(new OuterTransactionGroupDecision(false, false, "read-only-document")));

        var readModifiable = RunEnvelopePolicy.DecideOuterTransactionGroup(RunMode.Read, false, true, false, true);
        Assert.That(readModifiable, Is.EqualTo(new OuterTransactionGroupDecision(false, false, "document-already-modifiable")));

        var preview = RunEnvelopePolicy.DecideOuterTransactionGroup(RunMode.Preview, false, true, false, false);
        Assert.That(preview, Is.EqualTo(new OuterTransactionGroupDecision(true, false, null)));

        var commitDefault = RunEnvelopePolicy.DecideOuterTransactionGroup(RunMode.Commit, false, true, false, false);
        Assert.That(commitDefault, Is.EqualTo(new OuterTransactionGroupDecision(true, true, null)));

        var commitIrreversible = RunEnvelopePolicy.DecideOuterTransactionGroup(RunMode.Commit, true, true, false, false);
        Assert.That(commitIrreversible, Is.EqualTo(new OuterTransactionGroupDecision(false, false, "allow-irreversible")));

        var noDoc = RunEnvelopePolicy.DecideOuterTransactionGroup(RunMode.Commit, false, false, false, false);
        Assert.That(noDoc, Is.EqualTo(new OuterTransactionGroupDecision(false, false, "no-document")));
    }

    [Test]
    public void Irreversible_guards_attach_whenever_allowIrreversible_is_false() {
        Assert.That(RunEnvelopePolicy.ShouldAttachIrreversibleGuards(allowIrreversible: false), Is.True);
        Assert.That(RunEnvelopePolicy.ShouldAttachIrreversibleGuards(allowIrreversible: true), Is.False);
    }

    private sealed class NativeDocumentWrapper(int nativeHandle, string title) {
        public int NativeHandle { get; } = nativeHandle;
        public string Title { get; } = title;
        public override bool Equals(object? obj) => obj is NativeDocumentWrapper other && this.NativeHandle == other.NativeHandle;
        public override int GetHashCode() => this.NativeHandle;
    }

    [Test]
    public void Closing_protects_existing_documents_across_distinct_wrappers_but_allows_a_transient_copy_with_the_same_name() {
        var primary = new NativeDocumentWrapper(1, "Project");
        var secondary = new NativeDocumentWrapper(2, "Family");
        var secondaryDistinctWrapper = new NativeDocumentWrapper(2, "Family");
        var open = new[] { primary, secondary }.ToList();
        var blockClose = RunEnvelopePolicy.BlockCloseOfOpenDocuments(open);
        var scratch = new NativeDocumentWrapper(3, "Family");
        open.Add(scratch);
        Assert.That(ReferenceEquals(secondary, secondaryDistinctWrapper), Is.False);
        Assert.That(blockClose(primary), Is.True);
        Assert.That(blockClose(secondary), Is.True);
        Assert.That(blockClose(secondaryDistinctWrapper), Is.True);
        Assert.That(blockClose(scratch), Is.False);
        Assert.That(blockClose(null), Is.True);
    }

    [Test]
    public void PostRollbackChecks_cover_all_five_checks_and_detect_each_residue_failure() {
        var clean = RunEnvelopePolicy.EvaluatePostRollbackChecks(
            rolledBack: true,
            isModifiable: false,
            dirtyBefore: false,
            dirtyAfter: false,
            survivingAdded: [],
            missingDeleted: []
        );
        Assert.That(clean.Restored, Is.True);
        Assert.That(clean.Residue, Is.Empty);
        Assert.That(clean.Checks, Is.EqualTo(new[] {
            "rollback-status",
            "document-not-modifiable",
            "document-dirty-state",
            "added-absent",
            "deleted-present"
        }));

        var failed = RunEnvelopePolicy.EvaluatePostRollbackChecks(
            rolledBack: false,
            isModifiable: true,
            dirtyBefore: false,
            dirtyAfter: true,
            survivingAdded: [(101L, "uid-101")],
            missingDeleted: [202L]
        );
        Assert.That(failed.Restored, Is.False);
        Assert.That(failed.Residue.Select(r => r.Kind), Is.EqualTo(new[] {
            "rollback-failed",
            "modifiable",
            "document-dirty-after-rollback",
            "still-present",
            "still-missing"
        }));
    }

    [Test]
    public void SelfManagedRollback_members_are_allowed_on_attached_workshared_models_while_source_preview_remains_refused() {
        Assert.That(
            RunEnvelopePolicy.ValidateDocumentForMode(
                RunMode.Preview, hasDocument: true, isWorkshared: true, isDetached: false, isReadOnly: false, isModifiable: false, selfManagedRollback: true),
            Is.Null
        );
        Assert.That(
            RunEnvelopePolicy.ValidateDocumentForMode(
                RunMode.Read, hasDocument: true, isWorkshared: true, isDetached: false, isReadOnly: false, isModifiable: false, selfManagedRollback: true),
            Is.Null
        );
        Assert.That(
            RunEnvelopePolicy.ValidateDocumentForMode(
                RunMode.Preview, hasDocument: true, isWorkshared: true, isDetached: false, isReadOnly: false, isModifiable: false, selfManagedRollback: false)?.Code,
            Is.EqualTo(RunEnvelopePolicy.PreviewWorksharedAttachedCode)
        );
        Assert.That(
            RunEnvelopePolicy.DecideOuterTransactionGroup(RunMode.Read, false, hasDocument: true, isReadOnly: false, isModifiable: false, selfManagedRollback: true),
            Is.EqualTo(new OuterTransactionGroupDecision(false, false, "self-managed-rollback"))
        );
        Assert.That(
            RunEnvelopePolicy.DecideOuterTransactionGroup(RunMode.Preview, false, hasDocument: true, isReadOnly: false, isModifiable: false, selfManagedRollback: true),
            Is.EqualTo(new OuterTransactionGroupDecision(false, false, "self-managed-rollback"))
        );
        var rolledBackChange = new ObservedChange("Project", ["PE Sandbox preview"], 1, 0, 0, true) { RolledBack = true };
        var memberResult = RunEnvelopeResult<int>.Capture(() => 7,
            () => (RunEnvelopeDiagnostics.Skipped(RunMode.Read, "self-managed-rollback"), [rolledBackChange]),
            _ => RunEnvelopePolicy.EvaluatePostRollbackChecks(true, false, false, false, [], []), [], selfManagedRollback: true);
        Assert.That(memberResult.Succeeded, Is.True);
        Assert.That(memberResult.Diagnostics.ReadModeMutationBlocked, Is.False);
        var arbitraryReadResult = RunEnvelopeResult<int>.Capture(() => 7,
            () => (new RunEnvelopeDiagnostics(RunMode.Read, true, false, null, null, true, false, null, [], [], false, true, []), [rolledBackChange]),
            _ => RunEnvelopePolicy.EvaluatePostRollbackChecks(true, false, false, false, [], []), [], selfManagedRollback: false);
        Assert.That(arbitraryReadResult.Diagnostics.ReadModeMutationBlocked, Is.True);
        Assert.That(arbitraryReadResult.ViolationCode, Is.EqualTo(RunEnvelopePolicy.ReadModeMutationBlockedCode));
    }

    [Test]
    public void ExecuteRevitScriptRequest_defaults_allowIrreversible_to_false_and_deserializes_opt_in() {
        var defaultReq = JsonConvert.DeserializeObject<ExecuteRevitScriptRequest>("""{"scriptContent":"WriteLine(1);"}""", RevitDataJson.Wire)!;
        Assert.That(defaultReq.AllowIrreversible, Is.False);
        var optInReq = JsonConvert.DeserializeObject<ExecuteRevitScriptRequest>("""{"sourcePath":"src/SaveVariant.cs","allowIrreversible":true}""", RevitDataJson.Wire)!;
        Assert.That(optInReq.AllowIrreversible, Is.True);
    }
}
