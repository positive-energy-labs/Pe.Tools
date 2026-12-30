using Pe.Revit.Extensions.ProjDocument;
namespace Pe.Revit.DocumentData.Versions;

public static class ElementVersionDigestCollector {
    public static ElementVersionDigest CollectElementVersionDigest(this Document document, bool physicalOnly) {
        var version = Document.GetDocumentVersion(document);
        using var collector = new FilteredElementCollector(document);
        var rows = collector
            .WhereElementIsNotElementType()
            .Where(e => !physicalOnly || (!e.ViewSpecific && e.Category?.CategoryType == CategoryType.Model
                && !CenterLineCategories.All.Contains(e.Category.BuiltInCategory)
                && e is not (SpatialElement or MEPSystem or Level or View or Grid or CurveElement or ReferencePlane)))
            .Select(ElementVersionRowReader.ReadRow)
            .OrderBy(row => row.ElementId)
            .ToList();

        return new ElementVersionDigest(
            document.DocumentKeyId(),
            document.Title,
            document.GetDocumentPath(),
            version.VersionGUID,
            version.NumberOfSaves,
            document.IsModified,
            rows,
            physicalOnly ? ElementVersionDigests.PhysicalScope : ElementVersionDigests.AllElementsScope,
            document.DocumentSourceKey()
        );
    }
}
