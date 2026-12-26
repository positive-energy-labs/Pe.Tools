using Pe.Revit.Loader.Documents;
using Pe.Shared.RevitData;
using System.Globalization;

namespace Pe.Revit.DocumentData.Parameters;

public static class ParameterTargets {
    public static ParameterTarget Read(Element source, Parameter parameter, string? fallbackName = null) {
        var spec = parameter.Definition?.GetDataType();
        var reason = Locked(source, parameter)
            ? $"Element {source.Id.Value()} is in group {source.GroupId.Value()} and '{parameter.Definition?.Name}' cannot vary between groups."
            : parameter.IsReadOnly ? $"Parameter '{parameter.Definition?.Name}' is read-only on element {source.Id.Value()}." : null;
        return new(source.Id.Value(), source.UniqueId, parameter.Id.Value(),
            SafeName(parameter) ?? fallbackName,
            StorageOf(parameter.StorageType), reason != null, parameter.HasValue, RawValue(parameter),
            ReviewLabel(source), source is ElementType ? "type" : "instance",
            parameter.HasValue
                ? parameter.StorageType == StorageType.String ? parameter.AsString() : parameter.AsValueString() ?? RawValue(parameter)
                : "unset",
            ParameterIdentityFactory.FromParameter(parameter), spec?.TypeId,
            MeasuredUnitReader.Read(source.Document.GetUnits(), spec), reason,
            PeDocumentIdentity.TryGetKey(source.Document, out var key) ? key.Value : null);
    }

    internal static bool Locked(Element source, Parameter parameter) =>
        source.GroupId != ElementId.InvalidElementId &&
        parameter.Definition is InternalDefinition { VariesAcrossGroups: false } definition &&
        (definition.BuiltInParameter == BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS ||
            definition.BuiltInParameter == BuiltInParameter.INVALID && source.Document.ParameterBindings.Contains(definition)) &&
        source.Document.GetElement(source.GroupId) is Group group && group.GroupType.Groups.Size > 1;

    private static string ReviewLabel(Element source) {
        string? Text(Parameter? p) => p is { HasValue: true, StorageType: StorageType.String } ? p.AsString() : null;
        var mark = Text(source.get_Parameter(BuiltInParameter.ALL_MODEL_MARK));
        if (string.IsNullOrWhiteSpace(mark)) mark = Text(source.get_Parameter(BuiltInParameter.ALL_MODEL_TYPE_MARK));
        return !string.IsNullOrWhiteSpace(mark) ? mark! : source is FamilyInstance family
            ? $"{family.Symbol.FamilyName} {family.Symbol.Name}"
            : $"{source.Category?.Name ?? "Element"} {source.Name}";
    }

    internal static RequestedParameterStorageType StorageOf(StorageType storageType) =>
        storageType switch {
            StorageType.String => RequestedParameterStorageType.String,
            StorageType.Integer => RequestedParameterStorageType.Integer,
            StorageType.Double => RequestedParameterStorageType.Double,
            StorageType.ElementId => RequestedParameterStorageType.ElementId,
            _ => RequestedParameterStorageType.None
        };

    private static string? RawValue(Parameter parameter) =>
        parameter.StorageType switch {
            StorageType.String => parameter.AsString(),
            StorageType.Integer => parameter.AsInteger().ToString(CultureInfo.InvariantCulture),
            StorageType.Double => parameter.AsDouble().ToString("G17", CultureInfo.InvariantCulture),
            StorageType.ElementId => parameter.AsElementId()?.Value().ToString(CultureInfo.InvariantCulture),
            _ => null
        };

    private static string? SafeName(Parameter parameter) {
        try { return parameter.Definition?.Name; } catch { return null; }
    }
}
