using Pe.Revit.Loader.Documents;

namespace Pe.Revit.Extensions.ProjDocument;

/// <summary>Result of validating an SDK document change interval before domain classification.</summary>
public readonly record struct IntervalOpacity(bool IsOpaque, string? Reason) {
    public static readonly IntervalOpacity Clear = new(false, null);
    public static IntervalOpacity Opaque(string reason) => new(true, reason);
}

/// <summary>
///     The single opacity rule for SDK document edits shared by Space, Families, and DocShadow.
///     A save moves the revision without changing content; any incomplete change, non-edit transition
///     (sync/close), gap to the observed basis, or Edit that names zero elements (transaction-group rollback)
///     is opaque and must force re-acquisition or cache invalidation.
/// </summary>
public static class DocumentIntervalPolicy {
    public static bool IsOpaqueEdit(this DocumentChange change) =>
        !change.Complete
        || (change.Kind == DocumentChangeKind.Edit
            && change.Added.Count == 0
            && change.Modified.Count == 0
            && change.Deleted.Count == 0);

    public static IntervalOpacity CheckInterval(DocumentInterval interval, DocumentBasis since, DocumentBasis after) {
        if (!interval.Complete)
            return IntervalOpacity.Opaque("The edit history since the prior reading is incomplete.");
        if (interval.Changes.Count == 0)
            return since == after
                ? IntervalOpacity.Clear
                : IntervalOpacity.Opaque("The edit history does not reach the current revision.");
        if (interval.Changes[^1].After != after)
            return IntervalOpacity.Opaque("An edit landed after the edit history was read.");
        foreach (var change in interval.Changes) {
            if (change.Kind == DocumentChangeKind.Saved) continue;
            if (change.Kind != DocumentChangeKind.Edit)
                return IntervalOpacity.Opaque($"The document was {change.Kind}.");
            if (change.IsOpaqueEdit())
                return IntervalOpacity.Opaque("An edit named no elements or was incomplete.");
        }
        return IntervalOpacity.Clear;
    }
}
