using Autodesk.Revit.DB;
using Pe.Shared.RevitData;

namespace Pe.Revit.Extensions.ProjDocument;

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
}
