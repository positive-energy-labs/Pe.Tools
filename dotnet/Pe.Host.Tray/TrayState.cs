using System.Text.Json;
using Pe.Shared.StorageRuntime;

namespace Pe.Host.Tray;

internal static class TrayState {
    internal static void Save<T>(string path, T value) {
        try { _ = File.ReadAllBytes(path); }
        catch (Exception error) when (error is FileNotFoundException or DirectoryNotFoundException) { }
        StoredFile.WriteAtomic(path, JsonSerializer.SerializeToUtf8Bytes(value), overwrite: true);
    }
}
