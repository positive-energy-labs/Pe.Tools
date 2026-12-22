using Autodesk.Revit.DB.Mechanical;
using Pe.Revit.Global.Lib.Mep.Mechanical;

namespace Pe.Revit.Global.Lib;

public class Filters {
    public static T? FirstElementOfType<T>(
        Document doc,
        Func<T, bool>? filter = null)
        where T : Element {
        var elements = new FilteredElementCollector(doc).OfClass(typeof(T)).OfType<T>();

        if (filter != null)
            return elements.Where(filter).FirstOrDefault();
        return elements.FirstOrDefault();
    }


    public static DuctType? DuctType(
        Document doc,
        ConnectorProfileType ductShape,
        JunctionType junctionType,
        ElbowType elbowType = ElbowType.None
    ) {
        Func<string, bool> elbowFilter = elbowType switch {
            ElbowType.Mitered => elbowName => elbowName.IndexOf("Mitered", StringComparison.OrdinalIgnoreCase) >= 0,
            ElbowType.Radius => elbowName => elbowName.IndexOf("Radius", StringComparison.OrdinalIgnoreCase) >= 0,
            ElbowType.Gored => elbowName => elbowName.IndexOf("Gored", StringComparison.OrdinalIgnoreCase) >= 0,
            _ => elbowName => true
        };

        return FirstElementOfType<DuctType>(
            doc,
            dt => dt.Shape == ductShape
                  && dt.PreferredJunctionType == junctionType
                  && elbowFilter(dt.Elbow.FamilyName)
        );
    }
}

