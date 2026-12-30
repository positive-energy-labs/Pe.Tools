using Pe.Shared.HostContracts.Run;

namespace Pe.Shared.Portable.Tests.Run;

[TestFixture]
public sealed class RunEnvelopePolicyTests {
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
}
