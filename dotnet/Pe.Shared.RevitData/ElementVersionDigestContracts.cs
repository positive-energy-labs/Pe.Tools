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
    int SchemaVersion = ElementVersionDigests.SchemaVersion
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

    /// <summary>Gzipped JSON, streamed row by row so no whole-document string is ever held.</summary>
    public static void Write(Stream stream, ElementVersionDigest digest) {
        using var gzip = new GZipStream(stream, CompressionLevel.Optimal, leaveOpen: true);
        using var writer = new JsonTextWriter(new StreamWriter(gzip, new UTF8Encoding(false)));
        RevitDataJson.CreateStoredSerializer().Serialize(writer, digest);
    }

    public static ElementVersionDigest Read(Stream stream) {
        using var gzip = new GZipStream(stream, CompressionMode.Decompress, leaveOpen: true);
        using var reader = new JsonTextReader(new StreamReader(gzip, Encoding.UTF8));
        var digest = RevitDataJson.CreateStoredSerializer().Deserialize<ElementVersionDigest>(reader);
        return digest is { SchemaVersion: SchemaVersion, Rows: not null }
            ? digest
            : throw new InvalidDataException($"Not an element version digest of schema {SchemaVersion}.");
    }
}
