using Pe.Revit.Extensions.FamManager;

namespace Pe.Revit.Extensions.FamDocument;

public static class FamilyManagerGetValue {
    public static object? GetValue(this FamilyDocument famDoc, FamilyParameter familyParameter) =>
        famDoc.GetValue(famDoc.FamilyManager.CurrentType, familyParameter);

    public static object? GetValue(this FamilyDocument famDoc, FamilyType famType, FamilyParameter familyParameter) {
        if (!famType.HasValue(familyParameter)) return null;

        return familyParameter.StorageType switch {
            StorageType.Double => famType.AsDouble(familyParameter),
            StorageType.String => famType.AsString(familyParameter),
            StorageType.Integer => famType.AsInteger(familyParameter),
            StorageType.ElementId => famType.AsElementId(familyParameter),
            _ => null
        };
    }

    public static bool HasValue(this FamilyDocument doc, FamilyParameter param) {
        if (!string.IsNullOrWhiteSpace(param.Formula)) return true;
        var value = doc.GetValue(param);
        return value is not null;
    }

    public static bool HasValue(this FamilyDocument doc, FamilyType famType, FamilyParameter param) =>
        !string.IsNullOrWhiteSpace(param.Formula) || famType.HasValue(param);

    public static string? GetValueString(this FamilyDocument famDoc, FamilyParameter param) =>
        famDoc.GetValueString(famDoc.FamilyManager.CurrentType, param);

    public static string? GetValueString(this FamilyDocument famDoc, FamilyType famType, FamilyParameter param) {
        if (!famType.HasValue(param)) return null;

        return param.StorageType switch {
            StorageType.String => famType.AsString(param),
            StorageType.Integer => GetIntegerValueString(famType, param),
            StorageType.Double => famType.AsValueString(param),
            StorageType.ElementId => GetElementIdValueString(famDoc, famType, param),
            _ => null
        };
    }

    private static string? GetIntegerValueString(FamilyType famType, FamilyParameter param) {
        var intValue = famType.AsInteger(param);
        var dataType = param.Definition.GetDataType();

        if (dataType == SpecTypeId.Boolean.YesNo)
            return intValue == 1 ? "Yes" : "No";

        return intValue.ToString();
    }

    private static string? GetElementIdValueString(FamilyDocument famDoc, FamilyType famType, FamilyParameter param) {
        var elementId = famType.AsElementId(param);
        if (elementId == null || elementId == ElementId.InvalidElementId)
            return null;

        var element = famDoc.Document.GetElement(elementId);
        if (element != null) {
            return $"{element.Name} [ID:{elementId.Value()}]";
        }

        return $"[ID:{elementId.Value()}]";
    }
}
