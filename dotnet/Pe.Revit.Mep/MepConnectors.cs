namespace Pe.Revit.Mep;

internal static class MepConnectors {
    // FOOTGUN: Invalidated Revit wrappers can throw InvalidObjectExceptionProxy outside the Autodesk.Revit.Exceptions namespace.
    internal static bool IsRevitFailure(Exception ex) =>
        ex is Autodesk.Revit.Exceptions.ApplicationException or InvalidOperationException
        || ex.GetType().Namespace?.StartsWith("Autodesk.Revit", StringComparison.Ordinal) == true;

    internal static IEnumerable<Connector> Physical(Element element, Domain domain) {
        var manager = element switch {
            MEPCurve curve => curve.ConnectorManager,
            FamilyInstance instance => instance.MEPModel?.ConnectorManager,
            _ => null
        };
        if (manager is null) return [];
        var list = new List<Connector>();
        foreach (Connector connector in manager.Connectors)
            if (connector.Domain == domain && connector.ConnectorType is ConnectorType.End or ConnectorType.Curve)
                list.Add(connector);
        list.Sort((a, b) => a.Id.CompareTo(b.Id));
        return list;
    }

    internal static IEnumerable<Connector> Peers(Connector connector, Domain domain) =>
        connector.AllRefs.Cast<Connector>()
            .Where(other => other.Domain == domain &&
                other.ConnectorType is ConnectorType.End or ConnectorType.Curve && other.Owner.Id != connector.Owner.Id)
            .OrderBy(other => other.Owner.Id.Value())
            .ThenBy(other => other.Id);
}
