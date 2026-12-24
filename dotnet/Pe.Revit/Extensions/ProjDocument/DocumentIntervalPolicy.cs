using Pe.Revit.Loader.Documents;
using Pe.Shared.RevitData;

namespace Pe.Revit.Extensions.ProjDocument;

public readonly record struct IntervalOpacity(bool IsOpaque, string? Reason) {
    public static readonly IntervalOpacity Clear = new(false, null);
    public static IntervalOpacity Opaque(string reason) => new(true, reason);
}

public static class DocumentIntervalPolicy {
    public static bool IsOpaqueEdit(this DocumentChange change) =>
        !change.Complete
        || (change.Kind == DocumentChangeKind.Edit
            && change.Added.Count == 0
            && change.Modified.Count == 0
            && change.Deleted.Count == 0);

    public static DocumentIntervalKind ToPortable(this DocumentChangeKind kind) => kind switch {
        DocumentChangeKind.Edit => DocumentIntervalKind.Edit,
        DocumentChangeKind.Saved => DocumentIntervalKind.Saved,
        DocumentChangeKind.SavedAs => DocumentIntervalKind.SavedAs,
        DocumentChangeKind.Synchronized => DocumentIntervalKind.Synchronized,
        DocumentChangeKind.Closed => DocumentIntervalKind.Closed,
        _ => throw new ArgumentOutOfRangeException(nameof(kind), kind, "Unknown DocumentChangeKind.")
    };

    public static DocumentIntervalSnapshot ToPortable(this DocumentInterval interval) =>
        new(
            interval.Complete,
            interval.Changes
                .Select(c => new DocumentIntervalStep(
                    c.Before.ToWire(),
                    c.After.ToWire(),
                    c.Kind.ToPortable(),
                    c.Added,
                    c.Modified,
                    c.Deleted,
                    c.Complete) {
                    AddedUniqueIds = c.AddedUniqueIds, ModifiedUniqueIds = c.ModifiedUniqueIds, DeletedUniqueIds = c.DeletedUniqueIds
                })
                .ToArray()
        );

    public static IntervalOpacity CheckInterval(DocumentInterval interval, DocumentBasis since, DocumentBasis after) {
        var result = DocumentIntervalEvaluator.CheckOpacity(interval.ToPortable(), since.ToWire(), after.ToWire());
        return result.IsOpaque ? IntervalOpacity.Opaque(result.Reason!) : IntervalOpacity.Clear;
    }
}
