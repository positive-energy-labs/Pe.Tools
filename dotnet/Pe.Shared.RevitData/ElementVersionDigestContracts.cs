using Newtonsoft.Json;
using Pe.Shared.RevitData.Serialization;
using System.IO.Compression;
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
///     Every non-type element of one document at one version. Document identity is the first three fields of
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
    string? Source = null
);

/// <summary>An element present in both digests whose version guid differs.</summary>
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
///     One stored checkpoint after the first: <c>Changed</c> is a digest of only the rows that differ in any field
///     from the previous checkpoint (new rows included), and <c>DeletedUniqueIds</c> are the rows that left. So
///     history costs deltas, and <see cref="ElementVersionDigests.Apply" /> rebuilds the next full digest exactly.
///     <c>From</c> and <c>To</c> are the SHA-256 of the stored files of the checkpoint it starts from and the one it
///     produces, set by the store that writes them, so a chain proves its own links without re-reading any digest.
/// </summary>
public sealed record ElementVersionDelta(ElementVersionDigest Changed, IReadOnlyList<string> DeletedUniqueIds, string From, string To);

/// <summary>
///     When a synchronize writes a digest (kaitpw, 2026-11-27). A sync with no changed element never writes.
///     Otherwise it writes when the changed elements since the last stored digest reach <c>MinChangedElements</c>, or
///     when <c>MinInterval</c> has passed since that digest. The defaults write on every sync that changed anything.
/// </summary>
public sealed record SyncDigestPolicy(int MinChangedElements = 1, TimeSpan MinInterval = default) {
    /// <param name="sinceLast">Time since the last stored digest; null when none is stored, which always writes.</param>
    public bool ShouldWrite(int changedElements, TimeSpan? sinceLast) =>
        changedElements > 0 && (sinceLast is not { } elapsed || changedElements >= this.MinChangedElements || elapsed >= this.MinInterval);
}

public static class ElementVersionDigests {
    public const int SchemaVersion = 1;
    public const double DefaultBoxToleranceFeet = 0.01;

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
            if (old.VersionGuid == row.VersionGuid) unchanged++;
            else changed.Add(new ElementVersionChange(old, row, BoxChanged(old.Box, row.Box, boxToleranceFeet)));
        }

        return new ElementVersionDiff(created, remaining.Values.ToList(), changed, unchanged, boxToleranceFeet);
    }

    private static bool BoxChanged(ElementVersionBox? a, ElementVersionBox? b, double tolerance) {
        if (a is null || b is null) return !(a is null && b is null);
        return Math.Abs(a.MinX - b.MinX) > tolerance || Math.Abs(a.MinY - b.MinY) > tolerance
            || Math.Abs(a.MinZ - b.MinZ) > tolerance || Math.Abs(a.MaxX - b.MaxX) > tolerance
            || Math.Abs(a.MaxY - b.MaxY) > tolerance || Math.Abs(a.MaxZ - b.MaxZ) > tolerance;
    }

    public static ElementVersionDelta DeltaOf(ElementVersionDigest before, ElementVersionDigest after) {
        var old = before.Rows.ToDictionary(row => row.UniqueId, StringComparer.Ordinal);
        var changed = new List<ElementVersionRow>();
        foreach (var row in after.Rows) {
            if (!old.TryGetValue(row.UniqueId, out var was) || was != row) changed.Add(row);
            _ = old.Remove(row.UniqueId);
        }
        return new ElementVersionDelta(after with { Rows = changed }, old.Keys.ToList(), From: "", To: "");
    }

    /// <summary>The digest <paramref name="delta" /> was taken from, rows ordered by element id as the collector writes them.</summary>
    public static ElementVersionDigest Apply(ElementVersionDigest before, ElementVersionDelta delta) {
        var rows = before.Rows.ToDictionary(row => row.UniqueId, StringComparer.Ordinal);
        foreach (var gone in delta.DeletedUniqueIds) _ = rows.Remove(gone);
        foreach (var row in delta.Changed.Rows) rows[row.UniqueId] = row;
        return delta.Changed with { Rows = rows.Values.OrderBy(row => row.ElementId).ThenBy(row => row.UniqueId, StringComparer.Ordinal).ToList() };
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

    public static void WriteDelta(Stream stream, ElementVersionDelta delta) => WriteStored(stream, delta);

    public static ElementVersionDelta ReadDelta(Stream stream) =>
        ReadStored<ElementVersionDelta>(stream) is { Changed: { SchemaVersion: SchemaVersion, Rows: not null }, DeletedUniqueIds: not null, From: not null, To: not null } delta
            ? delta
            : throw new InvalidDataException($"Not an element version delta of schema {SchemaVersion}.");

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
