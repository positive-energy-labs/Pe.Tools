using Newtonsoft.Json;
using Pe.Shared.RevitData.Serialization;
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
///     Non-type elements of one document at one version, scoped to modeled instances for sync captures.
///     Document identity is the first three fields of
///     <see cref="RevitDocumentSummary" />. <c>Element.VersionGuid</c> is a valid identity only at a save boundary
///     (it does not tick per transaction), so <c>HasUnsavedChanges</c> says when the rows may be older than the model.
/// </summary>
public sealed record ElementVersionDigest(
    string DocumentKey,
    string Title,
    string? Path,
    Guid DocumentVersionGuid,
    int NumberOfSaves,
    bool HasUnsavedChanges,
    IReadOnlyList<ElementVersionRow> Rows,
    int SchemaVersion = ElementVersionDigests.SchemaVersion,
    string? Source = null,
    bool PhysicalOnly = false
);

/// <summary>An element present in both digests whose version or observed bounds differ.</summary>
/// <param name="BoxChanged">A box appeared, vanished, or one coordinate moved more than the tolerance.</param>
public sealed record ElementVersionChange(ElementVersionRow Before, ElementVersionRow After, bool BoxChanged);

public sealed record ElementVersionDiff(
    IReadOnlyList<ElementVersionRow> Created,
    IReadOnlyList<ElementVersionRow> Deleted,
    IReadOnlyList<ElementVersionChange> Changed,
    int UnchangedCount,
    double BoxToleranceFeet
);

/// <summary>
///     The default captures every successful sync. Zero observed local IDs does not exclude remote changes.
///     A configured threshold and interval can leave an explicit gap between captures.
/// </summary>
public sealed record SyncDigestPolicy(int MinChangedElements = 1, TimeSpan MinInterval = default) {
    /// <param name="sinceLast">Time since the last stored digest; null when none is stored, which always writes.</param>
    public bool ShouldWrite(int changedElements, TimeSpan? sinceLast) =>
        sinceLast is not { } elapsed || changedElements >= this.MinChangedElements || elapsed >= this.MinInterval;
}

public static class ElementVersionDigests {
    public const int SchemaVersion = 1;
    public const double DefaultBoxToleranceFeet = 0.01;

    /// <summary>Identity of the observed physical rows, independent of local addressing and gzip encoding.
    /// A version stamp or bounding box is evidence of a difference, never a geometry or ancestry proof.</summary>
    public static string ContentId(ElementVersionDigest digest) {
        if (!digest.PhysicalOnly || digest.HasUnsavedChanges)
            throw new InvalidDataException("Only saved physical digests have a sync content identity.");
        using var hash = SHA256.Create();
        using var stream = new CryptoStream(Stream.Null, hash, CryptoStreamMode.Write);
        using (var writer = new BinaryWriter(stream, Encoding.UTF8, leaveOpen: true)) {
            writer.Write("physical-v1");
            string? previous = null;
            foreach (var row in digest.Rows.OrderBy(r => r.UniqueId, StringComparer.Ordinal)) {
                if (string.IsNullOrEmpty(row.UniqueId) || row.UniqueId == previous || row.VersionGuid == Guid.Empty)
                    throw new InvalidDataException("A physical row lacks a unique saved identity.");
                writer.Write(previous = row.UniqueId);
                writer.Write(row.VersionGuid.ToByteArray());
                writer.Write(row.Box is not null);
                if (row.Box is not { } b) continue;
                writer.Write(b.MinX); writer.Write(b.MinY); writer.Write(b.MinZ);
                writer.Write(b.MaxX); writer.Write(b.MaxY); writer.Write(b.MaxZ);
            }
        }
        stream.FlushFinalBlock();
        return BitConverter.ToString(hash.Hash!).Replace("-", "").ToLowerInvariant();
    }

    /// <summary>
    ///     Joins two digests of the same model. The join key is <c>UniqueId</c>: it is the half of the handle that
    ///     survives a worksharing renumber, and two copies of one model have different document keys, so the
    ///     document identity is recorded but never compared here.
    /// </summary>
    public static ElementVersionDiff Diff(
        ElementVersionDigest before,
        ElementVersionDigest after,
        double boxToleranceFeet = DefaultBoxToleranceFeet
    ) {
        if (boxToleranceFeet < 0) throw new ArgumentOutOfRangeException(nameof(boxToleranceFeet));
        if (before.PhysicalOnly != after.PhysicalOnly)
            throw new InvalidDataException("Choose two physical sync captures or two all-element diagnostic captures.");

        var remaining = before.Rows.ToDictionary(row => row.UniqueId, StringComparer.Ordinal);
        var created = new List<ElementVersionRow>();
        var changed = new List<ElementVersionChange>();
        var unchanged = 0;
        foreach (var row in after.Rows) {
            if (!remaining.TryGetValue(row.UniqueId, out var old)) {
                created.Add(row);
                continue;
            }

            _ = remaining.Remove(row.UniqueId);
            var moved = BoxChanged(old.Box, row.Box, boxToleranceFeet);
            if (old.VersionGuid == row.VersionGuid && (before.PhysicalOnly ? old.Box == row.Box : !moved)) unchanged++;
            else changed.Add(new ElementVersionChange(old, row, moved));
        }

        return new ElementVersionDiff(created, remaining.Values.ToList(), changed, unchanged, boxToleranceFeet);
    }

    private static bool BoxChanged(ElementVersionBox? a, ElementVersionBox? b, double tolerance) {
        if (a is null || b is null) return !(a is null && b is null);
        return Math.Abs(a.MinX - b.MinX) > tolerance || Math.Abs(a.MinY - b.MinY) > tolerance
            || Math.Abs(a.MinZ - b.MinZ) > tolerance || Math.Abs(a.MaxX - b.MaxX) > tolerance
            || Math.Abs(a.MaxY - b.MaxY) > tolerance || Math.Abs(a.MaxZ - b.MaxZ) > tolerance;
    }

    /// <summary>Gzipped JSON, streamed row by row so no whole-document string is ever held.</summary>
    public static void Write(Stream stream, ElementVersionDigest digest) => WriteStored(stream, digest);

    public static ElementVersionDigest Read(Stream stream) =>
        ReadStored<ElementVersionDigest>(stream) is { SchemaVersion: SchemaVersion, Rows: not null } digest
            ? digest
            : throw new InvalidDataException($"Not an element version digest of schema {SchemaVersion}.");

    public static ElementVersionDigest ReadBounded(Stream stream, long maximumCharacters, int maximumRows) {
        using var gzip = new GZipStream(stream, CompressionMode.Decompress, leaveOpen: true);
        using var text = new StreamReader(gzip, Encoding.UTF8);
        using var reader = new JsonTextReader(new DigestTextReader(text, maximumCharacters));
        var serializer = RevitDataJson.CreateStoredSerializer();
        serializer.Converters.Add(new BoundedRows(maximumRows));
        if (serializer.Deserialize<ElementVersionDigest>(reader)
            is not { SchemaVersion: SchemaVersion, Rows: not null } digest)
            throw new InvalidDataException($"Not an element version digest of schema {SchemaVersion}.");
        return digest;
    }

    private sealed class BoundedRows(int maximumRows) : JsonConverter<IReadOnlyList<ElementVersionRow>> {
        private int _count;
        public override bool CanWrite => false;

        public override IReadOnlyList<ElementVersionRow>? ReadJson(JsonReader reader, Type objectType,
            IReadOnlyList<ElementVersionRow>? existingValue, bool hasExistingValue, JsonSerializer serializer) {
            if (reader.TokenType != JsonToken.StartArray)
                throw new InvalidDataException("Digest rows must be an array.");
            var rows = new List<ElementVersionRow>();
            while (reader.Read()) {
                if (reader.TokenType == JsonToken.Comment) continue;
                if (reader.TokenType == JsonToken.EndArray) return rows;
                if (this._count >= maximumRows)
                    throw new InvalidDataException($"The digest exceeds the {maximumRows} row limit.");
                this._count++;
                rows.Add(serializer.Deserialize<ElementVersionRow>(reader) ?? throw new InvalidDataException("Missing digest row."));
            }
            throw new InvalidDataException("Unterminated digest rows.");
        }

        public override void WriteJson(JsonWriter writer, IReadOnlyList<ElementVersionRow>? value, JsonSerializer serializer) =>
            throw new NotSupportedException();
    }

    private sealed class DigestTextReader(TextReader inner, long remaining) : TextReader {
        public override int Read(char[] buffer, int index, int count) {
            var read = inner.Read(buffer, index, (int)Math.Min(count, remaining + 1));
            remaining -= read;
            if (remaining < 0) throw new InvalidDataException("The expanded digest exceeds the text size limit.");
            return read;
        }
    }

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
