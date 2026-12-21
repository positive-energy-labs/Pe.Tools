using Autodesk.Revit.DB.Events;
using Pe.Revit.DocumentData.Versions;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Operations;
using Pe.Shared.Product;
using Pe.Shared.RevitData;
using Pe.Shared.StorageRuntime;
using Serilog;
using System.Diagnostics;
using System.Security.Cryptography;

namespace Pe.Revit.Global.Services.Host;

/// <summary>
///     Writes every synchronize attempt into the private Revit-to-host spool (ADR 0074, J5). The SDK's
///     <c>Observed</c> <see cref="DocumentChangeKind.Synchronized" /> change is the only signal: each one mints an
///     occurrence UUID and writes one immutable <c>&lt;uuid&gt;.sync.json</c> (Before/After basis, native status,
///     synchronizer, gaps) before any digest work, then the physical digest bytes and a <c>&lt;uuid&gt;.capture.json</c>
///     naming the capture outcome. The host imports and is the only deleter; Revit never rereads, dedups or prunes.
///     The root is the host's own (<c>&lt;state&gt;/cache/sync-spool</c>, host <c>sync-handoff.ts</c>), resolved like
///     Space staging through <see cref="ProductRuntimeLayout.Cache" />.
/// </summary>
public static class SyncDigestStore {
    /// <summary>The spool bound. Above it Revit stops writing and the next occurrence carries a <c>spool-full</c> gap.</summary>
    internal const int MaxOccurrences = 1024;
    internal const long MaxBytes = 512L * 1024 * 1024;
    internal static string? RootOverride;
    /// <summary>Test seam: throw from inside digest collection to prove a failed capture is recorded.</summary>
    internal static Action<Autodesk.Revit.DB.Document>? CollectFault;
    internal static string Root => RootOverride ?? ProductRuntimeLayout.Current.Cache.ResolveModuleCachePath("sync-spool");

    /// <summary>Every SDK change of an opening. Sandbox edits were rolled back and carry no evidence.</summary>
    public static void Observe(TrackedDocument tracked, DocumentChange change, bool sandbox) {
        try {
            if (change.Kind == DocumentChangeKind.Edit && !sandbox && !change.Complete) {
                var before = change.Before.Revision;
                var after = change.After.Revision;
                void RecordGap(TrackedDocument source) => Ledger(source).Note(l => l.Incomplete(before, after));
                if (OperationMonitor.PreviewOf(tracked.OpenId) is { } preview) preview.OnPreviewFailure(tracked, RecordGap);
                else RecordGap(tracked);
            } else if (change.Kind == DocumentChangeKind.Synchronized) Synchronized(tracked, change);
        } catch (Exception error) {
            Log.Warning(error, "Sync occurrence could not be recorded for {Opening}", tracked.OpenId);
        }
    }

    /// <summary>
    ///     At startup, off the API thread: captures owed by Revit processes that have since died are settled as failed.
    ///     The host never times a capture out (<c>sync-handoff.ts</c>); this is the only place a capture is declared lost.
    /// </summary>
    public static void SettleAbandoned() => Task.Run(() => {
        try {
            var settled = SyncOccurrences.SettleAbandoned(Root);
            if (settled.Count > 0) Log.Information("Settled {Count} sync captures abandoned by exited Revit processes", settled.Count);
        } catch (Exception error) {
            Log.Warning(error, "Abandoned sync captures could not be settled");
        }
    });

    private static OpeningLedger Ledger(TrackedDocument tracked) => tracked.State(_ => new OpeningLedger());

    private static void Synchronized(TrackedDocument tracked, DocumentChange change) {
        var ledger = Ledger(tracked);
        ledger.Settle();
        var document = tracked.Resolve();
        var id = Guid.NewGuid();
        var after = change.After.Revision;
        var occurrence = new SyncOccurrence(id, DateTimeOffset.UtcNow, Ref(change.Before), Ref(change.After),
            change.Status switch {
                RevitAPIEventStatus.Succeeded => "succeeded",
                RevitAPIEventStatus.Cancelled => "cancelled",
                _ => "failed"
            },
            Synchronizer(document), ledger.Read(l => l.Pending(after)), SyncWriter.Current);
        var root = Root;
        if (!Admit(root)) {
            ledger.Note(l => l.Dropped(after));
            Log.Warning("Sync spool is full at {Root}; occurrence {Id} dropped and carried as a gap", root, id);
            return;
        }
        // The occurrence lands before any digest work: a crash below still leaves this sync on record.
        try { StoredFile.WriteAtomic(Path.Combine(root, SyncOccurrences.OccurrenceFile(id)), Json(occurrence)); }
        catch (Exception error) {
            ledger.Note(l => l.Dropped(after));
            Log.Warning(error, "Sync occurrence {Id} could not be spooled; carried as a gap", id);
            return;
        }

        if (occurrence.Status != "succeeded") {
            Finish(ledger, root, new SyncCapture(id, SyncOccurrences.Skipped, $"the synchronize ended {occurrence.Status}"), after);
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
        // Bytes, hash and both files off the API thread; the next sync of this opening waits for it (Settle).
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

    /// <summary>A capture that retained nothing leaves the baseline where it was and names the lost interval.</summary>
    private static void Finish(OpeningLedger ledger, string root, SyncCapture capture, long after) {
        ledger.Note(l => l.Lost(after));
        try { StoredFile.WriteAtomic(Path.Combine(root, SyncOccurrences.CaptureFile(capture.Id)), Json(capture)); }
        catch (Exception error) {
            // The occurrence waits in the spool; once this process is gone a later Revit settles it as failed.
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

    private static DocumentBasisRef Ref(DocumentBasis basis) =>
        new(basis.Key.Value, basis.Source.Value,
            new DocumentOpenFence(basis.Fence.IncarnationId, basis.Fence.OpenId, basis.Fence.KeyEpoch), basis.Revision);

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

    /// <summary>One opening's gap ledger plus its in-flight digest write. Owned by the SDK opening.</summary>
    private sealed class OpeningLedger {
        private readonly SyncGapLedger _ledger = new();
        private Task _write = Task.CompletedTask;

        public void Note(Action<SyncGapLedger> change) { lock (this._ledger) change(this._ledger); }
        public T Read<T>(Func<SyncGapLedger, T> read) { lock (this._ledger) return read(this._ledger); }
        public void Write(Task write) => this._write = write;

        /// <summary>A later occurrence never names its gaps while an earlier capture can still land.</summary>
        public void Settle() {
            try { this._write.GetAwaiter().GetResult(); }
            catch (Exception error) { Log.Warning(error, "Earlier sync digest write faulted"); }
        }
    }
}
