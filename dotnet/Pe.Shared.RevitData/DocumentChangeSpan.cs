using System.ComponentModel;
namespace Pe.Shared.RevitData;

[Description(
    "Wire copy of the SDK DocumentBasis(Key, Source, Fence, Revision). All four fields together are the\n" +
    "            reuse key: SDK PeDocumentIdentity.ChangesSince matches the whole record.")]
public sealed record DocumentBasisRef(string Key, string Source, DocumentOpenFence Fence, long Revision);

[Description(
    "The SDK edit interval one relevance answer covers: every change from Before through\n" +
    "            After. Families, Space, and Ducts cite the same span for the same edit.")]
public sealed record DocumentChangeSpan(DocumentBasisRef Before, DocumentBasisRef After);

[Description("Which domain evaluates relevance over an SDK change interval.")]
public enum DocumentChangeDomain {
    Any,
    Ducts,
    Families
}

[Description("Domain-specific relevance verdict over a single SDK DocumentChangeSpan.")]
public enum DocumentChangeVerdict {
    Unaffected,
    Affected,
    Unknown
}

public sealed record DocumentChangesRequest(
    DocumentBasisRef Since,
    DocumentChangeDomain? Domain = null
);

[Description(
    "Result of validating an SDK change interval. Unchanged is true only for a complete, empty\n" +
    "interval ending at the requested basis; Verdict carries domain-specific relevance when requested.\n            ")]
public sealed record DocumentChangesData(
    bool Unchanged,
    DocumentChangeVerdict? Verdict = null,
    DocumentChangeSpan? Span = null,
    string? Reason = null
);

public enum DocumentIntervalKind { Edit, Saved, SavedAs, Synchronized, Closed }

public sealed record DocumentIntervalStep(
    DocumentBasisRef Before,
    DocumentBasisRef After,
    DocumentIntervalKind Kind,
    IReadOnlyList<long> Added,
    IReadOnlyList<long> Modified,
    IReadOnlyList<long> Deleted,
    bool Complete
) {
    public IReadOnlyList<string?> AddedUniqueIds { get; init; } = [];
    public IReadOnlyList<string?> ModifiedUniqueIds { get; init; } = [];
    public IReadOnlyList<string?> DeletedUniqueIds { get; init; } = [];

    public bool IsOpaqueEdit =>
        !this.Complete
        || (this.Kind == DocumentIntervalKind.Edit
            && this.Added.Count == 0
            && this.Modified.Count == 0
            && this.Deleted.Count == 0);
}

public sealed record DocumentIntervalSnapshot(bool Complete, IReadOnlyList<DocumentIntervalStep> Steps);

public readonly record struct IntervalOpacityResult(bool IsOpaque, string? Reason) {
    public static readonly IntervalOpacityResult Clear = new(false, null);
    public static IntervalOpacityResult Opaque(string reason) => new(true, reason);
}

public enum DuctsElementImpact {
    Unaffected,
    Relevant,
    Unresolved
}

public static class DocumentIntervalEvaluator {
    public const int OversizedChangeThreshold = 512;

    public static IntervalOpacityResult CheckOpacity(
        DocumentIntervalSnapshot interval,
        DocumentBasisRef since,
        DocumentBasisRef after
    ) {
        if (!interval.Complete)
            return IntervalOpacityResult.Opaque("The edit history since the prior reading is incomplete.");
        if (interval.Steps.Count == 0)
            return since == after
                ? IntervalOpacityResult.Clear
                : IntervalOpacityResult.Opaque("The edit history does not reach the current revision.");
        if (interval.Steps[^1].After != after)
            return IntervalOpacityResult.Opaque("An edit landed after the edit history was read.");
        foreach (var step in interval.Steps) {
            if (step.Kind == DocumentIntervalKind.Saved) continue;
            if (step.Kind != DocumentIntervalKind.Edit)
                return IntervalOpacityResult.Opaque($"The document was {step.Kind}.");
            if (step.IsOpaqueEdit)
                return IntervalOpacityResult.Opaque("An edit named no elements or was incomplete.");
        }
        return IntervalOpacityResult.Clear;
    }

    public static DocumentChangesData EvaluateAny(
        DocumentIntervalSnapshot interval,
        DocumentBasisRef since,
        DocumentBasisRef after
    ) {
        var span = new DocumentChangeSpan(since, after);
        var opacity = CheckOpacity(interval, since, after);
        if (opacity.IsOpaque)
            return new DocumentChangesData(false, DocumentChangeVerdict.Unknown, span, opacity.Reason);
        if (interval.Steps.Count == 0)
            return new DocumentChangesData(true, DocumentChangeVerdict.Unaffected, span);
        var hasEdits = interval.Steps.Any(step => step.Kind == DocumentIntervalKind.Edit);
        return hasEdits
            ? new DocumentChangesData(false, DocumentChangeVerdict.Affected, span, "The document changed.")
            : new DocumentChangesData(false, DocumentChangeVerdict.Unaffected, span, "The document was saved without edits.");
    }

    public static DocumentChangesData EvaluateDucts(
        DocumentIntervalSnapshot interval,
        DocumentBasisRef since,
        DocumentBasisRef after,
        Func<long, DuctsElementImpact> classify
    ) {
        var span = new DocumentChangeSpan(since, after);
        var opacity = CheckOpacity(interval, since, after);
        if (opacity.IsOpaque)
            return new DocumentChangesData(false, DocumentChangeVerdict.Unknown, span, opacity.Reason);
        if (interval.Steps.Count == 0)
            return new DocumentChangesData(true, DocumentChangeVerdict.Unaffected, span);

        var ids = 0;
        foreach (var step in interval.Steps) {
            if (step.Kind != DocumentIntervalKind.Edit) continue;
            ids += step.Added.Count + step.Modified.Count + step.Deleted.Count;
            if (ids > OversizedChangeThreshold)
                return new DocumentChangesData(false, DocumentChangeVerdict.Unknown, span, $"Too many elements changed ({ids}).");
            if (step.Deleted.Count > 0)
                return new DocumentChangesData(false, DocumentChangeVerdict.Unknown, span, "Deleted elements cannot be classified without re-reading.");
            foreach (var id in step.Added.Concat(step.Modified)) {
                var impact = classify(id);
                if (impact == DuctsElementImpact.Unresolved)
                    return new DocumentChangesData(false, DocumentChangeVerdict.Unknown, span, "A changed element could not be read.");
                if (impact == DuctsElementImpact.Relevant)
                    return new DocumentChangesData(false, DocumentChangeVerdict.Affected, span, "A ductwork or HVAC element changed.");
            }
        }

        return new DocumentChangesData(false, DocumentChangeVerdict.Unaffected, span);
    }
}
