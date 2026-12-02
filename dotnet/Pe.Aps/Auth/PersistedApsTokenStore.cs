using Newtonsoft.Json;
using Pe.Shared.Product;
using System.Security.Cryptography;
using System.Text;

namespace Pe.Aps.Auth;

internal sealed class PersistedApsTokenStore {
    // Shared by every Pe process that writes this file, including aps-auth.ts.
    private const string MutexName = @"Global\Pe.Tools.AutodeskSignIns";
    private readonly string _filePath;

    public PersistedApsTokenStore(string? filePathOverride = null) {
        if (!string.IsNullOrWhiteSpace(filePathOverride)) {
            this._filePath = Path.GetFullPath(filePathOverride);
            var directory = Path.GetDirectoryName(this._filePath);
            if (!string.IsNullOrWhiteSpace(directory))
                Directory.CreateDirectory(directory);
            return;
        }

        this._filePath = ProductRuntimeLayout.Current.State.ApsTokenStorePath;
        var root = Path.GetDirectoryName(this._filePath);
        if (!string.IsNullOrWhiteSpace(root))
            Directory.CreateDirectory(root);
    }

    public PersistedTokenRecord? Load(string key) => WithLock(() => {
        var entry = this.ReadFile().Entries.LastOrDefault(row => row.Key == key);
        if (entry is null || string.IsNullOrEmpty(entry.ProtectedPayload)) return null;
        try {
            var plaintext = ProtectedData.Unprotect(
                Convert.FromBase64String(entry.ProtectedPayload), null, DataProtectionScope.CurrentUser);
            return JsonConvert.DeserializeObject<PersistedTokenRecord>(Encoding.UTF8.GetString(plaintext));
        } catch (Exception error) when (error is FormatException or System.Security.Cryptography.CryptographicException or JsonException) {
            // An unusable sign-in is renewed through browser auth. Other entries stay intact.
            return null;
        }
    });

    public void Save(string key, PersistedTokenRecord record) => WithLock(() => {
        var file = this.ReadFile();
        var protectedPayload = ProtectedData.Protect(
            Encoding.UTF8.GetBytes(JsonConvert.SerializeObject(record)), null, DataProtectionScope.CurrentUser);
        file.Entries.RemoveAll(row => row.Key == key);
        file.Entries.Add(new PersistedTokenFileEntry {
            Key = key,
            ProtectedPayload = Convert.ToBase64String(protectedPayload)
        });
        this.WriteFile(file);
        return true;
    });

    public void DeleteByClientId(string clientId) => WithLock(() => {
        var file = this.ReadFile();
        var removed = file.Entries.RemoveAll(row =>
            row.Key.StartsWith(clientId + "|", StringComparison.OrdinalIgnoreCase));
        if (removed > 0) this.WriteFile(file);
        return true;
    });

    private static T WithLock<T>(Func<T> operation) {
        using var mutex = new Mutex(false, MutexName);
        try {
            if (!mutex.WaitOne(TimeSpan.FromSeconds(5))) throw new IOException("Autodesk sign-ins are in use.");
        } catch (AbandonedMutexException) {
            // The OS granted ownership after the previous writer exited.
        }
        try { return operation(); }
        finally { mutex.ReleaseMutex(); }
    }

    private PersistedTokenFile ReadFile() {
        string text;
        try { text = File.ReadAllText(this._filePath); }
        catch (Exception error) when (error is FileNotFoundException or DirectoryNotFoundException) {
            return new PersistedTokenFile { Entries = [] };
        }
        var file = JsonConvert.DeserializeObject<PersistedTokenFile>(text);
        if (file?.Entries is null || file.Entries.Any(row => row?.Key is null))
            throw new IOException("The saved Autodesk sign-ins need attention.");
        return file;
    }

    private void WriteFile(PersistedTokenFile file) {
        var temporary = this._filePath + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try {
            File.WriteAllText(temporary, JsonConvert.SerializeObject(file, Formatting.Indented));
            File.Move(temporary, this._filePath, overwrite: true);
        } finally {
            File.Delete(temporary);
        }
    }

    private sealed class PersistedTokenFile {
        [JsonProperty("entries", Required = Required.Always)]
        public required List<PersistedTokenFileEntry> Entries { get; init; }
    }

    private sealed class PersistedTokenFileEntry {
        [JsonProperty("key", Required = Required.Always)]
        public string Key { get; init; } = "";

        [JsonProperty("protectedPayload")]
        public string ProtectedPayload { get; init; } = "";
    }
}

internal sealed class PersistedTokenRecord {
    [JsonProperty("accessToken")]
    public string AccessToken { get; init; } = "";

    [JsonProperty("refreshToken")]
    public string RefreshToken { get; init; } = "";

    [JsonProperty("expiresAtUtc")]
    public DateTime ExpiresAtUtc { get; init; }
}
