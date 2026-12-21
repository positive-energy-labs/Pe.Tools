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

public sealed record ElementVersionBox(double MinX, double MinY, double MinZ, double MaxX, double MaxY, double MaxZ);

public sealed record ElementVersionRow(
    long ElementId,
    string UniqueId,
    Guid VersionGuid,
    long? CategoryId,
    ElementVersionBox? Box
);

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

public sealed record SyncGap(long? FromRevision, long ToRevision, string Reason, int Count = 1);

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

public sealed record SyncWriter(int Pid, DateTimeOffset StartedAt) {
    public static SyncWriter Current { get; } = Of(Process.GetCurrentProcess());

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

    public static string OccurrenceFile(Guid id) => $"{id:D}.sync.json";
    public static string DigestFile(Guid id) => $"{id:D}.digest.json.gz";
    public static string CaptureFile(Guid id) => $"{id:D}.capture.json";

    public static byte[] Json(object value) {
        using var text = new StringWriter();
        RevitDataJson.CreateStoredSerializer().Serialize(text, value);
        return Encoding.UTF8.GetBytes(text.ToString());
    }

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
                Log.Debug(error, "Sync {Id} was settled elsewhere", occurrence.Id);
            }
        }
        return settled;
    }
}

public sealed class SyncGapLedger {
    private const int MaxGaps = 32;
    private readonly List<SyncGap> _gaps = [];
    private long? _baseline;

    public string? BaselineContentId { get; private set; }

    public void Incomplete(long fromRevision, long toRevision) => this.Add(new SyncGap(fromRevision, toRevision, "incomplete-edit"));

    public void Lost(long toRevision) => this.Add(new SyncGap(this._baseline, toRevision, "capture-lost"));

    public void Dropped(long toRevision) => this.Add(new SyncGap(this._baseline, toRevision, "spool-full"));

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

    public static string ContentId(ElementVersionDigest digest) {
        var text = new StringBuilder(digest.Scope).Append('\n');
        foreach (var row in digest.Rows.OrderBy(r => r.UniqueId, StringComparer.Ordinal)) {
            AppendRow(text, row);
            text.Append('\n');
        }
        return HashUtf8(text.ToString());
    }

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
