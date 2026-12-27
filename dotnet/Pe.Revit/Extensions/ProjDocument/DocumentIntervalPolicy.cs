using Pe.Revit.Public.Db;
using Pe.Revit.Public.Identity;
using Pe.Shared.RevitData;

namespace Pe.Revit.Extensions.ProjDocument;

public readonly record struct IntervalOpacity(bool IsOpaque, string? Reason) {
    public static readonly IntervalOpacity Clear = new(false, null);
    public static IntervalOpacity Opaque(string reason) => new(true, reason);
}

public static class DocumentIntervalPolicy {
    public static bool IsOpaqueEdit(this DocumentChange change) =>
        change.IsOpaque
        || (change.SaveKind is null or DocumentSaveKind.None
            && !change.Synchronized
            && change.AddedElementIds.Count == 0
            && change.ModifiedElementIds.Count == 0
            && change.DeletedElementIds.Count == 0);

    public static DocumentIntervalKind ToPortableKind(this DocumentChangeInterval interval) {
        if (interval.Synchronized || interval.SaveKind == DocumentSaveKind.SyncToCentral)
            return DocumentIntervalKind.Synchronized;
        if (interval.SaveKind == DocumentSaveKind.SaveAs)
            return DocumentIntervalKind.SavedAs;
        var hasElements = interval.AddedElementIds.Count > 0
            || interval.ModifiedElementIds.Count > 0
            || interval.DeletedElementIds.Count > 0;
        if (!hasElements && interval.SaveKind == DocumentSaveKind.Save)
            return DocumentIntervalKind.Saved;
        return DocumentIntervalKind.Edit;
    }

    public static DocumentIntervalSnapshot ToPortable(this DocumentChangeInterval interval) {
        if (interval.Verdict == DocumentChangeIntervalVerdict.Opaque)
            return new DocumentIntervalSnapshot(false, []);
        if (interval.Verdict == DocumentChangeIntervalVerdict.Unchanged)
            return new DocumentIntervalSnapshot(true, []);
        if (interval.BeforeBasis is null || interval.CurrentBasis is null)
            return new DocumentIntervalSnapshot(false, []);

        var step = new DocumentIntervalStep(
            interval.BeforeBasis.ToWire(),
            interval.CurrentBasis.ToWire(),
            interval.ToPortableKind(),
            interval.AddedElementIds,
            interval.ModifiedElementIds,
            interval.DeletedElementIds,
            true) {
            DeletedUniqueIds = interval.DeletedUniqueIds ?? []
        };
        return new DocumentIntervalSnapshot(true, [step]);
    }

    public static IntervalOpacity CheckInterval(DocumentChangeInterval interval, DocumentBasis since, DocumentBasis after) {
        if (interval.Verdict == DocumentChangeIntervalVerdict.Opaque)
            return IntervalOpacity.Opaque(interval.OpaqueReason ?? "The edit history since the prior reading is incomplete.");
        var result = DocumentIntervalEvaluator.CheckOpacity(interval.ToPortable(), since.ToWire(), after.ToWire());
        return result.IsOpaque ? IntervalOpacity.Opaque(result.Reason!) : IntervalOpacity.Clear;
    }
}
