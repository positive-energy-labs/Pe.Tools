using Newtonsoft.Json;
using Pe.Shared.Product;
using System.Security.Cryptography;
using System.Text;

namespace Pe.Aps.Auth;

internal sealed class PersistedApsTokenStore {
    private const string MutexName = @"Global\Pe.Tools.AutodeskSignIns";
    private static readonly TimeSpan LockTimeout = TimeSpan.FromSeconds(25);
    private readonly string _filePath;

    public PersistedApsTokenStore(string? filePathOverride = null) {
        this._filePath = filePathOverride is null
            ? ProductRuntimeLayout.Current.State.ApsTokenStorePath
            : Path.GetFullPath(filePathOverride);
    }

    public PersistedTokenRecord? Load(string key) => WithLock(() => Load(this.ReadFile(), key));

    public PersistedTokenRecord? GetOrUpdate(string key, Func<PersistedTokenRecord?, PersistedTokenRecord?> update) =>
        WithLock(() => {
            var file = this.ReadFile();
            var current = Load(file, key);
            var token = update(current);
            if (token is not null && !ReferenceEquals(token, current)) {
                file.Entries.RemoveAll(row => row.Key == key);
                file.Entries.Add(new PersistedTokenFileEntry {
                    Key = key,
                    ProtectedPayload = Protect(token)
                });
                this.WriteFile(file);
            }
            return token;
        });

    public PersistedTokenRecord PublishInteractiveToken(string key, PersistedTokenRecord token) =>
        this.GetOrUpdate(key, current => current is not null && current.ExpiresAtUtc >= token.ExpiresAtUtc
            ? current
            : token)!;

    private static string Protect(PersistedTokenRecord token) {
        var plaintext = Encoding.UTF8.GetBytes(JsonConvert.SerializeObject(token));
        try {
            return Convert.ToBase64String(ProtectedData.Protect(plaintext, null, DataProtectionScope.CurrentUser));
        } finally {
            CryptographicOperations.ZeroMemory(plaintext);
        }
    }

    private static PersistedTokenRecord? Load(PersistedTokenFile file, string key) {
        var entry = file.Entries.LastOrDefault(row => row.Key == key);
        if (entry is null || string.IsNullOrEmpty(entry.ProtectedPayload)) return null;
        try {
            var plaintext = ProtectedData.Unprotect(
                Convert.FromBase64String(entry.ProtectedPayload), null, DataProtectionScope.CurrentUser);
            try {
                var token = JsonConvert.DeserializeObject<PersistedTokenRecord>(Encoding.UTF8.GetString(plaintext));
                return string.IsNullOrWhiteSpace(token?.AccessToken) ? null : token;
            } finally {
                CryptographicOperations.ZeroMemory(plaintext);
            }
        } catch (Exception error) when (error is FormatException or CryptographicException or JsonException) {
            return null;
        }
    }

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
            if (!mutex.WaitOne(LockTimeout)) throw new IOException("Autodesk sign-ins are in use.");
        } catch (AbandonedMutexException) {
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
        PersistedTokenFile? file;
        try { file = JsonConvert.DeserializeObject<PersistedTokenFile>(text); }
        catch (JsonException ex) { throw new IOException("The saved Autodesk sign-ins need attention.", ex); }
        if (file?.Entries is null || file.Entries.Any(row => row?.Key is null))
            throw new IOException("The saved Autodesk sign-ins need attention.");
        return file;
    }

    private void WriteFile(PersistedTokenFile file) {
        Directory.CreateDirectory(Path.GetDirectoryName(this._filePath)!);
        var temporary = this._filePath + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try {
            using (var stream = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
                stream.Write(Encoding.UTF8.GetBytes(JsonConvert.SerializeObject(file, Formatting.Indented)));
                stream.Flush(flushToDisk: true);
            }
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
