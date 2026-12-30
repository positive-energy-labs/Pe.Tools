using System.Security.Cryptography;
using System.Text;
using Newtonsoft.Json;
using Pe.Shared.RevitData.Serialization;

namespace Pe.Shared.RevitData.Rehearsal;

public static class RehearsalPolicy {
    public const string CopyDoor = "Open a copy with instances.open (copy: true, into.start, worksets: discard), save it with instances.save (to: { kind: save-as, out }), close it, open the saved file, and rehearse there.";

    // FOOTGUN: Revit rollback does not release a worksharing checkout, even on a copy that retained worksets.
    public static string? Refusal(bool workshared, bool readOnly, bool modifiable, int optionCount) =>
        workshared ? $"Nothing ran. A rehearsal on a workshared model would keep the elements it touches reserved for you. {CopyDoor} An alternative belongs to one model, so fork it again on the copy with alternatives.fork."
        : readOnly ? "Rehearsal requires a writable document."
        : modifiable ? "Finish the open transaction before rehearsing."
        : optionCount != 1 ? "Rehearse one design option at a time."
        : null;

    public static string? ScriptPreviewRefusal(bool attachedToCentral, bool readOnly, bool modifiable) =>
        Refusal(attachedToCentral, readOnly, modifiable, 1) is null ? null
        : attachedToCentral ? "Nothing ran. This model is attached to its worksharing central, and Revit would keep the elements a preview touches reserved for you after undoing the changes. "
            + "Preview in a detached copy: open the file in Revit with Detach from Central, or use instances.open with copy: true and into.start."
        : "A rollback preview requires a writable document without an open transaction.";

    public static string ReservationNote(bool attachedToCentral, bool? kept, bool failed, bool rolledBack) => attachedToCentral && (kept is null || failed || rolledBack)
        ? " If the script edited elements, they may still be reserved for you until you synchronize with central and relinquish them." : "";
}

public static class RehearsalIdentityRules {
    public const string RecipeShaMismatchCode = "rehearsal.recipe-sha-mismatch";

    public static string ComputeRecipeSha256(RehearsalRunRequest request) {
        var settings = RevitDataJson.CreateSerializerSettings();
        settings.DefaultValueHandling = DefaultValueHandling.Include;
        settings.DateTimeZoneHandling = DateTimeZoneHandling.Utc;
        var payload = request with { Run = null, Alternative = null, RecipeSha256 = null };
        var bytes = Encoding.UTF8.GetBytes(JsonConvert.SerializeObject(payload, settings));
        using var sha = SHA256.Create();
        return BitConverter.ToString(sha.ComputeHash(bytes)).Replace("-", "").ToLowerInvariant();
    }

    public static (string Digest, string? Mismatch) Verify(RehearsalRunRequest request) {
        var digest = ComputeRecipeSha256(request);
        var supplied = request.RecipeSha256?.Trim();
        return (digest, supplied == null || string.Equals(supplied, digest, StringComparison.OrdinalIgnoreCase)
            ? null : $"Supplied recipeSha256 '{supplied}' does not match canonical recipe SHA-256 '{digest}' ({RecipeShaMismatchCode}).");
    }
}
