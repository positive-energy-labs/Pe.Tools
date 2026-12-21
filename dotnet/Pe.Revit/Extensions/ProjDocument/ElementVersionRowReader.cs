using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using Autodesk.Revit.DB;
using Pe.Shared.RevitData;

namespace Pe.Revit.Extensions.ProjDocument;

public static class ElementVersionRowReader {
    public static ElementVersionRow ReadRow(Element element) => new(
        element.Id.Value(),
        element.UniqueId,
        element.VersionGuid,
        element.Category?.Id.Value(),
        element.get_BoundingBox(null) is { } box
            ? new ElementVersionBox(box.Min.X, box.Min.Y, box.Min.Z, box.Max.X, box.Max.Y, box.Max.Z)
            : null
    );

    internal static Dictionary<long, ElementVersionRow?> CollectAllRows(Document document) {
        var rows = new Dictionary<long, ElementVersionRow?>();
        CollectPass(new FilteredElementCollector(document).WhereElementIsNotElementType(), rows);
        CollectPass(new FilteredElementCollector(document).WhereElementIsElementType(), rows);
        return rows;
    }

    internal static ElementVersionRow? TryReadRow(Document document, long elementId) {
        try {
            var element = document.GetElement(elementId.ToElementId());
            return element is null ? null : ReadRow(element);
        } catch {
            return null;
        }
    }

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
