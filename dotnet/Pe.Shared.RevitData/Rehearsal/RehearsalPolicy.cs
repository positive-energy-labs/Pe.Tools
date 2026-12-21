using System.Security.Cryptography;
using System.Text;
using Newtonsoft.Json;
using Pe.Shared.RevitData.Serialization;

namespace Pe.Shared.RevitData.Rehearsal;

public static class RehearsalPolicy {
    // Rollback does not release a worksharing checkout, even on a copy that retained worksets.
    public static string? Refusal(bool workshared, bool readOnly, bool modifiable, int optionCount) =>
        workshared ? "Rehearsal could borrow elements on a workshared document. Use a writable non-workshared copy."
        : readOnly ? "Rehearsal requires a writable document."
        : modifiable ? "Finish the open transaction before rehearsing."
        : optionCount != 1 ? "Rehearse one design option at a time."
        : null;
}

public static class RehearsalIdentityRules {
    public const string RecipeShaMismatchCode = "rehearsal.recipe-sha-mismatch";

    // Exclude only the run binding. New behavioral inputs then join the digest by default.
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
