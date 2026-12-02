using System.Text.Json;

namespace Pe.Host.Tray;

internal static class TrayState {
    internal static void Save<T>(string path, T value) {
        // A read denied by the OS is different from an absent or damaged value.
        try { _ = File.ReadAllBytes(path); }
        catch (Exception error) when (error is FileNotFoundException or DirectoryNotFoundException) { }
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        var temporary = $"{path}.{Guid.NewGuid():N}.tmp";
        try {
            File.WriteAllText(temporary, JsonSerializer.Serialize(value));
            File.Move(temporary, path, overwrite: true);
        } finally {
            File.Delete(temporary);
        }
    }
}
