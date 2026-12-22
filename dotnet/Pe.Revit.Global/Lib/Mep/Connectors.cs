namespace Pe.Revit.Global.Lib.Mep;

public class Connectors {
    public static Result<Connector[]> GetClosestToPoint(Element element, XYZ location) {
        try {
            ConnectorManager? cm = null;

            if (element is MEPCurve mepCurve)
                cm = mepCurve.ConnectorManager;
            else if (element is FamilyInstance fi && fi.MEPModel != null)
                cm = fi.MEPModel.ConnectorManager;
            else return new InvalidOperationException($"Error retrieving ConnectorManager for {element.Id}");

            if (cm == null)
                return new InvalidOperationException($"ConnectorManager is null for {element.Id}");

            var connectorsWithDistances = cm.Connectors
                .Cast<Connector>()
                .Select(connector => (
                    connector, distance: location.DistanceTo(connector.Origin)
                ))
                .ToList();

            return connectorsWithDistances
                .OrderBy(x => x.distance)
                .Select(x => x.connector)
                .ToArray();
        } catch (Exception e) {
            return new InvalidOperationException($"Error getting closest connectors: {e.Message}");
        }
    }
}