using Pe.Revit.DocumentData.Versions;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Global.Services.Document;
using Pe.Revit.Operations;
using Pe.Revit.Public.Db;
using Pe.Shared.Product;
using Pe.Shared.RevitData;
using Pe.Shared.StorageRuntime;
using Serilog;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
using System.Security.Cryptography;

namespace Pe.Revit.Global.Services.Host;

public static class SyncDigestStore {
    internal const int MaxOccurrences = 1024;
    internal const long MaxBytes = 512L * 1024 * 1024;
    internal static string? RootOverride;
    internal static Action<Autodesk.Revit.DB.Document>? CollectFault;
    private static readonly ConcurrentDictionary<string, OpeningLedger> Ledgers = new(StringComparer.Ordinal);
    internal static string Root => RootOverride ?? ProductRuntimeLayout.Current.Cache.ResolveModuleCachePath("sync-spool");

    public static void Observe(DocumentChange change, bool sandbox) {
        var openId = change.Document.Fence.OpenSequence.ToString(CultureInfo.InvariantCulture);
        try {
            var tracked = DocumentTrackerAccessor.Current?.TryGet(change.Document.Key.Id);
            if (tracked is null) return;
            var isEdit = change.SaveKind is null or DocumentSaveKind.None;
            if (isEdit && !sandbox && change.IsOpaque) {
                var after = change.Revision;
                var before = Math.Max(0, after - 1);
                void RecordGap(TrackedDocument source) => Ledger(source.Fence.OpenIncarnationId).Note(l => l.Incomplete(before, after));
                if (OperationMonitor.PreviewOf(openId) is { } preview) preview.OnPreviewFailure(tracked, RecordGap);
                else RecordGap(tracked);
            } else if (change.Synchronized || change.SaveKind == DocumentSaveKind.SyncToCentral) {
                Synchronized(tracked, change);
            }
        } catch (Exception error) {
            Log.Warning(error, "Sync occurrence could not be recorded for {Opening}", openId);
        }
    }

    public static void SettleAbandoned() => Task.Run(() => {
        try {
            var settled = SyncOccurrences.SettleAbandoned(Root);
            if (settled.Count > 0) Log.Information("Settled {Count} sync captures abandoned by exited Revit processes", settled.Count);
        } catch (Exception error) {
            Log.Warning(error, "Abandoned sync captures could not be settled");
        }
    });

    private static OpeningLedger Ledger(string incarnationId) =>
        Ledgers.GetOrAdd(incarnationId, _ => new OpeningLedger());

    private static void Synchronized(TrackedDocument tracked, DocumentChange change) {
        var ledger = Ledger(tracked.Fence.OpenIncarnationId);
        ledger.Settle();
        var document = tracked.Document;
        var id = Guid.NewGuid();
        var after = change.Revision;
        var afterRef = (change.Document.Basis ?? document.CaptureBasis()).ToWire();
        var beforeRef = afterRef with { Revision = Math.Max(0, after - 1) };
        var occurrence = new SyncOccurrence(id, DateTimeOffset.UtcNow, beforeRef, afterRef, "succeeded",
            Synchronizer(document), ledger.Read(l => l.Pending(after)), SyncWriter.Current);
        var root = Root;
        if (!Admit(root)) {
            ledger.Note(l => l.Dropped(after));
            Log.Warning("Sync spool is full at {Root}; occurrence {Id} dropped and carried as a gap", root, id);
            return;
        }
        try { StoredFile.WriteAtomic(Path.Combine(root, SyncOccurrences.OccurrenceFile(id)), Json(occurrence)); }
        catch (Exception error) {
            ledger.Note(l => l.Dropped(after));
            Log.Warning(error, "Sync occurrence {Id} could not be spooled; carried as a gap", id);
            return;
        }

        if (!document.IsWorkshared) {
            Finish(ledger, root, new SyncCapture(id, SyncOccurrences.Unworkshared), after);
            return;
        }
        var clock = Stopwatch.StartNew();
        ElementVersionDigest digest;
        try {
            CollectFault?.Invoke(document);
            digest = document.CollectElementVersionDigest(physicalOnly: true);
        } catch (Exception error) {
            Log.Warning(error, "Sync {Id} digest collection failed", id);
            Finish(ledger, root, new SyncCapture(id, SyncOccurrences.Failed, Describe(error)), after);
            return;
        }
        var collectMs = clock.ElapsedMilliseconds;
        if (digest.HasUnsavedChanges) {
            Finish(ledger, root, new SyncCapture(id, SyncOccurrences.Skipped,
                "the document had unsaved changes after the synchronize", CollectMs: collectMs), after);
            return;
        }
        var baseline = ledger.Read(l => l.BaselineContentId);
        ledger.Write(Task.Run(() => {
            try {
                var contentId = ElementVersionDigests.ContentId(digest);
                var bytes = Gzip(digest);
                StoredFile.WriteAtomic(Path.Combine(root, SyncOccurrences.DigestFile(id)), bytes);
                var capture = new SyncCapture(id, contentId == baseline ? SyncOccurrences.NoChange : SyncOccurrences.Captured,
                    Scope: digest.Scope, ContentId: contentId, Sha256: Sha(bytes), SizeBytes: bytes.Length,
                    Rows: digest.Rows.Count, CollectMs: collectMs);
                StoredFile.WriteAtomic(Path.Combine(root, SyncOccurrences.CaptureFile(id)), Json(capture));
                ledger.Note(l => l.Retained(after, contentId));
            } catch (Exception error) {
                Log.Warning(error, "Sync {Id} digest could not be retained", id);
                Finish(ledger, root, new SyncCapture(id, SyncOccurrences.Failed, Describe(error), CollectMs: collectMs), after);
            }
        }));
    }

    private static void Finish(OpeningLedger ledger, string root, SyncCapture capture, long after) {
        ledger.Note(l => l.Lost(after));
        try { StoredFile.WriteAtomic(Path.Combine(root, SyncOccurrences.CaptureFile(capture.Id)), Json(capture)); }
        catch (Exception error) {
            Log.Warning(error, "Sync {Id} capture outcome could not be written", capture.Id);
        }
    }

    private static bool Admit(string root) {
        if (!Directory.Exists(root)) return true;
        var files = new DirectoryInfo(root).EnumerateFiles().ToList();
        return files.Count(f => f.Name.EndsWith(".sync.json", StringComparison.Ordinal)) < MaxOccurrences
            && files.Sum(f => f.Length) < MaxBytes;
    }

    private static string? Synchronizer(Autodesk.Revit.DB.Document document) {
        try { return document.Application.Username; }
        catch (Exception error) {
            Log.Warning(error, "Synchronizing user could not be read");
            return null;
        }
    }

    private static string Describe(Exception error) => $"{error.GetType().Name}: {error.Message}";

    private static byte[] Json(object value) => SyncOccurrences.Json(value);

    private static byte[] Gzip(ElementVersionDigest digest) {
        using var buffer = new MemoryStream();
        ElementVersionDigests.Write(buffer, digest);
        return buffer.ToArray();
    }

    private static string Sha(byte[] bytes) {
        using var sha = SHA256.Create();
        return BitConverter.ToString(sha.ComputeHash(bytes)).Replace("-", "").ToLowerInvariant();
    }

    private sealed class OpeningLedger {
        private readonly SyncGapLedger _ledger = new();
        private Task _write = Task.CompletedTask;

        public void Note(Action<SyncGapLedger> change) { lock (this._ledger) change(this._ledger); }
        public T Read<T>(Func<SyncGapLedger, T> read) { lock (this._ledger) return read(this._ledger); }
        public void Write(Task write) => this._write = write;

        public void Settle() {
            try { this._write.GetAwaiter().GetResult(); }
            catch (Exception error) { Log.Warning(error, "Earlier sync digest write faulted"); }
        }
    }
}
