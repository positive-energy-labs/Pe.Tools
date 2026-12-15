using Autodesk.Revit.ApplicationServices;
using Autodesk.Revit.DB.Events;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.Revit.Documents;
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
    private static readonly ConcurrentDictionary<string, LastSnapshot> Latest = new(StringComparer.Ordinal);
    private static volatile SyncDigestPolicy _policy = new();
    private sealed record LastSnapshot(DateTime? WrittenUtc);
    private static readonly object WriterGate = new();
    private static Task _writer = Task.CompletedTask;

    internal static string Root => Path.Combine(StorageClient.Default.Global().State().DirectoryPath, "element-digests");

    /// <summary>
    ///     Counts on the opening's change order, so sandbox churn the tracker's filter drops is never counted. The digest
    ///     itself hangs on the raw Revit event because only the raw event carries <c>RevitAPIEventStatus</c>; dispose the
    ///     result at shutdown to take that raw handler off again.
    /// </summary>
    public static IDisposable Wire(IDocumentTracker documents, ControlledApplication application, DocumentChanges.Subscription changes) {
        if (!changes.IsActiveFor(documents)) throw new InvalidOperationException("Expected the active document tracker.");
        var attached = true;
        void Warm(TrackedDocument tracked) {
            if (!attached || !changes.IsActiveFor(documents)) return;
            var document = tracked.Resolve();
            if (!document.IsWorkshared) return;
            var source = PeDocumentIdentity.SourceOf(document).Value;
            Enqueue(source, directory => {
                _policy = ReadPolicy();
                LoadLatest(source, directory);
            });
        }
        void Rekey(TrackedDocument tracked, DocumentKey previous) => Warm(tracked);
        void OnSynchronizedRaw(object? _, DocumentSynchronizedWithCentralEventArgs synchronized) {
            if (!attached || !changes.IsActiveFor(documents)) return;
            try {
                if (Digests((int)synchronized.Status)) OnSynchronized(synchronized.Document);
                else Log.Information("Sync digest skipped: the synchronize ended {Status}", synchronized.Status);
            } catch (Exception error) {
                Log.Warning(error, "Sync digest skipped: the synchronize finished, but no digest was taken.");
            }
        }
        var observation = changes.Observe(NoteChange, () => {
            attached = false;
            documents.Opened -= Warm;
            documents.KeyChanged -= Rekey;
            application.DocumentSynchronizedWithCentral -= OnSynchronizedRaw;
        });
        try {
            application.DocumentSynchronizedWithCentral += OnSynchronizedRaw;
            documents.KeyChanged += Rekey;
            documents.Opened += Warm; // The SDK replays every current document once here.
            return observation;
        } catch {
            observation.Dispose();
            throw;
        }
    }

    internal static void NoteChange(TrackedDocument tracked, DocumentChanges.Change change) {
        bool workshared;
        try { workshared = tracked.Resolve().IsWorkshared; }
        catch (Exception error) {
            // The dying wrapper may have been workshared. Preserve uncertainty even on its first edit.
            Log.Warning(error, "Cannot establish worksharing for change {Sequence}", change.Sequence);
            workshared = true;
            change = change with { Lost = true };
        }
        var record = workshared ? change.Opening.Slot(() => new ChangeRecord()) : change.Opening.Find<ChangeRecord>();
        record?.Note(change, RevitReceiptTransport.CurrentRequestId);
    }

    /// <summary>Only a synchronize Revit reports Succeeded is digested. An int, so it tests without RevitAPI loaded.</summary>
    internal static bool Digests(int status) => status == (int)RevitAPIEventStatus.Succeeded;

    private static void OnSynchronized(RevitDocument document) {
        var key = PeDocumentIdentity.KeyOf(document).Value;
        var source = PeDocumentIdentity.SourceOf(document).Value;
        var policy = _policy;
        // Bound to the opening captured now: a late restore after close or rekey lands on that opening, never a key.
        var record = DocumentChanges.Of(document)?.Slot(() => new ChangeRecord()) ?? ChangeRecord.Unwitnessed();
        var pending = record.Peek();
        var ids = pending.Ids;
        TimeSpan? sinceLast = Latest.TryGetValue(source, out var latest) && latest.WrittenUtc is { } written
            ? DateTime.UtcNow - written : null;
        var entry = new JournalEntry(DateTimeOffset.UtcNow, key, source, policy, ids.Count, ids.Take(200).ToArray(),
            sinceLast?.TotalSeconds, Written: false, Gaps: pending.Gaps.Select(gap => new[] { gap.From, gap.To }).ToArray(),
            RequestIds: pending.RequestIds.ToArray());
        if (!policy.ShouldWrite(pending.PolicyCount, sinceLast)) {
            Enqueue(source, directory => {
                _policy = ReadPolicy();
                _ = Directory.CreateDirectory(directory);
                Append(directory, entry);
            });
            return;
        }

        var taken = record.Take();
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
                if (!_policy.ShouldWrite(taken.PolicyCount, elapsed)) {
                    record.Restore(taken);
                    _ = Directory.CreateDirectory(directory);
                    Append(directory, entry with { Written = false, Policy = _policy, SinceLastSeconds = elapsed?.TotalSeconds });
                    return;
                }
                _ = Store(directory, digest, entry with { Policy = _policy, SinceLastSeconds = elapsed?.TotalSeconds });
                Latest[source] = new LastSnapshot(entry.At.UtcDateTime);
            }, restore: () => record.Restore(taken));
        } catch {
            record.Restore(taken); // a failed collect loses no count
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
        int? NumberOfSaves = null,
        long[][]? Gaps = null,
        string[]? RequestIds = null
    );

    /// <summary>
    ///     One opening's bounded private change record since its last stored digest: the distinct element ids its
    ///     admitted changes reported and the product request ids witnessed on those API turns. Plain values only, so a
    ///     writer thread can restore it. Past a cap it keeps what it has and marks the change sequences it could not
    ///     witness as a gap, so an incomplete count is never read as a small one.
    /// </summary>
    internal sealed class ChangeRecord {
        internal const int IdCap = 65_536; // ~0.5 MiB of ids per opening
        internal const int RequestIdCap = 64;
        internal const int GapCap = 8;
        private readonly HashSet<long> _ids = [];
        private readonly List<string> _requestIds = [];
        private readonly List<(long From, long To)> _gaps = [];
        private (long First, long Last)? _span;

        /// <summary>A record for a document the SDK could not name: nothing was witnessed, so all of it is one gap.</summary>
        internal static ChangeRecord Unwitnessed() {
            var record = new ChangeRecord();
            record.Lose(0, long.MaxValue);
            return record;
        }

        public void Note(DocumentChanges.Change change, string? requestId) {
            lock (this._ids) {
                this.Span(change.Sequence, change.Sequence);
                if (change.Lost || !this.Keep(change.Added.Concat(change.Modified).Concat(change.Deleted), requestId is null ? [] : [requestId]))
                    this.Lose(change.Sequence, change.Sequence);
            }
        }

        public Pending Peek() {
            lock (this._ids)
                return new Pending(this._ids.OrderBy(id => id).ToArray(), this._gaps.ToArray(), this._requestIds.ToArray(), this._span);
        }

        public Pending Take() {
            lock (this._ids) {
                var pending = this.Peek();
                this._ids.Clear(); this._gaps.Clear(); this._requestIds.Clear(); this._span = null;
                return pending;
            }
        }

        /// <summary>Put a taken record back (a skipped or failed write). What no longer fits is lost over its whole span.</summary>
        public void Restore(Pending taken) {
            lock (this._ids) {
                foreach (var gap in taken.Gaps) this.Lose(gap.From, gap.To);
                if (taken.Span is not { } span) return;
                this.Span(span.First, span.Last);
                if (!this.Keep(taken.Ids, taken.RequestIds)) this.Lose(span.First, span.Last);
            }
        }

        private void Span(long first, long last) =>
            this._span = this._span is { } span ? (Math.Min(span.First, first), Math.Max(span.Last, last)) : (first, last);

        /// <returns>False when a cap dropped any id or request id.</returns>
        private bool Keep(IEnumerable<long> ids, IEnumerable<string> requestIds) {
            var complete = true;
            foreach (var id in ids)
                if (this._ids.Count < IdCap || this._ids.Contains(id)) _ = this._ids.Add(id);
                else { complete = false; break; }
            foreach (var requestId in requestIds)
                if (this._requestIds.Contains(requestId, StringComparer.Ordinal)) continue;
                else if (this._requestIds.Count < RequestIdCap) this._requestIds.Add(requestId);
                else complete = false;
            return complete;
        }

        /// <summary>Sequences are process-wide, so an interval says which changes went unwitnessed, not how many.
        ///     Overlapping or adjacent intervals merge; past the cap the two oldest merge into one wider gap.</summary>
        private void Lose(long from, long to) {
            this._gaps.Add((from, to));
            this._gaps.Sort();
            for (var i = 1; i < this._gaps.Count;) {
                var previous = this._gaps[i - 1];
                if (previous.To != long.MaxValue && this._gaps[i].From > previous.To + 1) {
                    i++;
                    continue;
                }
                // Compare the widened gap against every remaining interval it might swallow.
                this._gaps[i - 1] = (previous.From, Math.Max(previous.To, this._gaps[i].To));
                this._gaps.RemoveAt(i);
            }
            while (this._gaps.Count > GapCap) {
                this._gaps[0] = (this._gaps[0].From, Math.Max(this._gaps[0].To, this._gaps[1].To));
                this._gaps.RemoveAt(1);
            }
        }

        /// <param name="Ids">Distinct element ids, sorted.</param>
        /// <param name="Gaps">Change sequence intervals whose ids or request ids were not all retained.</param>
        /// <param name="RequestIds">Product request ids witnessed on the API turns of these changes.</param>
        /// <param name="Span">The first and last change sequence noted; null when nothing was.</param>
        internal sealed record Pending(IReadOnlyList<long> Ids, IReadOnlyList<(long From, long To)> Gaps,
            IReadOnlyList<string> RequestIds, (long First, long Last)? Span) {
            /// <summary>The count the write policy sees: a gap means "unknown, at least this many", so it always writes.</summary>
            public int PolicyCount => this.Gaps.Count > 0 ? int.MaxValue : this.Ids.Count;
        }
    }
}
