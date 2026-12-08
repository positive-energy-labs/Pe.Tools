using System.Text.Json;

namespace Pe.Host.Tray;

/**
 * Tracks which host version last populated the persistent WebView2 profile so the tray clears
 * cached HTML/assets after an update before its first navigation.
 */
internal static class TrayCacheStamp {
    private sealed record Stamp(string Version);

    internal static bool ShouldClear(string path, string currentVersion, Guid? recoveryRequestId) {
        if (recoveryRequestId is not null) return true;
        if (string.IsNullOrWhiteSpace(currentVersion)) return false;
        return !string.Equals(Load(path), currentVersion, StringComparison.Ordinal);
    }

    internal static string? Load(string path) {
        try {
            if (!File.Exists(path)) return null;
            var stamp = JsonSerializer.Deserialize<Stamp>(
                File.ReadAllText(path),
                new JsonSerializerOptions(JsonSerializerDefaults.Web));
            return string.IsNullOrWhiteSpace(stamp?.Version) ? null : stamp.Version;
        } catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException) {
            return null;
        }
    }

    internal static void Save(string path, string version) {
        if (string.IsNullOrWhiteSpace(version)) return;
        try {
            TrayState.Save(path, new Stamp(version));
        } catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
    }
}
