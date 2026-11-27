using Autodesk.Revit.ApplicationServices;
using Autodesk.Revit.DB.Events;
using Newtonsoft.Json;
using Pe.Revit.DocumentData.Versions;
using Pe.Revit.Loader.Documents;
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
///     <c>base.json.gz</c> (the first full digest), <c>latest.json.gz</c>, <c>deltas/&lt;utc ticks&gt;.json.gz</c>
///     (each from the checkpoint before it), and <c>journal.jsonl</c> (one line per synchronize, written or skipped).
///     An optional <c>policy.json</c> in the root folder overrides the policy defaults, read at every synchronize.
///     The digest is collected inside the Synchronized event, on the Revit thread (the event is a post-event, so the
///     document reads but cannot change); reading the previous digest, the delta and every write run off it.
/// </summary>
public static class SyncDigestStore {
    private const string Place = "Element version digests";

    // By document key: the distinct element ids DocumentChanged reported since this process last wrote a digest.
    // ponytail: counted per process, so a second local on this machine does not see this one's count; a shared
    // count only matters if a policy above MinChangedElements 1 is measured to skip a sync it should not.
    private static readonly Dictionary<string, HashSet<long>> Changed = new(StringComparer.Ordinal);

    internal static string Root => Path.Combine(StorageClient.Default.Global().State().DirectoryPath, "element-digests");

    /// <summary>
    ///     Counts on the SDK tracker, so sandbox churn its change filter drops is never counted. The digest itself
    ///     hangs on the raw Revit event: the tracker raises <c>Saved(Synchronized)</c> for a synchronize Revit reports
    ///     as Cancelled (session <c>sdB</c>, 2026-11-27: a Reload Latest that rolled back), and only the raw
    ///     event carries the status.
    /// </summary>
    public static void Wire(IDocumentTracker documents, ControlledApplication application) {
        documents.Changed += (tracked, change) => {
            if (tracked.Resolve().IsWorkshared) Count(tracked.Key.Value, change);
        };
        documents.Closed += key => Forget(key.Value);
        documents.KeyChanged += (tracked, oldKey) => Rekey(oldKey.Value, tracked.Key.Value);
        application.DocumentSynchronizedWithCentral += (_, synchronized) => {
            if (synchronized.Status == RevitAPIEventStatus.Succeeded)
                OnSynchronized(synchronized.Document, PeDocumentIdentity.KeyOf(synchronized.Document).Value);
            else Log.Information("Sync digest skipped: the synchronize ended {Status}", synchronized.Status);
        };
    }

    private static void Count(string key, DocumentChangedEventArgs change) {
        lock (Changed) {
            if (!Changed.TryGetValue(key, out var ids)) Changed[key] = ids = [];
            foreach (var id in change.GetAddedElementIds().Concat(change.GetModifiedElementIds()).Concat(change.GetDeletedElementIds()))
                _ = ids.Add(id.Value());
        }
    }

    private static void Forget(string key) { lock (Changed) _ = Changed.Remove(key); }

    private static void Rekey(string oldKey, string newKey) {
        lock (Changed)
            if (Changed.TryGetValue(oldKey, out var ids) && Changed.Remove(oldKey)) Changed[newKey] = ids;
    }

    private static void OnSynchronized(RevitDocument document, string key) {
        try {
            var source = PeDocumentIdentity.SourceOf(document).Value;
            var directory = DirectoryOf(source);
            var policy = ReadPolicy();
            long[] ids;
            lock (Changed) ids = Changed.TryGetValue(key, out var seen) ? seen.OrderBy(id => id).ToArray() : [];
            var latest = Path.Combine(directory, "latest.json.gz");
            TimeSpan? sinceLast = File.Exists(latest) ? DateTime.UtcNow - File.GetLastWriteTimeUtc(latest) : null;
            var entry = new JournalEntry(DateTimeOffset.UtcNow, key, source, policy, ids.Length, ids.Take(200).ToArray(),
                sinceLast?.TotalSeconds, Written: false);
            if (!policy.ShouldWrite(ids.Length, sinceLast)) {
                _ = Task.Run(() => Guarded(directory, () => Append(directory, entry)));
                return;
            }

            lock (Changed) _ = Changed.Remove(key);
            var clock = Stopwatch.StartNew();
            var digest = document.CollectElementVersionDigest();
            entry = entry with { Written = true, CollectMs = clock.ElapsedMilliseconds, Rows = digest.Rows.Count };
            _ = Task.Run(() => Guarded(directory, () => Store(directory, digest, entry)));
        } catch (Exception error) {
            Log.Warning(error, "Sync digest skipped: the synchronize finished, but no digest was taken.");
        }
    }

    /// <summary>Writes one checkpoint: the base when the folder holds none, otherwise a delta from the latest.</summary>
    internal static void Store(string directory, ElementVersionDigest digest, JournalEntry entry) {
        var clock = Stopwatch.StartNew();
        var latest = Path.Combine(directory, "latest.json.gz");
        ElementVersionDigest? previous = null;
        if (File.Exists(latest)) {
            try { previous = ReadFile(latest, ElementVersionDigests.Read); }
            catch (Exception error) {
                // A broken latest breaks the chain behind it, so the whole history goes and a new base starts.
                // The journal stays: it is the record of what happened, and nothing is rebuilt from it.
                StoredFile.Note(latest, StoredPolicy.Discard, Place, error);
                File.Delete(latest);
                File.Delete(Path.Combine(directory, "base.json.gz"));
                if (Directory.Exists(Path.Combine(directory, "deltas"))) Directory.Delete(Path.Combine(directory, "deltas"), recursive: true);
            }
        }

        int changedRows = digest.Rows.Count, deletedRows = 0;
        if (previous is null) WriteFile(Path.Combine(directory, "base.json.gz"), stream => ElementVersionDigests.Write(stream, digest));
        else {
            var delta = ElementVersionDigests.DeltaOf(previous, digest);
            (changedRows, deletedRows) = (delta.Changed.Rows.Count, delta.DeletedUniqueIds.Count);
            WriteFile(Path.Combine(directory, "deltas", $"{DateTime.UtcNow.Ticks:D19}.json.gz"), stream => ElementVersionDigests.WriteDelta(stream, delta));
        }
        WriteFile(latest, stream => ElementVersionDigests.Write(stream, digest));
        Append(directory, entry with { StoreMs = clock.ElapsedMilliseconds, DeltaRows = changedRows, DeletedRows = deletedRows });
    }

    /// <summary>The latest digest as the chain rebuilds it: the base, then every delta in the order it was written.</summary>
    internal static ElementVersionDigest Replay(string directory) {
        var deltas = Path.Combine(directory, "deltas");
        return (Directory.Exists(deltas) ? Directory.GetFiles(deltas, "*.json.gz") : [])
            .OrderBy(path => path, StringComparer.Ordinal)
            .Aggregate(ReadFile(Path.Combine(directory, "base.json.gz"), ElementVersionDigests.Read),
                (digest, path) => ElementVersionDigests.Apply(digest, ReadFile(path, ElementVersionDigests.ReadDelta)));
    }

    internal static string DirectoryOf(string source) {
        using var sha = SHA256.Create();
        var hash = Convert.ToBase64String(sha.ComputeHash(Encoding.UTF8.GetBytes(source))).Replace('/', '-').Replace('+', '_').TrimEnd('=');
        return Path.Combine(Root, hash);
    }

    private static SyncDigestPolicy ReadPolicy() =>
        StoredFile.Read(Path.Combine(Root, "policy.json"), StoredPolicy.Keep, "Sync digest policy",
            text => JsonConvert.DeserializeObject<SyncDigestPolicy>(text) ?? throw new InvalidDataException("Empty sync digest policy"))
        ?? new SyncDigestPolicy();

    // One writer per folder across processes: two locals of one central on this machine share it.
    private static void Guarded(string directory, Action write) {
        try {
            _ = Directory.CreateDirectory(directory);
            using var gate = Acquire(Path.Combine(directory, ".lock"), DateTime.UtcNow.AddMinutes(2));
            write();
        } catch (Exception error) {
            Log.Warning(error, "Sync digest write failed at {Directory}", directory);
        }
    }

    private static FileStream Acquire(string path, DateTime deadline) {
        while (true) {
            try { return new FileStream(path, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None); }
            catch (IOException) when (DateTime.UtcNow < deadline) { Thread.Sleep(100); }
        }
    }

    private static T ReadFile<T>(string path, Func<Stream, T> read) {
        using var stream = File.OpenRead(path);
        return read(stream);
    }

    private static void WriteFile(string path, Action<Stream> write) {
        using var buffer = new MemoryStream();
        write(buffer);
        StoredFile.WriteAtomic(path, buffer.ToArray(), overwrite: true);
    }

    private static void Append(string directory, JournalEntry entry) =>
        File.AppendAllText(Path.Combine(directory, "journal.jsonl"), JsonConvert.SerializeObject(entry) + "\n");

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
        int? DeletedRows = null
    );
}
