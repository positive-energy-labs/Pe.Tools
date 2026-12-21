using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.Scripting.Execution;

namespace Pe.Shared.Tests.Scripting;

public sealed class ScriptChangeLedgerTests {
    [Test]
    public void Warning_can_only_match_the_next_observed_commit_across_all_documents() {
        ScriptRaisedFailure warning = new("warning", "Warning", "definition", [], "Edit", 1);
        ScriptFailureOutcome Outcome(params string[][] commits) =>
            ScriptChangeLedger.Failures(ScriptPermissionMode.NoTransaction, commits, [warning]).Single().Outcome;

        Assert.That(Outcome(["Edit"], ["Edit"]), Is.EqualTo(ScriptFailureOutcome.Committed));
        Assert.That(Outcome(["Edit"], ["Other"], ["Edit"]), Is.EqualTo(ScriptFailureOutcome.RolledBack));
        Assert.That(Outcome(["Edit"]), Is.EqualTo(ScriptFailureOutcome.RolledBack));
    }

    [Test]
    public void Failed_group_rollback_applies_to_the_target_and_fenced_sibling_but_never_a_document_opened_by_the_script() {
        var changes = ScriptChangeLedger.Changes(ScriptPermissionMode.NoTransaction,
            [new ScriptCommit(["Edit"], [42], [], [])], [], new ScriptUndo(RolledBack: true),
            fenced: [new ScriptFencedCommit("Sibling", ["Edit sibling"], 1)], failed: true, targetDocument: "Target",
            openedDocumentCommits: [new ScriptOpenedDocumentCommit("Opened", ["Edit opened"])]);
        Assert.That(changes.Kept, Is.False);
        Assert.That(changes.Added.Ids, Is.EqualTo(new[] { 42L }));
        Assert.That(changes.Summary, Does.Contain("nothing changed in 'Target'"));
        Assert.That(changes.Summary, Does.Contain("'Sibling', which it was not run on. That was rolled back"));
        Assert.That(changes.Summary, Does.Contain("'Opened', which the script opened itself. That was not rolled back"));
    }
}
