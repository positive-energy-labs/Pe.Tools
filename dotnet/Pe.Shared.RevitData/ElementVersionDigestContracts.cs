using Newtonsoft.Json;
using Pe.Shared.RevitData.Serialization;
using Pe.Shared.StorageRuntime;
using Serilog;
using System.Diagnostics;
using System.Globalization;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;

namespace Pe.Shared.RevitData;

/// <summary>Axis-aligned model-space box in internal feet, as Revit's <c>get_BoundingBox(null)</c> reports it.</summary>
public sealed record ElementVersionBox(double MinX, double MinY, double MinZ, double MaxX, double MaxY, double MaxZ);

/// <summary>
///     One non-type element at one saved version. <c>ElementId</c> and <c>UniqueId</c> are the same pair every
///     handle in this package carries. <c>VersionGuid</c> is Revit's <c>Element.VersionGuid</c>.
/// </summary>
public sealed record ElementVersionRow(
    long ElementId,
    string UniqueId,
    Guid VersionGuid,
    long? CategoryId,
    ElementVersionBox? Box
);

/// <summary>
///     The elements of one document at one version. Document identity is the first three fields of
///     <see cref="RevitDocumentSummary" />. <c>Element.VersionGuid</c> is a valid identity only at a save boundary
///     (it does not tick per transaction), so <c>HasUnsavedChanges</c> says when the rows may be older than the model.
///     <c>Scope</c> names which elements were read (<see cref="ElementVersionDigests.PhysicalScope" /> for sync
///     captures, <see cref="ElementVersionDigests.AllElementsScope" /> for an explicit diagnostic read); two digests of
///     different scopes are never compared.
/// </summary>
public sealed record ElementVersionDigest(
    string DocumentKey,
    string Title,
    string? Path,
    Guid DocumentVersionGuid,
    int NumberOfSaves,
    bool HasUnsavedChanges,
    IReadOnlyList<ElementVersionRow> Rows,
    string Scope,
    string Source,
    int SchemaVersion = ElementVersionDigests.SchemaVersion
);

/// <summary>Missing change evidence between two revisions of one opening. A null <c>FromRevision</c> is open:
/// nothing earlier in this opening was retained.</summary>
/// <param name="Reason"><c>opening</c>, <c>incomplete-edit</c>, <c>capture-lost</c> or <c>spool-full</c>.</param>
public sealed record SyncGap(long? FromRevision, long ToRevision, string Reason, int Count = 1);

/// <summary>
///     One synchronize attempt, whatever its outcome, written to the private spool before any digest work
///     (ADR 0074). <c>Id</c> is the occurrence identity; nothing derives it from content. <c>Synchronizer</c> is
///     the Revit user who synchronized, never who made the edits the sync carried.
/// </summary>
public sealed record SyncOccurrence(
    Guid Id,
    DateTimeOffset At,
    DocumentBasisRef Before,
    DocumentBasisRef After,
    string Status,
    string? Synchronizer,
    IReadOnlyList<SyncGap> Gaps,
    SyncWriter Writer,
    string Schema = SyncOccurrences.OccurrenceSchema
);

/// <summary>
///     The Revit process that owes an occurrence its capture. A pid alone is reused; a pid with its start time
///     (to the millisecond) names one process, so a capture is declared lost only when that process is gone.
/// </summary>
public sealed record SyncWriter(int Pid, DateTimeOffset StartedAt) {
    public static SyncWriter Current { get; } = Of(Process.GetCurrentProcess());

    /// <summary>
    ///     Provably gone: no process holds the pid, or the one that does started at another instant. A process whose
    ///     start time cannot be read (another user's) is not provably gone.
    /// </summary>
    public bool IsGone() {
        Process process;
        try { process = Process.GetProcessById(this.Pid); }
        catch (ArgumentException) { return true; }
        using (process) {
            try { return Of(process) != this; }
            catch (InvalidOperationException) { return true; }
            catch (Exception error) {
                Log.Debug(error, "Start time of process {Pid} could not be read", this.Pid);
                return false;
            }
        }
    }

    private static SyncWriter Of(Process process) =>
        new(process.Id, DateTimeOffset.FromUnixTimeMilliseconds(new DateTimeOffset(process.StartTime).ToUnixTimeMilliseconds()));
}

/// <summary>
///     What became of one occurrence's capture, written after the digest bytes (or after the failure). Kept apart
///     from the native <see cref="SyncOccurrence.Status" />: <c>captured</c>, <c>no-change</c> (captured, content
///     equal to this opening's previous retained capture), <c>skipped</c> (a named policy), <c>failed</c> (an error)
///     or <c>unworkshared</c>. <c>Sha256</c> addresses the digest bytes; <c>ContentId</c> is observed inventory only.
/// </summary>
public sealed record SyncCapture(
    Guid Id,
    string Outcome,
    string? Reason = null,
    string? Scope = null,
    string? ContentId = null,
    string? Sha256 = null,
    long? SizeBytes = null,
    int? Rows = null,
    long? CollectMs = null,
    string Schema = SyncOccurrences.CaptureSchema
);

public static class SyncOccurrences {
    public const string OccurrenceSchema = "pe.sync-occurrence/1";
    public const string CaptureSchema = "pe.sync-capture/1";
    public const string Captured = "captured";
    public const string NoChange = "no-change";
    public const string Skipped = "skipped";
    public const string Failed = "failed";
    public const string Unworkshared = "unworkshared";

    /// <summary>Spool file names: one occurrence, its digest bytes, then its capture outcome, all named by the UUID.</summary>
    public static string OccurrenceFile(Guid id) => $"{id:D}.sync.json";
    public static string DigestFile(Guid id) => $"{id:D}.digest.json.gz";
    public static string CaptureFile(Guid id) => $"{id:D}.capture.json";

    /// <summary>Stored spelling: defaults are written, so <c>schema</c> and gap counts are always present.</summary>
    public static byte[] Json(object value) {
        using var text = new StringWriter();
        RevitDataJson.CreateStoredSerializer().Serialize(text, value);
        return Encoding.UTF8.GetBytes(text.ToString());
    }

    /// <summary>
    ///     Write the failed outcome of every occurrence in <paramref name="root" /> whose capture never landed and whose
    ///     writer process is provably gone. The writer is the only other author of that file, so nothing can land after
    ///     this; a live writer's occurrence waits, however long its capture takes. Several Revits may settle at once:
    ///     the outcome file is create-only, so the first one wins. Returns the settled occurrence ids.
    /// </summary>
    public static IReadOnlyList<Guid> SettleAbandoned(string root) {
        if (!Directory.Exists(root)) return [];
        var settled = new List<Guid>();
        foreach (var path in Directory.EnumerateFiles(root, "*.sync.json").OrderBy(p => p, StringComparer.Ordinal)) {
            var occurrence = StoredFile.Read(path, StoredPolicy.Keep, "sync occurrence", text =>
                RevitDataJson.CreateStoredSerializer().Deserialize<SyncOccurrence>(new JsonTextReader(new StringReader(text))));
            if (occurrence is null || File.Exists(Path.Combine(root, CaptureFile(occurrence.Id))) || !occurrence.Writer.IsGone())
                continue;
            var writer = occurrence.Writer;
            var capture = new SyncCapture(occurrence.Id, Failed,
                $"Revit process {writer.Pid} (started {writer.StartedAt.UtcDateTime:O}) exited before writing this sync's capture.");
            try {
                StoredFile.WriteAtomic(Path.Combine(root, CaptureFile(occurrence.Id)), Json(capture));
                settled.Add(occurrence.Id);
            } catch (IOException error) {
                // Another Revit settled it first, or the host already imported and removed the occurrence.
                Log.Debug(error, "Sync {Id} was settled elsewhere", occurrence.Id);
            }
        }
        return settled;
    }
}

/// <summary>
///     Per-opening change evidence between retained captures. Every sync is unknown until a retained capture
///     succeeds: only <see cref="Retained" /> advances the baseline; everything else leaves a named gap for the
///     next occurrence. Pure, so it tests without Revit.
/// </summary>
public sealed class SyncGapLedger {
    private const int MaxGaps = 32;
    private readonly List<SyncGap> _gaps = [];
    private long? _baseline;

    public string? BaselineContentId { get; private set; }

    /// <summary>An edit whose element evidence was lost (SDK <c>Complete == false</c>).</summary>
    public void Incomplete(long fromRevision, long toRevision) => this.Add(new SyncGap(fromRevision, toRevision, "incomplete-edit"));

    /// <summary>A sync whose capture was not retained (failed, skipped, or never written).</summary>
    public void Lost(long toRevision) => this.Add(new SyncGap(this._baseline, toRevision, "capture-lost"));

    /// <summary>Syncs the bounded spool refused to hold.</summary>
    public void Dropped(long toRevision) => this.Add(new SyncGap(this._baseline, toRevision, "spool-full"));

    /// <summary>The gaps the next occurrence carries: an open interval first when nothing was retained yet.</summary>
    public IReadOnlyList<SyncGap> Pending(long toRevision) =>
        this._baseline is null ? [new SyncGap(null, toRevision, "opening"), .. this._gaps] : [.. this._gaps];

    public void Retained(long revision, string contentId) {
        this._baseline = revision;
        this.BaselineContentId = contentId;
        this._gaps.Clear();
    }

    private void Add(SyncGap gap) {
        if (this._gaps.Count > 0 && this._gaps[^1] is var last && last.Reason == gap.Reason
            && (last.ToRevision == gap.FromRevision || last.FromRevision == gap.FromRevision)) {
            this._gaps[^1] = last with { ToRevision = Math.Max(last.ToRevision, gap.ToRevision), Count = last.Count + gap.Count };
            return;
        }
        // Bounded: the oldest two collapse into one wider gap, never silently vanish.
        if (this._gaps.Count == MaxGaps) {
            var (a, b) = (this._gaps[0], this._gaps[1]);
            this._gaps.RemoveRange(0, 2);
            this._gaps.Insert(0, new SyncGap(a.FromRevision, b.ToRevision, "merged", a.Count + b.Count));
        }
        this._gaps.Add(gap);
    }
}

public static class ElementVersionDigests {
    public const int SchemaVersion = 2;
    public const string PhysicalScope = "physical-v1";
    public const string AllElementsScope = "all-elements";

    /// <summary>
    ///     Observed inventory identity: SHA-256 over the scope name and, per row sorted by <c>UniqueId</c> (ordinal),
    ///     the unique ID, the version GUID and the box quantized to whole micro-feet. Document key, path, saves,
    ///     Source and numeric IDs are excluded, so two locals of one central agree. Equal IDs mean equal observed
    ///     inventory, never the same version or a parent. The host recomputes it from the stored bytes
    ///     (<c>sync-digest.ts</c>); quantizing with <c>floor(x * 1e6 + 0.5)</c> keeps both languages bit-identical.
    /// </summary>
    public static string ContentId(ElementVersionDigest digest) {
        var text = new StringBuilder(digest.Scope).Append('\n');
        foreach (var row in digest.Rows.OrderBy(r => r.UniqueId, StringComparer.Ordinal)) {
            AppendRow(text, row);
            text.Append('\n');
        }
        return HashUtf8(text.ToString());
    }

    /// <summary>
    ///     Canonical content digest for one element row (UniqueId, VersionGuid, CategoryId, and box quantized to
    ///     whole micro-feet via the exact quantization used by <see cref="ContentId" />). Used to verify modified
    ///     elements across a rehearsal rollback even when a second unsaved edit leaves <c>VersionGuid</c> unchanged.
    /// </summary>
    public static string RowContentId(ElementVersionRow row) {
        var text = new StringBuilder();
        AppendRow(text, row);
        text.Append('\t').Append(row.CategoryId?.ToString(CultureInfo.InvariantCulture) ?? "-");
        return HashUtf8(text.ToString());
    }

    private static void AppendRow(StringBuilder text, ElementVersionRow row) {
        text.Append(row.UniqueId).Append('\t').Append(row.VersionGuid.ToString("D")).Append('\t');
        if (row.Box is not { } b) text.Append('-');
        else text.Append(string.Join(",", new[] { b.MinX, b.MinY, b.MinZ, b.MaxX, b.MaxY, b.MaxZ }
            .Select(v => ((long)Math.Floor(v * 1e6 + 0.5)).ToString(CultureInfo.InvariantCulture))));
    }

    private static string HashUtf8(string value) {
        using var sha = SHA256.Create();
        return BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(value))).Replace("-", "").ToLowerInvariant();
    }

    /// <summary>Gzipped JSON, streamed row by row so no whole-document string is ever held.</summary>
    public static void Write(Stream stream, ElementVersionDigest digest) => WriteStored(stream, digest);

    public static ElementVersionDigest Read(Stream stream) =>
        ReadStored<ElementVersionDigest>(stream) is { SchemaVersion: SchemaVersion, Rows: not null, Scope: not null } digest
            ? digest
            : throw new InvalidDataException($"Not an element version digest of schema {SchemaVersion}.");

    private static void WriteStored<T>(Stream stream, T value) {
        using var gzip = new GZipStream(stream, CompressionLevel.Optimal, leaveOpen: true);
        using var writer = new JsonTextWriter(new StreamWriter(gzip, new UTF8Encoding(false)));
        RevitDataJson.CreateStoredSerializer().Serialize(writer, value);
    }

    private static T? ReadStored<T>(Stream stream) {
        using var gzip = new GZipStream(stream, CompressionMode.Decompress, leaveOpen: true);
        using var reader = new JsonTextReader(new StreamReader(gzip, Encoding.UTF8));
        return RevitDataJson.CreateStoredSerializer().Deserialize<T>(reader);
    }
}
