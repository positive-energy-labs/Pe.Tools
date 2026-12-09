using Autodesk.Revit.ApplicationServices;
using Autodesk.Revit.DB.Events;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.Revit.DocumentData.Versions;
using Pe.Revit.Loader.Documents;
using Pe.Shared.Product;
using Pe.Shared.RevitData;
using Pe.Shared.StorageRuntime;
using Serilog;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using RevitDocument = Autodesk.Revit.DB.Document;

namespace Pe.Revit.Global.Services.Host;

/// <summary>
///     Thin immutable local spool writer for element version digests at synchronize (ADR 0067, Contract 2).
///     Per machine, one folder per SDK Source holds immutable hash-named <c>&lt;sha256&gt;.json.gz</c> spool files
///     written via <see cref="StoredFile.WriteAtomic" /> off the Revit thread (surviving host downtime) plus a
///     best-effort <c>journal.jsonl</c>. Each source keeps a bounded window of snapshots.
///     Zero SQLite, zero file locks, zero mutable delta chains inside Revit.
/// </summary>
public static class SyncDigestStore {
    internal const int SnapshotLimit = 64;
    private static readonly ChangeCounter Changed = new();
    private static readonly ConcurrentDictionary<string, LastSnapshot> Latest = new(StringComparer.Ordinal);
    private static volatile SyncDigestPolicy _policy = new();
    private sealed record LastSnapshot(DateTime? WrittenUtc);
    private static readonly object WriterGate = new();
    private static Task _writer = Task.CompletedTask;

    internal static string Root => Path.Combine(StorageClient.Default.Global().State().DirectoryPath, "element-digests");

    /// <summary>
    ///     Counts on the SDK tracker, so sandbox churn its change filter drops is never counted. The digest itself
    ///     hangs on the raw Revit event because only the raw event carries <c>RevitAPIEventStatus</c>.
    /// </summary>
    public static void Wire(IDocumentTracker documents, ControlledApplication application) {
        void Warm(TrackedDocument tracked) {
            var document = tracked.Resolve();
            if (!document.IsWorkshared) return;
            var source = PeDocumentIdentity.SourceOf(document).Value;
            Enqueue(source, directory => {
                _policy = ReadPolicy();
                LoadLatest(source, directory);
            });
        }
        foreach (var tracked in documents.Open) Warm(tracked);
        documents.Opened += Warm;
        documents.Changed += (tracked, change) => {
            if (tracked.Resolve().IsWorkshared)
                Changed.Add(tracked.Key.Value, change.GetAddedElementIds().Concat(change.GetModifiedElementIds())
                    .Concat(change.GetDeletedElementIds()).Select(id => id.Value()));
        };
        documents.Closed += key => Changed.Forget(key.Value);
        documents.KeyChanged += (tracked, oldKey) => {
            Changed.Rekey(oldKey.Value, tracked.Key.Value);
            Warm(tracked);
        };
        application.DocumentSynchronizedWithCentral += (_, synchronized) => {
            try {
                if (Digests((int)synchronized.Status))
                    OnSynchronized(synchronized.Document, PeDocumentIdentity.KeyOf(synchronized.Document).Value);
                else Log.Information("Sync digest skipped: the synchronize ended {Status}", synchronized.Status);
            } catch (Exception error) {
                Log.Warning(error, "Sync digest skipped: the synchronize finished, but no digest was taken.");
            }
        };
    }

    /// <summary>Only a synchronize Revit reports Succeeded is digested. An int, so it tests without RevitAPI loaded.</summary>
    internal static bool Digests(int status) => status == (int)RevitAPIEventStatus.Succeeded;

    private static void OnSynchronized(RevitDocument document, string key) {
        var source = PeDocumentIdentity.SourceOf(document).Value;
        var policy = _policy;
        var ids = Changed.Peek(key);
        TimeSpan? sinceLast = Latest.TryGetValue(source, out var latest) && latest.WrittenUtc is { } written
            ? DateTime.UtcNow - written : null;
        var entry = new JournalEntry(DateTimeOffset.UtcNow, key, source, policy, ids.Count, ids.Take(200).ToArray(),
            sinceLast?.TotalSeconds, Written: false);
        if (!policy.ShouldWrite(ids.Count, sinceLast)) {
            Enqueue(source, directory => {
                _policy = ReadPolicy();
                _ = Directory.CreateDirectory(directory);
                Append(directory, entry);
            });
            return;
        }

        var taken = Changed.Take(key);
        try {
            var clock = Stopwatch.StartNew();
            var digest = document.CollectElementVersionDigest();
            entry = entry with { Written = true, CollectMs = clock.ElapsedMilliseconds, Rows = digest.Rows.Count };
            Enqueue(source, directory => {
                // A synchronize can beat the warming task or a previous spool write. Recheck
                // the policy in writer order, using only the captured digest off the Revit thread.
                _policy = ReadPolicy();
                var previous = LoadLatest(source, directory).WrittenUtc;
                TimeSpan? elapsed = previous is { } timestamp ? entry.At.UtcDateTime - timestamp : null;
                if (!_policy.ShouldWrite(taken.Count, elapsed)) {
                    Changed.Add(key, taken);
                    _ = Directory.CreateDirectory(directory);
                    Append(directory, entry with { Written = false, Policy = _policy, SinceLastSeconds = elapsed?.TotalSeconds });
                    return;
                }
                _ = Store(directory, digest, entry with { Policy = _policy, SinceLastSeconds = elapsed?.TotalSeconds });
                Latest[source] = new LastSnapshot(entry.At.UtcDateTime);
            }, restore: () => Changed.Add(key, taken));
        } catch {
            Changed.Add(key, taken); // a failed collect loses no count
            throw;
        }
    }

    // One ordered background writer per process. No Revit object crosses into these tasks.
    private static void Enqueue(string source, Action<string> write, Action? restore = null) {
        lock (WriterGate) _writer = _writer.ContinueWith(_prev => {
            try {
                write(DirectoryOf(source));
            } catch (Exception error) {
                restore?.Invoke();
                Log.Warning(error, "Sync digest spool write failed for {Source}", source);
            }
        }, TaskScheduler.Default);
    }

    private static LastSnapshot LoadLatest(string source, string directory) =>
        Latest.GetOrAdd(source, _ => {
            var path = TryResolveSpoolFile(directory, earliest: false);
            if (path is not null) Retain(directory, path);
            return new LastSnapshot(path is null ? null : File.GetLastWriteTimeUtc(path));
        });

    /// <summary>
    ///     Writes one immutable hash-named spool file (<c>&lt;sha256&gt;.json.gz</c>) via create-only
    ///     <see cref="StoredFile.WriteAtomic" />. Identical content deduplicates idempotently with zero locking.
    /// </summary>
    internal static string Store(string directory, ElementVersionDigest digest, JournalEntry entry) {
        var clock = Stopwatch.StartNew();
        _ = Directory.CreateDirectory(directory);
        var bytes = Bytes(stream => ElementVersionDigests.Write(stream, digest));
        var hash = Sha(bytes);
        var spoolPath = Path.Combine(directory, $"{hash}.json.gz");
        var deduped = File.Exists(spoolPath);
        if (!deduped) {
            try { StoredFile.WriteAtomic(spoolPath, bytes, overwrite: false); }
            catch (IOException) when (File.Exists(spoolPath)) { deduped = true; /* idempotent content-addressed dedup */ }
        }
        if (deduped) Touch(spoolPath);
        Append(directory, entry with {
            StoreMs = clock.ElapsedMilliseconds,
            Rows = digest.Rows.Count,
            Sha256 = hash,
            NumberOfSaves = digest.NumberOfSaves
        });
        Retain(directory, spoolPath);
        return spoolPath;
    }

    private static void Touch(string path) {
        try { File.SetLastWriteTimeUtc(path, DateTime.UtcNow); }
        catch (IOException error) { Log.Warning(error, "Could not refresh sync digest mtime at {Path}", path); }
        catch (UnauthorizedAccessException error) { Log.Warning(error, "Could not refresh sync digest mtime at {Path}", path); }
    }

    private static void Retain(string directory, string latest) {
        try {
            foreach (var expired in SnapshotFiles(directory).Where(path => path != latest)
                         .OrderByDescending(File.GetLastWriteTimeUtc)
                         .ThenBy(path => path, StringComparer.Ordinal).Skip(SnapshotLimit - 1)) {
                try { File.Delete(expired); }
                catch (IOException error) { Log.Warning(error, "Sync digest snapshot still in use at {Path}", expired); }
                catch (UnauthorizedAccessException error) { Log.Warning(error, "Cannot remove sync digest snapshot at {Path}", expired); }
            }
        } catch (Exception error) {
            Log.Warning(error, "Could not enforce sync digest retention at {Directory}", directory);
        }
    }

    private static IEnumerable<string> SnapshotFiles(string directory) =>
        Directory.EnumerateFiles(directory, "*.json.gz")
            .Where(path => IsSha256(Path.GetFileName(path)[..^".json.gz".Length]));

    /// <summary>Resolve the earliest (<paramref name="earliest" /> = true) or latest immutable spool file for a Source.</summary>
    internal static string ResolveSpoolFile(string source, string storeRoot, bool earliest) =>
        TryResolveSpoolFile(DirectoryOf(source, storeRoot), earliest)
        ?? throw new FileNotFoundException($"No element version digest spool file found for source '{source}'.");

    /// <summary>
    ///     Resolves and reads the earliest or latest spool file for a Source, retrying once if concurrent
    ///     <see cref="Retain" /> deletes the resolved snapshot before it is opened.
    /// </summary>
    internal static T ReadSpoolFile<T>(string source, string storeRoot, bool earliest, Func<string, T> read) {
        var path = ResolveSpoolFile(source, storeRoot, earliest);
        try {
            return read(path);
        } catch (FileNotFoundException) {
            return read(ResolveSpoolFile(source, storeRoot, earliest));
        }
    }

    internal static string? TryResolveSpoolFile(string directory, bool earliest) {
        if (!Directory.Exists(directory)) return null;
        var journalPath = Path.Combine(directory, "journal.jsonl");
        if (File.Exists(journalPath)) {
            string? last = null;
            foreach (var line in File.ReadLines(journalPath)) {
                if (string.IsNullOrWhiteSpace(line)) continue;
                try {
                    var obj = JObject.Parse(line);
                    if (obj.Value<bool?>("Written") != true) continue;
                    var sha = obj.Value<string>("Sha256");
                    if (!IsSha256(sha)) continue;
                    var candidate = Path.Combine(directory, $"{sha}.json.gz");
                    if (!File.Exists(candidate)) continue;
                    if (earliest) return candidate;
                    last = candidate;
                } catch { /* ignore damaged journal line */ }
            }
            if (last is not null) return last;
        }
        var files = SnapshotFiles(directory).OrderBy(File.GetLastWriteTimeUtc)
            .ThenBy(path => path, StringComparer.Ordinal)
            .ToArray();
        return files.Length == 0 ? null : earliest ? files[0] : files[^1];
    }

    private static bool IsSha256(string? value) =>
        value is { Length: 64 } && value.All(c => (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'));

    private static byte[] Bytes(Action<Stream> write) {
        using var buffer = new MemoryStream();
        write(buffer);
        return buffer.ToArray();
    }

    private static string Sha(byte[] bytes) {
        using var sha = SHA256.Create();
        return BitConverter.ToString(sha.ComputeHash(bytes)).Replace("-", "").ToLowerInvariant();
    }

    internal static string DirectoryOf(string source, string? root = null) {
        using var sha = SHA256.Create();
        var hash = Convert.ToBase64String(sha.ComputeHash(Encoding.UTF8.GetBytes(source))).Replace('/', '-').Replace('+', '_').TrimEnd('=');
        return Path.Combine(root ?? Root, hash);
    }

    private static SyncDigestPolicy ReadPolicy() =>
        StoredFile.Read(Path.Combine(Root, "policy.json"), StoredPolicy.Keep, "Sync digest policy",
            text => JsonConvert.DeserializeObject<SyncDigestPolicy>(text) ?? throw new InvalidDataException("Empty sync digest policy"))
        ?? new SyncDigestPolicy();

    // The journal never fails a landed spool write.
    private static void Append(string directory, JournalEntry entry) {
        try { File.AppendAllText(Path.Combine(directory, "journal.jsonl"), JsonConvert.SerializeObject(entry) + "\n"); }
        catch (Exception error) { Log.Warning(error, "Sync digest journal line lost at {Directory}", directory); }
    }

    /// <summary>One synchronize. <c>IdsSample</c> is the first 200 counted ids, for proving what DocumentChanged reported.</summary>
    internal sealed record JournalEntry(
        DateTimeOffset At,
        string DocumentKey,
        string Source,
        SyncDigestPolicy Policy,
        int ChangedElements,
        long[] IdsSample,
        double? SinceLastSeconds,
        bool Written,
        long? CollectMs = null,
        long? StoreMs = null,
        int? Rows = null,
        string? Sha256 = null,
        int? NumberOfSaves = null
    );

    /// <summary>By document key: the distinct element ids DocumentChanged reported since this process last wrote a digest.</summary>
    internal sealed class ChangeCounter {
        private readonly Dictionary<string, HashSet<long>> _ids = new(StringComparer.Ordinal);

        public void Add(string key, IEnumerable<long> ids) {
            lock (this._ids) {
                if (!this._ids.TryGetValue(key, out var set)) this._ids[key] = set = [];
                set.UnionWith(ids);
            }
        }

        public IReadOnlyList<long> Peek(string key) {
            lock (this._ids) return this._ids.TryGetValue(key, out var set) ? set.OrderBy(id => id).ToList() : [];
        }

        public IReadOnlyList<long> Take(string key) {
            lock (this._ids) {
                var ids = this.Peek(key);
                _ = this._ids.Remove(key);
                return ids;
            }
        }

        public void Forget(string key) { lock (this._ids) _ = this._ids.Remove(key); }

        public void Rekey(string oldKey, string newKey) {
            lock (this._ids)
                if (this._ids.TryGetValue(oldKey, out var set) && this._ids.Remove(oldKey)) this._ids[newKey] = set;
        }
    }
}
