using Pe.Shared.RevitData;

namespace Pe.Shared.Portable.Tests.RevitData;

/// <summary>
///     J7 portable proofs over <see cref="DocumentIntervalEvaluator" />: one SDK edit interval produces
///     domain-specific verdicts while every missing, opaque, oversized, deleted, or unresolved interval
///     fails closed to <see cref="DocumentChangeVerdict.Unknown" />.
/// </summary>
[TestFixture]
public sealed class DocumentIntervalRelevanceTests {
    private static readonly DocumentBasisRef Rev1 = new("project:file:chadds", "project:file:central", new("inc-1", "open-1", 0), 1);
    private static readonly DocumentBasisRef Rev2 = Rev1 with { Revision = 2 };
    private static readonly DocumentBasisRef Rev3 = Rev1 with { Revision = 3 };

    private static DocumentIntervalStep EditStep(
        DocumentBasisRef before,
        DocumentBasisRef after,
        long[]? added = null,
        long[]? modified = null,
        long[]? deleted = null,
        bool complete = true
    ) => new(before, after, DocumentIntervalKind.Edit, added ?? [], modified ?? [], deleted ?? [], complete);

    private static DocumentIntervalStep SaveStep(DocumentBasisRef before, DocumentBasisRef after) =>
        new(before, after, DocumentIntervalKind.Saved, [], [], [], true);

    [Test]
    public void Empty_interval_at_same_basis_is_unchanged_and_unaffected() {
        var interval = new DocumentIntervalSnapshot(true, []);
        var any = DocumentIntervalEvaluator.EvaluateAny(interval, Rev1, Rev1);
        var ducts = DocumentIntervalEvaluator.EvaluateDucts(interval, Rev1, Rev1, _ => throw new InvalidOperationException());

        Assert.Multiple(() => {
            Assert.That(any.Unchanged, Is.True);
            Assert.That(any.Verdict, Is.EqualTo(DocumentChangeVerdict.Unaffected));
            Assert.That(any.Span, Is.EqualTo(new DocumentChangeSpan(Rev1, Rev1)));
            Assert.That(ducts.Unchanged, Is.True);
            Assert.That(ducts.Verdict, Is.EqualTo(DocumentChangeVerdict.Unaffected));
            Assert.That(ducts.Span, Is.EqualTo(new DocumentChangeSpan(Rev1, Rev1)));
        });
    }

    [Test]
    public void One_non_mep_entrant_edit_leaves_ducts_unaffected_while_any_sees_edit_on_same_span() {
        // Placing a GenericModel family instance into an empty route: Space invalidates the route,
        // Families updates counts without evicting authored definitions, and Ducts is Unaffected.
        var step = EditStep(Rev1, Rev2, added: [7001]);
        var interval = new DocumentIntervalSnapshot(true, [step]);
        var span = new DocumentChangeSpan(Rev1, Rev2);

        var any = DocumentIntervalEvaluator.EvaluateAny(interval, Rev1, Rev2);
        var ducts = DocumentIntervalEvaluator.EvaluateDucts(interval, Rev1, Rev2,
            id => id == 7001 ? DuctsElementImpact.Unaffected : DuctsElementImpact.Relevant);

        Assert.Multiple(() => {
            Assert.That(any.Unchanged, Is.False);
            Assert.That(any.Verdict, Is.EqualTo(DocumentChangeVerdict.Affected));
            Assert.That(any.Span, Is.EqualTo(span));
            Assert.That(ducts.Unchanged, Is.False);
            Assert.That(ducts.Verdict, Is.EqualTo(DocumentChangeVerdict.Unaffected));
            Assert.That(ducts.Span, Is.EqualTo(span));
        });
    }

    [Test]
    public void Relevant_duct_or_mep_type_change_marks_ducts_affected() {
        var step = EditStep(Rev1, Rev2, modified: [501, 502]);
        var interval = new DocumentIntervalSnapshot(true, [step]);

        var result = DocumentIntervalEvaluator.EvaluateDucts(interval, Rev1, Rev2,
            id => id == 502 ? DuctsElementImpact.Relevant : DuctsElementImpact.Unaffected);

        Assert.Multiple(() => {
            Assert.That(result.Unchanged, Is.False);
            Assert.That(result.Verdict, Is.EqualTo(DocumentChangeVerdict.Affected));
            Assert.That(result.Span, Is.EqualTo(new DocumentChangeSpan(Rev1, Rev2)));
        });
    }

    [Test]
    public void Save_between_unrelated_edits_keeps_ducts_unaffected() {
        var interval = new DocumentIntervalSnapshot(true, [
            SaveStep(Rev1, Rev2),
            EditStep(Rev2, Rev3, modified: [42])
        ]);

        var result = DocumentIntervalEvaluator.EvaluateDucts(interval, Rev1, Rev3, _ => DuctsElementImpact.Unaffected);

        Assert.Multiple(() => {
            Assert.That(result.Unchanged, Is.False);
            Assert.That(result.Verdict, Is.EqualTo(DocumentChangeVerdict.Unaffected));
            Assert.That(result.Span, Is.EqualTo(new DocumentChangeSpan(Rev1, Rev3)));
        });
    }

    [Test]
    public void Missing_or_incomplete_interval_returns_unknown() {
        var incomplete = new DocumentIntervalSnapshot(false, []);
        var result = DocumentIntervalEvaluator.EvaluateDucts(incomplete, Rev1, Rev2, _ => throw new InvalidOperationException());

        Assert.Multiple(() => {
            Assert.That(result.Unchanged, Is.False);
            Assert.That(result.Verdict, Is.EqualTo(DocumentChangeVerdict.Unknown));
            Assert.That(result.Reason, Does.Contain("incomplete"));
        });
    }

    [Test]
    public void Empty_interval_with_mismatched_basis_returns_unknown() {
        var gap = new DocumentIntervalSnapshot(true, []);
        var result = DocumentIntervalEvaluator.EvaluateDucts(gap, Rev1, Rev2, _ => throw new InvalidOperationException());

        Assert.That(result.Verdict, Is.EqualTo(DocumentChangeVerdict.Unknown));
    }

    [Test]
    public void Zero_element_edit_rollback_is_opaque_and_returns_unknown() {
        var rollback = new DocumentIntervalSnapshot(true, [EditStep(Rev1, Rev2)]);
        var result = DocumentIntervalEvaluator.EvaluateDucts(rollback, Rev1, Rev2, _ => throw new InvalidOperationException());

        Assert.Multiple(() => {
            Assert.That(result.Verdict, Is.EqualTo(DocumentChangeVerdict.Unknown));
            Assert.That(result.Reason, Does.Contain("no elements"));
        });
    }

    [TestCase(DocumentIntervalKind.Synchronized)]
    [TestCase(DocumentIntervalKind.SavedAs)]
    [TestCase(DocumentIntervalKind.Closed)]
    public void Non_edit_non_save_transition_is_opaque(DocumentIntervalKind kind) {
        var step = new DocumentIntervalStep(Rev1, Rev2, kind, [], [], [], true);
        var result = DocumentIntervalEvaluator.EvaluateDucts(new DocumentIntervalSnapshot(true, [step]), Rev1, Rev2,
            _ => throw new InvalidOperationException());

        Assert.That(result.Verdict, Is.EqualTo(DocumentChangeVerdict.Unknown));
    }

    [Test]
    public void Deleted_element_cannot_be_proven_unaffected_and_returns_unknown() {
        var step = EditStep(Rev1, Rev2, deleted: [888]);
        var result = DocumentIntervalEvaluator.EvaluateDucts(new DocumentIntervalSnapshot(true, [step]), Rev1, Rev2,
            _ => DuctsElementImpact.Unaffected);

        Assert.That(result.Verdict, Is.EqualTo(DocumentChangeVerdict.Unknown));
    }

    [Test]
    public void Unresolved_element_forces_unknown() {
        var step = EditStep(Rev1, Rev2, modified: [999]);
        var result = DocumentIntervalEvaluator.EvaluateDucts(new DocumentIntervalSnapshot(true, [step]), Rev1, Rev2,
            _ => DuctsElementImpact.Unresolved);

        Assert.That(result.Verdict, Is.EqualTo(DocumentChangeVerdict.Unknown));
    }

    [Test]
    public void Oversized_delta_forces_unknown() {
        var many = Enumerable.Range(1, DocumentIntervalEvaluator.OversizedChangeThreshold + 1).Select(i => (long)i).ToArray();
        var step = EditStep(Rev1, Rev2, modified: many);
        var result = DocumentIntervalEvaluator.EvaluateDucts(new DocumentIntervalSnapshot(true, [step]), Rev1, Rev2,
            _ => DuctsElementImpact.Unaffected);

        Assert.That(result.Verdict, Is.EqualTo(DocumentChangeVerdict.Unknown));
    }

    [Test]
    public void Tail_basis_mismatch_forces_unknown() {
        var step = EditStep(Rev1, Rev2, modified: [42]);
        var result = DocumentIntervalEvaluator.EvaluateDucts(new DocumentIntervalSnapshot(true, [step]), Rev1, Rev3,
            _ => DuctsElementImpact.Unaffected);

        Assert.That(result.Verdict, Is.EqualTo(DocumentChangeVerdict.Unknown));
    }
}
