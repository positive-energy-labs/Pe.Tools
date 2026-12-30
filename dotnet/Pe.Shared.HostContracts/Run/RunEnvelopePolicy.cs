namespace Pe.Shared.HostContracts.Run;

public sealed record OuterTransactionGroupDecision(
    bool OpenGroup,
    bool AssimilateOnSuccess,
    string? SkipReason
);

public sealed record PostRollbackEvaluation(
    bool Restored,
    IReadOnlyList<string> Checks,
    IReadOnlyList<RunRollbackResidue> Residue
);

public sealed record PreviewRefusal(
    string Code,
    string Message
);

public static class RunEnvelopePolicy {
    public const string PreviewWorksharedAttachedCode = "PREVIEW_WORKSHARED_ATTACHED";
    public const string PreviewRefusedCode = "PREVIEW_REFUSED";
    public const string ReadModeMutationBlockedCode = "READ_MODE_MUTATION_BLOCKED";
    public const string IrreversibleEventBlockedCode = "IRREVERSIBLE_EVENT_BLOCKED";
    public const string PreviewRollbackUncertainCode = "PREVIEW_ROLLBACK_UNCERTAIN";

    public static PreviewRefusal? ValidateDocumentForMode(
        RunMode mode,
        bool hasDocument,
        bool isWorkshared,
        bool isDetached,
        bool isReadOnly,
        bool isModifiable
    ) {
        if (mode != RunMode.Preview)
            return null;

        if (!hasDocument)
            return new(PreviewRefusedCode, "Preview mode requires an open Revit document.");

        // FOOTGUN: ExportImage and preview edits on attached workshared models borrow views/elements rollback cannot release and flip VersionGuid with zero IDs.
        if (isWorkshared && !isDetached)
            return new(
                PreviewWorksharedAttachedCode,
                "Preview mode is refused on attached-to-central workshared models because Revit rollback does not release borrowed views or elements and can flip VersionGuid or modified state with zero changed element IDs. Reopen with openAs: \"detached-discard-worksets\" and retry."
            );

        if (isReadOnly)
            return new(PreviewRefusedCode, "Preview mode requires a writable document.");

        if (isModifiable)
            return new(PreviewRefusedCode, "Finish the open transaction before running in preview mode.");

        return null;
    }

    public static OuterTransactionGroupDecision DecideOuterTransactionGroup(
        RunMode mode,
        bool allowIrreversible,
        bool hasDocument,
        bool isReadOnly,
        bool isModifiable
    ) {
        if (!hasDocument)
            return new(false, false, "no-document");

        if (mode == RunMode.Commit && allowIrreversible)
            return new(false, false, "allow-irreversible");

        if (mode == RunMode.Read) {
            if (isReadOnly)
                return new(false, false, "read-only-document");
            if (isModifiable)
                return new(false, false, "document-already-modifiable");
            return new(true, false, null);
        }

        if (mode == RunMode.Preview)
            return new(true, false, null);

        return new(true, true, null);
    }

    public static bool ShouldAttachIrreversibleGuards(bool allowIrreversible) => !allowIrreversible;

    public static PostRollbackEvaluation EvaluatePostRollbackChecks(
        bool rolledBack,
        bool isModifiable,
        bool dirtyBefore,
        bool dirtyAfter,
        IReadOnlyList<(long ElementId, string? UniqueId)> survivingAdded,
        IReadOnlyList<long> missingDeleted
    ) {
        var checks = new List<string>(5);
        var residue = new List<RunRollbackResidue>();

        checks.Add("rollback-status");
        if (!rolledBack)
            residue.Add(new(0, null, "rollback-failed", "The outer TransactionGroup rollback did not close cleanly."));

        checks.Add("document-not-modifiable");
        if (isModifiable)
            residue.Add(new(0, null, "modifiable", "A transaction remained open after rollback."));

        checks.Add("document-dirty-state");
        if (dirtyBefore != dirtyAfter)
            residue.Add(new(0, null, "document-dirty-after-rollback", "The document dirty state changed across rollback."));

        checks.Add("added-absent");
        foreach (var (elementId, uniqueId) in survivingAdded)
            residue.Add(new(elementId, uniqueId, "still-present", "A created element survived rollback."));

        checks.Add("deleted-present");
        foreach (var elementId in missingDeleted)
            residue.Add(new(elementId, null, "still-missing", "A deleted element was not restored."));

        return new(rolledBack && residue.Count == 0, checks, residue);
    }
}
