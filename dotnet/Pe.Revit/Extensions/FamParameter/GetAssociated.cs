using Pe.Revit.Extensions.FamDocument;
using Pe.Revit.Extensions.FamParameter.Formula;

namespace Pe.Revit.Extensions.FamParameter;

public static class FamilyParameterGetAssociated {
    public static IEnumerable<Dimension> AssociatedDimensions(this FamilyParameter param, FamilyDocument doc) {
        return new FilteredElementCollector(doc)
            .OfClass(typeof(Dimension))
            .Cast<Dimension>().Where(dimension => {
                try { return dimension.FamilyLabel?.Id == param.Id; }
                catch (Autodesk.Revit.Exceptions.InvalidOperationException) { return false; }
            }).ToList();
    }


    public static IEnumerable<BaseArray> AssociatedArrays(this FamilyParameter param, FamilyDocument doc) {
        if (param.Definition.GetDataType() != SpecTypeId.Int.Integer)
            return new List<BaseArray>();

        // FOOTGUN: Revit rejects BaseArray as a native class filter. Filtering by it prevents the association scan.
        return new FilteredElementCollector(doc)
            .WhereElementIsNotElementType()
            .OfType<BaseArray>()
            .Where(array => array.Label?.Id == param.Id).ToList();
    }

    public static IEnumerable<ConnectorElement> AssociatedConnectors(this FamilyParameter param, FamilyDocument doc) {
        var connectors = new FilteredElementCollector(doc)
            .OfClass(typeof(ConnectorElement))
            .Cast<ConnectorElement>();

        foreach (var connector in connectors) {
            foreach (Parameter connectorParam in connector.Parameters) {
                var associated = doc.FamilyManager.GetAssociatedFamilyParameter(connectorParam);
                if (associated?.Id == param.Id) {
                    yield return connector;
                    break;
                }
            }
        }
    }

    public static bool HasDirectAssociation(this FamilyParameter param, FamilyDocument doc) =>
        param.AssociatedParameters
            .Cast<Parameter>().Any(p => p.Element is { IsValidObject: true }) ||
        param.AssociatedArrays(doc).Any() ||
        param.AssociatedDimensions(doc).Any() ||
        param.AssociatedConnectors(doc).Any();

    public static bool HasAnyAssociation(this FamilyParameter param, FamilyDocument doc) =>
        param.HasDirectAssociation(doc) || param.GetDependents(doc.FamilyManager.Parameters).Any();
}
