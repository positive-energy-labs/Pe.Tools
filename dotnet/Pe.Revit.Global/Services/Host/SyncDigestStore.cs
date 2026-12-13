using Autodesk.Revit.ApplicationServices;
using Autodesk.Revit.DB.Events;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.Revit;
using Pe.Revit.DocumentData.Versions;
using Pe.Revit.Global.Services.Document;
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
    private static readonly ConcurrentDictionary<string, byte> WorksharedKeys = new(StringComparer.OrdinalIgnoreCase);
    private static readonly ConcurrentDictionary<string, LastSnapshot> Latest = new(StringComparer.Ordinal);
    private static volatile SyncDigestPolicy _policy = new();
    private sealed record LastSnapshot(DateTime? WrittenUtc);
    private static readonly object ClockHookSync = new();
    private static bool _clockHooked;
    private static WeakReference<IDocumentTracker>? _activeTracker;
    private static readonly object WriterGate = new();
    private static Task _writer = Task.CompletedTask;

    internal static string Root => Path.Combine(StorageClient.Default.Global().State().DirectoryPath, "element-digests");

    /// <summary>
    ///     Counts via <see cref="DocumentClock.DocumentChanged" /> (single extraction per transaction, already
    ///     subject to the SDK tracker's sandbox filter). Survives local saves until synchronize. The digest itself
    ///     hangs on the raw Revit event because only the raw event carries <c>RevitAPIEventStatus</c>.
    /// </summary>
    public static void Wire(IDocumentTracker documents, ControlledApplication application) {
        DocumentClock.Wire(documents);
        lock (ClockHookSync) {
            _activeTracker = new WeakReference<IDocumentTracker>(documents);
            if (!_clockHooked) {
                _clockHooked = true;
                DocumentClock.DocumentChanged += OnDocumentChanged;
                DocumentClock.DocumentClosed += OnDocumentClosed;
                DocumentClock.DocumentRenamed += OnDocumentRenamed;
            }
        }

        void Warm(TrackedDocument tracked) {
            var document = tracked.Resolve();
            var key = tracked.Key.Value;
            if (!document.IsWorkshared) {
                _ = WorksharedKeys.TryRemove(key, out _);
                return;
            }
            WorksharedKeys[key] = 0;
            var source = PeDocumentIdentity.SourceOf(document).Value;
            Enqueue(source, directory => {
                _policy = ReadPolicy();
                LoadLatest(source, directory);
            });
        }
        foreach (var tracked in documents.Open) Warm(tracked);
        documents.Opened += Warm;
        documents.KeyChanged += (tracked, _) => Warm(tracked);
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

    private static void OnDocumentChanged(DocumentClockChange change) {
        if (!IsWorksharedDocument(change.DocumentKey)) return;
        if (change.ChangedIds.Count > 0)
            Changed.Add(change.DocumentKey, change.ChangedIds, change.TransactionNames);
        else if (change.Uncertain && change.TotalReportedIds > 0)
            Changed.AddOverflow(change.DocumentKey, change.TotalReportedIds, change.TransactionNames);
    }

    private static void OnDocumentClosed(string key) {
        _ = WorksharedKeys.TryRemove(key, out _);
        Changed.Forget(key);
    }

    private static void OnDocumentRenamed(string oldKey, string newKey) {
        if (WorksharedKeys.TryRemove(oldKey, out _))
            WorksharedKeys[newKey] = 0;
        Changed.Rekey(oldKey, newKey);
    }

    private static bool IsWorksharedDocument(string documentKey) {
        if (WorksharedKeys.ContainsKey(documentKey)) return true;
        IDocumentTracker? tracker = null;
        lock (ClockHookSync) _activeTracker?.TryGetTarget(out tracker);
        if (TryIsWorkshared(tracker, documentKey) ?? TryIsWorkshared(DocumentTrackerAccessor.Current, documentKey) ?? false) {
            WorksharedKeys[documentKey] = 0;
            return true;
        }
        return false;
    }

    private static bool? TryIsWorkshared(IDocumentTracker? tracker, string documentKey) {
        if (tracker is null) return null;
        try {
            foreach (var tracked in tracker.Open) {
                if (string.Equals(tracked.Key.Value, documentKey, StringComparison.OrdinalIgnoreCase))
                    return tracked.Resolve().IsWorkshared;
            }
        } catch (ObjectDisposedException) {
            return null;
        }
        return null;
    }

    /// <summary>Only a synchronize Revit reports Succeeded is digested. An int, so it tests without RevitAPI loaded.</summary>
    internal static bool Digests(int status) => status == (int)RevitAPIEventStatus.Succeeded;

    private static void OnSynchronized(RevitDocument document, string key) {
        var source = PeDocumentIdentity.SourceOf(document).Value;
        var policy = _policy;
        var snapshot = Changed.PeekSnapshot(key);
        TimeSpan? sinceLast = Latest.TryGetValue(source, out var latest) && latest.WrittenUtc is { } written
            ? DateTime.UtcNow - written : null;
        var entry = new JournalEntry(DateTimeOffset.UtcNow, key, source, policy, snapshot.TotalChangedCount,
            snapshot.Ids.Take(200).ToArray(), sinceLast?.TotalSeconds, Written: false);
        if (!policy.ShouldWrite(snapshot.TotalChangedCount, sinceLast)) {
            Enqueue(source, directory => {
                _policy = ReadPolicy();
                _ = Directory.CreateDirectory(directory);
                Append(directory, entry);
            });
            return;
        }

        var taken = Changed.TakeSnapshot(key);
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
                if (!_policy.ShouldWrite(taken.TotalChangedCount, elapsed)) {
                    Changed.Restore(key, taken);
                    _ = Directory.CreateDirectory(directory);
                    Append(directory, entry with { Written = false, Policy = _policy, SinceLastSeconds = elapsed?.TotalSeconds });
                    return;
                }
                _ = Store(directory, digest, entry with { Policy = _policy, SinceLastSeconds = elapsed?.TotalSeconds });
                Latest[source] = new LastSnapshot(entry.At.UtcDateTime);
            }, restore: () => Changed.Restore(key, taken));
        } catch {
            Changed.Restore(key, taken); // a failed collect loses no count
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

    /// <summary>Point-in-time sync-to-sync change snapshot for one workshared document.</summary>
    internal readonly record struct ChangeSnapshot(
        IReadOnlyList<long> Ids,
        int OverflowCount,
        IReadOnlyList<string> TransactionNames
    ) {
        public int TotalChangedCount => this.Ids.Count + this.OverflowCount;
    }

    /// <summary>By document key: the distinct element ids, overflow count, and transaction names since last digest.</summary>
    internal sealed class ChangeCounter {
        private sealed class Bucket {
            public readonly HashSet<long> Ids = [];
            public int OverflowCount;
            public readonly HashSet<string> TransactionNames = new(StringComparer.Ordinal);
        }

        private readonly Dictionary<string, Bucket> _buckets = new(StringComparer.OrdinalIgnoreCase);

        public void Add(string key, IEnumerable<long> ids, IEnumerable<string>? transactionNames = null) {
            lock (this._buckets) {
                var bucket = this.BucketFor(key);
                bucket.Ids.UnionWith(ids);
                if (transactionNames is not null) bucket.TransactionNames.UnionWith(transactionNames);
            }
        }

        public void AddOverflow(string key, int reportedCount, IEnumerable<string>? transactionNames = null) {
            if (reportedCount <= 0) return;
            lock (this._buckets) {
                var bucket = this.BucketFor(key);
                bucket.OverflowCount += reportedCount;
                if (transactionNames is not null) bucket.TransactionNames.UnionWith(transactionNames);
            }
        }

        public void Restore(string key, ChangeSnapshot snapshot) {
            if (snapshot.Ids.Count == 0 && snapshot.OverflowCount == 0 && snapshot.TransactionNames.Count == 0) return;
            lock (this._buckets) {
                var bucket = this.BucketFor(key);
                bucket.Ids.UnionWith(snapshot.Ids);
                bucket.OverflowCount += snapshot.OverflowCount;
                bucket.TransactionNames.UnionWith(snapshot.TransactionNames);
            }
        }

        public ChangeSnapshot PeekSnapshot(string key) {
            lock (this._buckets) {
                if (!this._buckets.TryGetValue(key, out var bucket))
                    return new ChangeSnapshot([], 0, []);
                return new ChangeSnapshot(
                    bucket.Ids.OrderBy(id => id).ToList(),
                    bucket.OverflowCount,
                    bucket.TransactionNames.OrderBy(name => name, StringComparer.Ordinal).ToList()
                );
            }
        }

        public ChangeSnapshot TakeSnapshot(string key) {
            lock (this._buckets) {
                var snapshot = this.PeekSnapshot(key);
                _ = this._buckets.Remove(key);
                return snapshot;
            }
        }

        public IReadOnlyList<long> Peek(string key) => this.PeekSnapshot(key).Ids;

        public IReadOnlyList<long> Take(string key) => this.TakeSnapshot(key).Ids;

        public void Forget(string key) { lock (this._buckets) _ = this._buckets.Remove(key); }

        public void Rekey(string oldKey, string newKey) {
            if (string.Equals(oldKey, newKey, StringComparison.OrdinalIgnoreCase)) return;
            lock (this._buckets)
                if (this._buckets.TryGetValue(oldKey, out var bucket) && this._buckets.Remove(oldKey))
                    this._buckets[newKey] = bucket;
        }

        private Bucket BucketFor(string key) {
            if (!this._buckets.TryGetValue(key, out var bucket))
                this._buckets[key] = bucket = new Bucket();
            return bucket;
        }
    }
}
