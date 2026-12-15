using Autodesk.Revit.ApplicationServices;
using Autodesk.Revit.DB.Events;
using Newtonsoft.Json;
using Pe.Revit.Documents;
using Pe.Revit.DocumentData.Versions;
using Pe.Revit.Loader.Documents;
using Pe.Shared.RevitData;
using Pe.Shared.StorageRuntime;
using Serilog;
using System.Diagnostics;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;

namespace Pe.Revit.Global.Services.Host;

/// <summary>One ordered, bounded spool per payload. Only immutable observations cross into the host (ADR 0067).</summary>
public static class SyncDigestStore {
    internal const int SnapshotLimit = 64;
    internal const int EventLimit = 1024;
    internal static string Root => Path.Combine(StorageClient.Default.Global().State().DirectoryPath, "element-digests");

    public static IDisposable Wire(IDocumentTracker documents, ControlledApplication application, DocumentChanges.Subscription changes) {
        if (!changes.IsActiveFor(documents)) throw new InvalidOperationException("Expected the active document tracker.");
        var writer = new Writer(Root);
        var closing = new Dictionary<int, Occurrence>();
        var attached = true;
        bool Active() => attached && changes.IsActiveFor(documents);
        // SDK Opened also fires on startup replay and first sight of a background document.
        // Only a successful native open establishes an open occurrence.
        void Opened(object? _, DocumentOpenedEventArgs args) {
            if (!Active() || args.Status != RevitAPIEventStatus.Succeeded) return;
            try {
                var tracked = documents.Track(args.Document);
                writer.Publish(Occurrence.Start("document-opened", tracked.Key.Value, tracked.OpenId));
            } catch (Exception error) { Log.Warning(error, "Could not identify the opened document"); }
        }
        void Saved(TrackedDocument tracked, DocumentSaveKind kind) {
            if (Active() && kind != DocumentSaveKind.Synchronized)
                writer.Publish(Occurrence.Start("document-saved", tracked.Key.Value, tracked.OpenId));
        }
        // Tracker removal also includes unloaded links. Pair Revit's pre-close identity with
        // the successful post event, which carries only the transient document id.
        void Closing(object? _, DocumentClosingEventArgs args) {
            closing.Remove(args.DocumentId);
            if (!Active()) return;
            try {
                var tracked = documents.Track(args.Document);
                closing[args.DocumentId] = Occurrence.Start("document-closed", tracked.Key.Value, tracked.OpenId);
            } catch (Exception error) { Log.Warning(error, "Could not identify the closing document"); }
        }
        void Closed(object? _, DocumentClosedEventArgs args) {
            if (!closing.TryGetValue(args.DocumentId, out var entry)) return;
            closing.Remove(args.DocumentId);
            if (Active() && args.Status == RevitAPIEventStatus.Succeeded)
                writer.Publish(entry with { At = DateTimeOffset.UtcNow });
        }
        void Finished(TrackedDocument tracked, RevitAPIEventStatus status) {
            if (!Active()) return;
            var sync = Occurrence.Start("document-sync", tracked.Key.Value, tracked.OpenId) with {
                Status = status switch {
                    RevitAPIEventStatus.Succeeded => "succeeded",
                    RevitAPIEventStatus.Cancelled => "cancelled",
                    _ => "failed"
                }
            };
            try {
                var document = tracked.Resolve();
                sync = sync with { Source = PeDocumentIdentity.SourceOf(document).Value };
                if (document.TryGetOpenLifetime(out var key, out var fence) && key.Value == sync.DocumentKey && fence.OpenId == sync.OpenId)
                    sync = sync with { Fence = new DocumentOpenFence(fence.IncarnationId, fence.OpenId, fence.KeyEpoch) };
                sync = sync with { Synchronizer = document.Application.Username };
                var record = ChangeRecord.ForOpening(DocumentChanges.Of(document));
                writer.Sync(sync, record, ReadPolicy(), () => document.CollectElementVersionDigest(physicalOnly: true));
            } catch (Exception error) {
                Log.Warning(error, "Failed to inspect sync {Id}", sync.Id);
                writer.Publish(sync.Failed(error));
            }
        }

        var observation = changes.Observe(NoteChange, () => {
            attached = false;
            application.DocumentOpened -= Opened;
            documents.Saved -= Saved;
            application.DocumentClosing -= Closing;
            application.DocumentClosed -= Closed;
            documents.SynchronizationFinished -= Finished;
            writer.Dispose();
        });
        try {
            application.DocumentOpened += Opened;
            documents.Saved += Saved;
            application.DocumentClosing += Closing;
            application.DocumentClosed += Closed;
            documents.SynchronizationFinished += Finished;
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
            change.Opening.Slot(() => new ChangeRecord()).Note(change with { Lost = true }, null);
            return;
        }
        var record = workshared ? ChangeRecord.ForOpening(change.Opening) : change.Opening.Find<ChangeRecord>();
        record?.Note(change, RevitReceiptTransport.CurrentRequestId);
    }

    internal sealed record Occurrence(Guid Id, DateTimeOffset At, string Action, string DocumentKey, string? OpenId,
        string? Source = null, string? Status = null, string? Outcome = null, string? Synchronizer = null,
        string? ContentId = null, string? Sha256 = null, long? Bytes = null, long? CollectMs = null, long? StoreMs = null,
        int? ChangedElements = null, string[]? IdsSample = null, string[][]? Gaps = null, string[]? RequestIds = null,
        string? Error = null, string? RequestId = null, DocumentOpenFence? Fence = null) {
        internal static Occurrence Start(string action, string key, string? openId) =>
            new(Guid.NewGuid(), DateTimeOffset.UtcNow, action, key, openId, RequestId: RevitReceiptTransport.CurrentRequestId);

        internal Occurrence Failed(Exception error) => this with {
            Outcome = this.Status == "succeeded" ? "collect-failed" : this.Status, Error = error.GetType().Name
        };
    }

    // Revit serializes producers on the API thread. Backpressure blocks before a fifth pending item.
    // Only detached rows and an opening's plain change record enter the worker, never a document or collector.
    internal sealed class Writer(string root) : IDisposable {
        private readonly System.Threading.SemaphoreSlim _slots = new(4, 4);
        private Task _tail = Task.CompletedTask;
        private long _order;

        public void Dispose() {
            this._tail.GetAwaiter().GetResult();
            this._slots.Dispose();
        }

        private Task Queue(Action action) {
            this._slots.Wait();
            return this._tail = this._tail.ContinueWith(_ => {
                try { action(); }
                catch (Exception error) { Log.Warning(error, "Could not persist document occurrence"); }
                finally { this._slots.Release(); }
            }, TaskScheduler.Default);
        }

        internal void Publish(Occurrence entry) => this.Queue(() => this.Commit(entry));

        internal void Sync(Occurrence entry, ChangeRecord record, SyncDigestPolicy policy, Func<ElementVersionDigest> collect) {
            // Never publish a later clean interval while an earlier write can still restore its IDs.
            record.Settlement.GetAwaiter().GetResult();
            var pending = record.Peek();
            entry = entry with {
                ChangedElements = pending.Gaps.Count == 0 ? pending.Ids.Count : null,
                IdsSample = pending.Ids.Take(200).Select(id => id.ToString(System.Globalization.CultureInfo.InvariantCulture)).ToArray(),
                Gaps = pending.Gaps.Select(g => new[] { g.From.ToString(), g.To.ToString() }).ToArray(),
                RequestIds = pending.RequestIds.ToArray()
            };
            if (entry.Status != "succeeded") {
                this.Publish(entry with { Outcome = entry.Status });
                return;
            }
            var since = record.LastSource == entry.Source ? entry.At - record.LastCapture : null;
            if (!policy.ShouldWrite(pending.PolicyCount, since)) {
                this.Publish(entry with { Outcome = pending.Ids.Count == 0 ? "skipped-zero-change" : "skipped-policy" });
                return;
            }

            var clock = Stopwatch.StartNew();
            var taken = record.Take();
            try {
                var digest = collect();
                if (digest.HasUnsavedChanges || !digest.PhysicalOnly || digest.Source != entry.Source
                    || digest.DocumentKey != entry.DocumentKey || digest.Rows.Count > ElementDigestOps.MaxRows)
                    throw new InvalidDataException("Unusable physical sync capture.");
                entry = entry with { CollectMs = clock.ElapsedMilliseconds };
                record.Settlement = this.Queue(() => {
                    try {
                        var stored = Store(DirectoryOf(entry.Source!, root), digest, entry);
                        this.Commit(stored);
                        record.LastCapture = entry.At;
                        record.LastSource = entry.Source;
                    } catch (Exception error) {
                        record.Restore(taken);
                        Log.Warning(error, "Failed to retain sync {Id}", entry.Id);
                        this.Commit(entry with { Outcome = "store-failed", Error = error.GetType().Name });
                    }
                });
            } catch (Exception error) {
                record.Restore(taken);
                Log.Warning(error, "Failed to collect sync {Id}", entry.Id);
                this.Publish(entry.Failed(error) with { CollectMs = clock.ElapsedMilliseconds });
            }
        }

        private void Commit(Occurrence entry) {
            var folder = Path.Combine(root, "occurrences");
            this._order = Math.Max(this._order + 1, DateTime.UtcNow.Ticks);
            var bytes = Encoding.UTF8.GetBytes(JsonConvert.SerializeObject(entry));
            if (bytes.Length > 128 * 1024) throw new InvalidDataException("Oversize document occurrence.");
            StoredFile.WriteAtomic(Path.Combine(folder, $"{this._order:D19}-{entry.Id:D}.json"), bytes);
            try {
                var expired = Directory.EnumerateFiles(folder, "*.json")
                    .OrderByDescending(f => f, StringComparer.Ordinal).Skip(EventLimit).Reverse().ToArray();
                if (expired.Length == 0) return;
                // Multiple Revit processes can reach the same machine spool.
                var home = Sha(Encoding.UTF8.GetBytes(Path.GetFullPath(folder).ToUpperInvariant()));
                using var mutex = new System.Threading.Mutex(false, @"Local\Pe.Tools.OccurrenceExpiry." + home[..16]);
                try {
                    if (!mutex.WaitOne(TimeSpan.FromSeconds(1)))
                        throw new TimeoutException("Expiry lock busy. Occurrences retained for the next trim.");
                } catch (System.Threading.AbandonedMutexException) { }
                try {
                    foreach (var file in expired)
                        if (File.Exists(file)) Expire(folder, file);
                } finally { mutex.ReleaseMutex(); }
            } catch (Exception error) { Log.Warning(error, "Could not expire document occurrences"); }
        }

        // One machine-wide handoff, independent of the document that happens to trigger expiry.
        // Publish before deleting. Newest first, padded with empty GUIDs. A single host poll
        // can account for up to 64 expiries even if several Revit processes wrote between polls.
        private const int ExpiryWindow = 65; // 64 new expiries plus the host's previous anchor.
        private static void Expire(string folder, string file) {
            var marker = Path.Combine(folder, "expired");
            var id = Guid.ParseExact(Path.GetFileNameWithoutExtension(file).Substring(20), "D");
            long count = 0;
            var recent = new Guid[ExpiryWindow];
            if (File.Exists(marker)) {
                using var stream = new FileStream(marker, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete);
                using var reader = new StreamReader(stream, Encoding.ASCII, false);
                var fields = stream.Length == 16 + 37 * ExpiryWindow ? reader.ReadToEnd().Split('|') : [];
                if (fields.Length != ExpiryWindow + 1 || fields[0].Length != 16
                    || !long.TryParse(fields[0], NumberStyles.None, CultureInfo.InvariantCulture, out count)
                    || count is < 1 or >= 9_007_199_254_740_991 // Next count must be a safe JS integer.
                    || !fields.Skip(1).Select((s, i) => Guid.TryParseExact(s, "D", out recent[i])).All(valid => valid)
                    || recent[0] == Guid.Empty || recent.Count(g => g != Guid.Empty) > count
                    || recent.SkipWhile(g => g != Guid.Empty).Any(g => g != Guid.Empty)) {
                    // A damaged marker cannot certify continuity. Leave an explicit hole in the window.
                    count = ExpiryWindow;
                    recent = new Guid[ExpiryWindow];
                } else if (recent[0] == id) { File.Delete(file); return; }
            }
            Array.Copy(recent, 0, recent, 1, ExpiryWindow - 1);
            recent[0] = id;
            var bytes = Encoding.ASCII.GetBytes($"{count + 1:D16}|{string.Join("|", recent)}");
            StoredFile.WriteAtomic(marker, bytes, overwrite: true);
            File.Delete(file);
        }
    }

    internal static Occurrence Store(string directory, ElementVersionDigest digest, Occurrence entry) {
        var clock = Stopwatch.StartNew();
        var content = ElementVersionDigests.ContentId(digest);
        var bytes = Bytes(stream => ElementVersionDigests.Write(stream, digest));
        if (bytes.Length > ElementDigestOps.MaxCompressedBytes) throw new InvalidDataException("Oversize digest.");
        var hash = Sha(bytes);
        var path = Path.Combine(directory, $"{hash}.json.gz");
        try { StoredFile.WriteAtomic(path, bytes); }
        catch (IOException) when (File.Exists(path)) {
            using (var existing = File.OpenRead(path)) Verify(existing, hash);
            // Modification time is only an eviction hint. Never refresh a corrupt winner.
            File.SetLastWriteTimeUtc(path, DateTime.UtcNow);
        }
        Retain(directory, path);
        return entry with { Outcome = "succeeded", ContentId = content, Sha256 = hash, Bytes = bytes.Length,
            StoreMs = clock.ElapsedMilliseconds };
    }

    internal static void Verify(Stream stream, string expected) {
        using var sha = SHA256.Create();
        if (stream.Length > ElementDigestOps.MaxCompressedBytes
            || BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "").ToLowerInvariant() != expected)
            throw new InvalidDataException("Sync digest bytes do not match their address.");
        stream.Position = 0;
    }

    private static void Retain(string directory, string latest) {
        try {
            long bytes = new FileInfo(latest).Length;
            var kept = 1;
            foreach (var expired in SnapshotFiles(directory).Where(path => path != latest)
                         .OrderByDescending(File.GetLastWriteTimeUtc)
                         .ThenBy(path => path, StringComparer.Ordinal)) {
                if (++kept <= SnapshotLimit && (bytes += new FileInfo(expired).Length) <= 256 * 1024 * 1024) continue;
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

    // Never fall back to a previous success when the requested occurrence lacks verified bytes.
    internal static string ResolveSpoolFile(string source, string storeRoot, bool earliest) {
        var folder = Path.Combine(storeRoot, "occurrences");
        var files = Directory.EnumerateFiles(folder, "*.json").OrderBy(f => f, StringComparer.Ordinal);
        foreach (var path in earliest ? files.AsEnumerable() : files.Reverse()) {
            using var file = File.OpenRead(path);
            if (file.Length > 128 * 1024) throw new InvalidDataException("Oversize document occurrence.");
            using var reader = new StreamReader(file);
            var entry = JsonConvert.DeserializeObject<Occurrence>(reader.ReadToEnd())
                ?? throw new InvalidDataException("Unreadable document occurrence.");
            if (!path.EndsWith($"-{entry.Id:D}.json", StringComparison.Ordinal))
                throw new InvalidDataException("Mismatched document occurrence.");
            if (entry.Action != "document-sync" || entry.Source != source) continue;
            if (!IsSha256(entry.Sha256) || entry.Outcome != "succeeded")
                throw new InvalidDataException($"Sync {entry.Id} has no digest ({entry.Outcome}).");
            return Path.Combine(DirectoryOf(source, storeRoot), $"{entry.Sha256}.json.gz");
        }
        throw new FileNotFoundException($"No retained sync occurrence for source '{source}'.");
    }

    internal static bool IsSha256(string? value) =>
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
        internal Task Settlement { get; set; } = Task.CompletedTask;
        internal DateTimeOffset? LastCapture { get; set; }
        internal string? LastSource { get; set; }
        private readonly HashSet<long> _ids = [];
        private readonly List<string> _requestIds = [];
        private readonly List<(long From, long To)> _gaps = [];
        private (long First, long Last)? _span;

        internal static ChangeRecord ForOpening(DocumentChanges.Opening? opening) =>
            opening?.Slot(Unwitnessed) ?? Unwitnessed();

        /// <summary>Before the first successful capture there is no witnessed lower bound, including after a pause.</summary>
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
