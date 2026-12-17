using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using Autodesk.Revit.DB;
using Pe.Shared.RevitData;

namespace Pe.Revit.Extensions.ProjDocument;

/// <summary>
///     Shared Revit element-digest reader backing both sync captures (<c>ElementVersionDigestCollector</c>) and
///     rehearsal restoration checks (<c>RehearsalRunner</c>), producing <see cref="ElementVersionRow" /> records
///     consumed by <see cref="ElementVersionDigests" />.
/// </summary>
public static class ElementVersionRowReader {
    /// <summary>Reads one element's <see cref="ElementVersionRow" /> (id, UniqueId, VersionGuid, category, model-space box).</summary>
    public static ElementVersionRow ReadRow(Element element) => new(
        element.Id.Value(),
        element.UniqueId,
        element.VersionGuid,
        element.Category?.Id.Value(),
        element.get_BoundingBox(null) is { } box
            ? new ElementVersionBox(box.Min.X, box.Min.Y, box.Min.Z, box.Max.X, box.Max.Y, box.Max.Z)
            : null
    );

    /// <summary>
    ///     Reads <see cref="ElementVersionRow" /> for every element (instances and types) in <paramref name="document" />.
    ///     An element whose row throws during collection is stored as <c>null</c> so restoration verification flags it
    ///     as <c>digest-uncomputable</c> if the rehearsal modifies it.
    /// </summary>
    internal static Dictionary<long, ElementVersionRow?> CollectAllRows(Document document) {
        var rows = new Dictionary<long, ElementVersionRow?>();
        CollectPass(new FilteredElementCollector(document).WhereElementIsNotElementType(), rows);
        CollectPass(new FilteredElementCollector(document).WhereElementIsElementType(), rows);
        return rows;
    }

    /// <summary>Reads one element's row by id, returning <c>null</c> if absent or if reading throws.</summary>
    internal static ElementVersionRow? TryReadRow(Document document, long elementId) {
        try {
            var element = document.GetElement(elementId.ToElementId());
            return element is null ? null : ReadRow(element);
        } catch {
            return null;
        }
    }

    /// <summary>
    ///     Deterministic SHA-256 over an element's parameter values (keyed by parameter id), complementing
    ///     <see cref="ElementVersionRow" /> for tracked non-geometric elements (systems, ProjectInformation, comments)
    ///     on dirty documents where a second unsaved edit does not advance <c>Element.VersionGuid</c>.
    ///     Returns <c>null</c> if the element is absent or parameter reading throws.
    /// </summary>
    internal static string? TryReadParameterDigest(Document document, long elementId) {
        try {
            var element = document.GetElement(elementId.ToElementId());
            if (element is null) return null;
            var values = new SortedDictionary<long, string>();
            foreach (Parameter parameter in element.Parameters) {
                var key = parameter.Id.Value();
                if (!parameter.HasValue) {
                    values[key] = "<empty>";
                    continue;
                }
                values[key] = parameter.StorageType switch {
                    StorageType.Double => parameter.AsDouble().ToString("G15", CultureInfo.InvariantCulture),
                    StorageType.Integer => parameter.AsInteger().ToString(CultureInfo.InvariantCulture),
                    StorageType.String => parameter.AsString() ?? "",
                    StorageType.ElementId => parameter.AsElementId().Value().ToString(CultureInfo.InvariantCulture),
                    _ => "<none>"
                };
            }
            var text = new StringBuilder(element.UniqueId).Append('\t').Append(element.Name ?? "").Append('\n');
            foreach (var kv in values)
                text.Append(kv.Key.ToString(CultureInfo.InvariantCulture)).Append('=').Append(kv.Value).Append('\n');
            using var sha = SHA256.Create();
            return BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(text.ToString()))).Replace("-", "").ToLowerInvariant();
        } catch {
            return null;
        }
    }

    private static void CollectPass(FilteredElementCollector collector, Dictionary<long, ElementVersionRow?> rows) {
        using (collector) {
            foreach (var element in collector) {
                var id = element.Id.Value();
                try {
                    rows[id] = ReadRow(element);
                } catch {
                    rows[id] = null;
                }
            }
        }
    }
}
