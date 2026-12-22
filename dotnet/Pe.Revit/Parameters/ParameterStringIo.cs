using System.Globalization;

namespace Pe.Revit.Parameters;

public static class ParameterStringIo {
    public static bool TrySetFromString(this Parameter parameter, string? value, out string? error) {
        if (parameter.IsReadOnly) {
            error = $"Parameter '{parameter.Definition.Name}' is read-only.";
            return false;
        }

        try {
            switch (parameter.StorageType) {
                case StorageType.String:
                    error = null;
                    return parameter.Set(value ?? string.Empty);
                case StorageType.Integer when TryParseInt(value, out var intValue):
                    error = null;
                    return parameter.Set(intValue);
                case StorageType.Double when TryParseDouble(parameter, value, out var doubleValue):
                    error = null;
                    return parameter.Set(doubleValue);
                case StorageType.Integer:
                case StorageType.Double:
                    error = $"'{value}' is not a valid {parameter.StorageType} value for '{parameter.Definition.Name}'.";
                    return false;
                default:
                    error = $"StorageType.{parameter.StorageType} is not supported for '{parameter.Definition.Name}'.";
                    return false;
            }
        } catch (Exception ex) {
            error = ex.Message;
            return false;
        }
    }

    public static string? AsInvariantString(this Parameter parameter) {
        if (!parameter.HasValue)
            return null;

        return parameter.StorageType switch {
            StorageType.String => parameter.AsString(),
            StorageType.Integer => parameter.AsInteger().ToString(CultureInfo.InvariantCulture),
            StorageType.Double => parameter.AsDouble().ToString(CultureInfo.InvariantCulture),
            StorageType.ElementId => parameter.AsElementId().Value().ToString(CultureInfo.InvariantCulture),
            _ => null
        };
    }

    private static bool TryParseInt(string? value, out int result) =>
        int.TryParse(value, NumberStyles.Integer, CultureInfo.InvariantCulture, out result);

    private static bool TryParseDouble(Parameter parameter, string? value, out double result) {
        result = 0;
        if (string.IsNullOrWhiteSpace(value))
            return false;

        var dataType = parameter.Definition.GetDataType();
        if (UnitUtils.IsMeasurableSpec(dataType) &&
            UnitValueResolver.TryParse(parameter.Element.Document.GetUnits(), dataType, value, out result))
            return true;

        return double.TryParse(value, NumberStyles.Float, CultureInfo.InvariantCulture, out result);
    }
}
