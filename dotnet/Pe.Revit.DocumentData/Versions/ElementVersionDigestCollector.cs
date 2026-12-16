using Pe.Revit.Loader.Documents;
namespace Pe.Revit.DocumentData.Versions;

public static class ElementVersionDigestCollector {
    /// <summary>
    ///     One pass over non-type elements: ids, <c>VersionGuid</c>, category and model-space box. No geometry,
    ///     no transaction, no UI state. Measured at 11.8 s for 280,755 elements, all-element scope (Revit 2026,
    ///     2026-11-24). <paramref name="physicalOnly" /> (every sync capture) keeps modeled instances only: views,
    ///     levels, grids, systems, spaces and sketch curves restamp on unrelated moves (ADR 0061 decision 5), so two
    ///     locals would never agree on them. The all-element scope is an explicit diagnostic read.
    ///     The guids are a valid identity only at a save boundary, so the digest records whether the document had
    ///     unsaved changes instead of refusing: a detached or just-upgraded copy is modified the moment it opens.
    /// </summary>
    public static ElementVersionDigest CollectElementVersionDigest(this Document document, bool physicalOnly) {
        var version = Document.GetDocumentVersion(document);
        using var collector = new FilteredElementCollector(document);
        var rows = collector
            .WhereElementIsNotElementType()
            .Where(e => !physicalOnly || (!e.ViewSpecific && e.Category?.CategoryType == CategoryType.Model
                && e is not (SpatialElement or MEPSystem or Level or View or Grid or CurveElement or ReferencePlane)))
            .Select(element => new ElementVersionRow(
                element.Id.Value(),
                element.UniqueId,
                element.VersionGuid,
                element.Category?.Id.Value(),
                element.get_BoundingBox(null) is { } box
                    ? new ElementVersionBox(box.Min.X, box.Min.Y, box.Min.Z, box.Max.X, box.Max.Y, box.Max.Z)
                    : null
            ))
            .OrderBy(row => row.ElementId)
            .ToList();

        return new ElementVersionDigest(
            PeDocumentIdentity.KeyOf(document).Value,
            document.Title,
            document.GetDocumentPath(),
            version.VersionGUID,
            version.NumberOfSaves,
            document.IsModified,
            rows,
            physicalOnly ? ElementVersionDigests.PhysicalScope : ElementVersionDigests.AllElementsScope,
            PeDocumentIdentity.SourceOf(document).Value
        );
    }
}
