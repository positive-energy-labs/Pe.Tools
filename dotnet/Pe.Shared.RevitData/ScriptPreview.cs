namespace Pe.Shared.RevitData;

public static class ScriptPreview {
    public static string? ScriptPreviewRefusal(bool attachedToCentral, bool readOnly, bool modifiable) =>
        !attachedToCentral && !readOnly && !modifiable ? null
        : attachedToCentral ? "Nothing ran. This model is attached to its worksharing central, and Revit would keep the elements a preview touches reserved for you after undoing the changes. "
            + "Preview in a detached copy: open the file in Revit with Detach from Central, or use instances.open with copy: true and into.start."
        : "A rollback preview requires a writable document without an open transaction.";

    public static string ReservationNote(bool attachedToCentral, bool? kept, bool failed, bool rolledBack) => attachedToCentral && (kept is null || failed || rolledBack)
        ? " If the script edited elements, they may still be reserved for you until you synchronize with central and relinquish them." : "";
}
