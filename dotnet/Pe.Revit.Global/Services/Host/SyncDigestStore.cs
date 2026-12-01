using Autodesk.Revit.ApplicationServices;
using Autodesk.Revit.DB.Events;
using Newtonsoft.Json;
using Pe.Revit.DocumentData.Versions;
using Pe.Revit.Loader.Documents;
using Pe.Shared.Product;
using Pe.Shared.RevitData;
using Pe.Shared.StorageRuntime;
using Serilog;
using System.Diagnostics;
using System.Security.Cryptography;
using RevitDocument = Autodesk.Revit.DB.Document;

namespace Pe.Revit.Global.Services.Host;

/// <summary>
///     An element version digest at every synchronize, under <see cref="SyncDigestPolicy" /> (kaitpw, 2026-11-27).
///     Per machine, one folder per SDK Source, so every local of one central on this machine writes one history:
///     <c>base.json.gz</c> (the first full digest), <c>latest.json.gz</c>, <c>deltas/&lt;sequence&gt;.json.gz</c>
///     (each naming the SHA-256 of the stored file it starts from and the one it produces), and <c>journal.jsonl</c> (one
///     line per synchronize). An optional <c>policy.json</c> in the root folder overrides the policy defaults.
///     The digest is collected inside the Synchronized event, on the Revit thread (the event is a post-event, so the
///     document reads but cannot change); everything after runs on one ordered writer per process, under a
///     per-folder file lock across processes.
/// </summary>
public static class SyncDigestStore {
    private const string Place = "Element version digests";
    private static readonly ChangeCounter Changed = new();
    private static readonly object WriterGate = new();
    private static Task _writer = Task.CompletedTask;

    internal static string Root => Path.Combine(StorageClient.Default.Global().State().DirectoryPath, "element-digests");

    /// <summary>
    ///     Counts on the SDK tracker, so sandbox churn its change filter drops is never counted. The digest itself
    ///     hangs on the raw Revit event: the tracker raises <c>Saved(Synchronized)</c> for a synchronize Revit reports
    ///     as Cancelled (session <c>sdB</c>, 2026-11-27: a Reload Latest that rolled back), and only the raw
    ///     event carries the status.
    /// </summary>
    public static void Wire(IDocumentTracker documents, ControlledApplication application) {
        documents.Changed += (tracked, change) => {
            if (tracked.Resolve().IsWorkshared)
                Changed.Add(tracked.Key.Value, change.GetAddedElementIds().Concat(change.GetModifiedElementIds())
                    .Concat(change.GetDeletedElementIds()).Select(id => id.Value()));
        };
        documents.Closed += key => Changed.Forget(key.Value);
        documents.KeyChanged += (tracked, oldKey) => Changed.Rekey(oldKey.Value, tracked.Key.Value);
        application.DocumentSynchronizedWithCentral += (_, synchronized) => {
            // Nothing may escape into Revit's own event, document identity included (document.identity-unavailable).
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
        var directory = DirectoryOf(source);
        var policy = ReadPolicy();
        var ids = Changed.Peek(key);
        var latest = Path.Combine(directory, "latest.json.gz");
        TimeSpan? sinceLast = File.Exists(latest) ? DateTime.UtcNow - File.GetLastWriteTimeUtc(latest) : null;
        var entry = new JournalEntry(DateTimeOffset.UtcNow, key, source, policy, ids.Count, ids.Take(200).ToArray(),
            sinceLast?.TotalSeconds, Written: false);
        if (!policy.ShouldWrite(ids.Count, sinceLast)) {
            Enqueue(directory, () => Append(directory, entry), restore: null);
            return;
        }

        var taken = Changed.Take(key);
        try {
            var clock = Stopwatch.StartNew();
            var digest = document.CollectElementVersionDigest();
            entry = entry with { Written = true, CollectMs = clock.ElapsedMilliseconds, Rows = digest.Rows.Count };
            Enqueue(directory, () => Store(directory, digest, entry), restore: () => Changed.Add(key, taken));
        } catch {
            Changed.Add(key, taken); // a failed collect loses no count
            throw;
        }
    }

    // One ordered writer per process: each write starts after the one before it, in synchronize order.
    private static void Enqueue(string directory, Action write, Action? restore) {
        lock (WriterGate) _writer = _writer.ContinueWith(_ => Guarded(directory, write, restore), TaskScheduler.Default);
    }

    // ponytail: a not-newer save count is refused only while latest is this young; the race it guards is two locals
    // collecting at once (at most about 22 s measured). Older than this, a lower count is a new lineage at the same
    // path (a central recreated or restored), so the folder rebases. Widen it if a real race is measured past it.
    internal static readonly TimeSpan LineageWindow = TimeSpan.FromMinutes(10);

    /// <summary>
    ///     Writes one checkpoint. The folder is checked first, at a cost that does not grow with the chain: base and
    ///     latest exist, the deltas are numbered without a gap, and the last delta's <c>To</c> is the SHA-256 of the
    ///     latest file (with no deltas, the base file and the latest file hash alike). A last delta whose <c>From</c>
    ///     is latest's hash landed before a latest write that failed, so it is deleted and the check goes on. Only a
    ///     proven break (a missing file, a decode failure, a hash mismatch) clears the folder, deltas first, and writes
    ///     a fresh base; any other IO failure is rethrown, so the counts restore and the next synchronize retries.
    /// </summary>
    internal static void Store(string directory, ElementVersionDigest digest, JournalEntry entry) {
        var clock = Stopwatch.StartNew();
        string latest = Path.Combine(directory, "latest.json.gz"), @base = Path.Combine(directory, "base.json.gz");
        var bytes = Bytes(stream => ElementVersionDigests.Write(stream, digest));
        var hash = Sha(bytes);
        ElementVersionDigest? previous = null;
        var previousHash = "";
        if (File.Exists(latest) || File.Exists(@base) || DeltaFiles(directory).Length > 0) {
            try {
                var stored = ReadShared(latest);
                previousHash = Sha(stored);
                CheckTip(directory, previousHash);
                using var read = new MemoryStream(stored);
                previous = ElementVersionDigests.Read(read);
            } catch (Exception error) when (IsBreak(error)) {
                // A break loses the history behind it; the journal stays as the record of what happened.
                StoredFile.Note(latest, StoredPolicy.Discard, Place, error);
                Clear(directory);
                previous = null;
            }
        }

        // A synchronize raises NumberOfSaves and a workshared local's own save does not (SDK laws FALSIFIED
        // ASSUME_LocalSaveRaisesSaveCount), so the count orders the locals of one central that share this folder.
        if (previous is not null && digest.NumberOfSaves <= previous.NumberOfSaves) {
            if (DateTime.UtcNow - File.GetLastWriteTimeUtc(latest) < LineageWindow) {
                Append(directory, entry with {
                    Written = false, StoreMs = clock.ElapsedMilliseconds,
                    Refused = $"not newer than latest ({digest.NumberOfSaves} <= {previous.NumberOfSaves} saves)"
                });
                return;
            }
            Clear(directory);
            previous = null;
        }

        int changedRows = digest.Rows.Count, deletedRows = 0;
        var compacted = false;
        if (previous is not null) {
            var delta = ElementVersionDigests.DeltaOf(previous, digest) with { From = previousHash, To = hash };
            (changedRows, deletedRows) = (delta.Changed.Rows.Count, delta.DeletedUniqueIds.Count);
            var deltaBytes = Bytes(stream => ElementVersionDigests.WriteDelta(stream, delta));
            // A delta is written only if replaying it yields latest's exact bytes (a -0.0 box is record-equal to 0.0,
            // so the delta leaves it out and the replay would serialize differently); otherwise the folder rebases.
            var replays = Sha(Bytes(stream => ElementVersionDigests.Write(stream, ElementVersionDigests.Apply(previous, delta)))) == hash;
            // ponytail: compact when the deltas would outweigh the base, so a replay never reads more than twice a base.
            compacted = replays && DeltaFiles(directory).Sum(path => new FileInfo(path).Length) + deltaBytes.Length > new FileInfo(@base).Length;
            if (compacted) {
                // The routine check reads only the last link, so a mid-chain break from outside damage can be extended
                // until here (accepted, review ruling 2026-11-27); compaction replays the whole chain first.
                try { _ = Replay(directory); }
                catch (Exception error) when (IsBreak(error)) { StoredFile.Note(latest, StoredPolicy.Discard, Place, error); }
            }
            if (!replays || compacted) Clear(directory);
            else StoredFile.WriteAtomic(Path.Combine(directory, "deltas", $"{DeltaFiles(directory).Length + 1:D6}.json.gz"), deltaBytes, overwrite: true);
        }
        if (!File.Exists(@base)) StoredFile.WriteAtomic(@base, bytes, overwrite: true);
        StoredFile.WriteAtomic(latest, bytes, overwrite: true);
        Append(directory, entry with { StoreMs = clock.ElapsedMilliseconds, DeltaRows = changedRows, DeletedRows = deletedRows, Compacted = compacted });
    }

    // A proven break: a stored file is missing or does not decode, or a hash does not match. Anything else (a reader
    // or a scanner holding a file) is not evidence against the history and is rethrown.
    private static bool IsBreak(Exception error) =>
        error is InvalidDataException or JsonException or FileNotFoundException or DirectoryNotFoundException;

    // The routine check: base and latest exist, contiguous numbering, and the chain's last hash is latest's. Reads one
    // small delta at most; an orphan last delta (it starts at latest) is deleted first.
    private static void CheckTip(string directory, string latestHash) {
        if (!File.Exists(Path.Combine(directory, "base.json.gz"))) throw new InvalidDataException("The stored chain has no base.");
        var deltas = DeltaFiles(directory);
        for (var index = 0; index < deltas.Length; index++)
            if (Path.GetFileName(deltas[index]) != $"{index + 1:D6}.json.gz")
                throw new InvalidDataException($"Delta sequence broken at {deltas[index]}.");
        var count = deltas.Length;
        if (count > 0 && ReadFile(deltas[count - 1], ElementVersionDigests.ReadDelta) is { } last && last.To != latestHash && last.From == latestHash) {
            File.Delete(deltas[count - 1]);
            count--;
        }
        var tip = count == 0
            ? Sha(ReadShared(Path.Combine(directory, "base.json.gz")))
            : ReadFile(deltas[count - 1], ElementVersionDigests.ReadDelta).To;
        if (tip != latestHash) throw new InvalidDataException("The stored chain does not end at latest.");
    }

    /// <summary>
    ///     The latest digest as the full chain rebuilds it: the base, then each delta in sequence, each starting at the
    ///     hash the one before it ended at, and the last ending at the latest file's hash. For readers, proofs and
    ///     compaction; a routine write only runs <see cref="CheckTip" />.
    /// </summary>
    internal static ElementVersionDigest Replay(string directory) {
        var baseBytes = ReadShared(Path.Combine(directory, "base.json.gz"));
        ElementVersionDigest digest;
        using (var read = new MemoryStream(baseBytes)) digest = ElementVersionDigests.Read(read);
        var tip = Sha(baseBytes);
        var deltas = DeltaFiles(directory);
        for (var index = 0; index < deltas.Length; index++) {
            if (Path.GetFileName(deltas[index]) != $"{index + 1:D6}.json.gz")
                throw new InvalidDataException($"Delta sequence broken at {deltas[index]}.");
            var delta = ReadFile(deltas[index], ElementVersionDigests.ReadDelta);
            if (delta.From != tip) throw new InvalidDataException($"Delta {deltas[index]} does not start where the chain ends.");
            (digest, tip) = (ElementVersionDigests.Apply(digest, delta), delta.To);
        }
        return tip == Sha(ReadShared(Path.Combine(directory, "latest.json.gz")))
            ? digest
            : throw new InvalidDataException("The replayed chain does not end at latest.");
    }

    // Every read here shares write and delete, so a reader never blocks the writer's atomic replace.
    private static byte[] ReadShared(string path) {
        using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        using var buffer = new MemoryStream();
        stream.CopyTo(buffer);
        return buffer.ToArray();
    }

    private static byte[] Bytes(Action<Stream> write) {
        using var buffer = new MemoryStream();
        write(buffer);
        return buffer.ToArray();
    }

    private static string Sha(byte[] bytes) {
        using var sha = SHA256.Create();
        return BitConverter.ToString(sha.ComputeHash(bytes)).Replace("-", "");
    }

    private static string[] DeltaFiles(string directory) {
        var deltas = Path.Combine(directory, "deltas");
        return Directory.Exists(deltas)
            ? Directory.GetFiles(deltas, "*.json.gz").OrderBy(path => path, StringComparer.Ordinal).ToArray()
            : [];
    }

    // Deltas first, then base, then latest: a delete that stops part way never leaves a delta over a newer base.
    private static void Clear(string directory) {
        var deltas = Path.Combine(directory, "deltas");
        if (Directory.Exists(deltas)) Directory.Delete(deltas, recursive: true);
        File.Delete(Path.Combine(directory, "base.json.gz"));
        File.Delete(Path.Combine(directory, "latest.json.gz"));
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

    // One writer per folder across processes: two locals of one central on this machine share it. The lock only
    // serializes; order across processes comes from the save count in Store.
    private static void Guarded(string directory, Action write, Action? restore) {
        try {
            _ = Directory.CreateDirectory(directory);
            using var gate = Acquire(Path.Combine(directory, ".lock"), DateTime.UtcNow.AddMinutes(2));
            write();
        } catch (Exception error) {
            restore?.Invoke(); // a failed store loses no count
            Log.Warning(error, "Sync digest write failed at {Directory}", directory);
        }
    }

    private static FileStream Acquire(string path, DateTime deadline) {
        while (true) {
            try { return new FileStream(path, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None); }
            catch (IOException) when (DateTime.UtcNow < deadline) { Thread.Sleep(100); }
        }
    }

    /// <summary>Read store checkpoints under the writers' directory locks, including paths naming base and latest directly.</summary>
    internal static (T Before, T After) ReadPair<T>(string before, string after, string storeRoot, Func<string, T> read) {
        var prefix = FinalPaths.DirectoryPrefix(Path.GetFullPath(storeRoot));
        var inputs = new[] { before, after }
            .Where(path => path.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
            .Select(path => Path.GetDirectoryName(path)!)
            .ToArray();
        if (inputs.Length == 0) return (read(before), read(after));

        var root = FinalPaths.FinalDirectory(storeRoot);
        var finalPrefix = FinalPaths.DirectoryPrefix(root);
        var directories = inputs.Select(FinalPaths.FinalDirectory)
            .Distinct(StringComparer.Ordinal)
            .OrderBy(path => path, StringComparer.Ordinal)
            .ToArray();
        if (directories.Any(path => path != root && !path.StartsWith(finalPrefix, StringComparison.Ordinal)))
            throw new ArgumentException("A checkpoint directory resolves outside the sync digest store.");
        var deadline = DateTime.UtcNow.AddSeconds(2);
        using var first = AcquireReader(directories[0], deadline);
        using var second = directories.Length > 1 ? AcquireReader(directories[1], deadline) : null;
        return (read(before), read(after));
    }

    private static FileStream? AcquireReader(string directory, DateTime deadline) {
        var path = Path.Combine(directory, ".lock");
        while (true) {
            try { return new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.None); }
            catch (FileNotFoundException) { return null; } // Only the store writer creates a checkpoint lock.
            catch (DirectoryNotFoundException) { return null; }
            catch (IOException) when (DateTime.UtcNow < deadline) { Thread.Sleep(100); }
        }
    }

    private static T ReadFile<T>(string path, Func<Stream, T> read) {
        using var stream = new MemoryStream(ReadShared(path));
        return read(stream);
    }

    // The journal never fails a write: once latest is written, a lost journal line must not restore the counts.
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
        int? DeltaRows = null,
        int? DeletedRows = null,
        string? Refused = null,
        bool? Compacted = null
    );

    /// <summary>By document key: the distinct element ids DocumentChanged reported since this process last wrote a digest.</summary>
    // ponytail: counted per process, so a second local on this machine does not see this one's count; a shared
    // count only matters if a policy above MinChangedElements 1 is measured to skip a sync it should not.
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
