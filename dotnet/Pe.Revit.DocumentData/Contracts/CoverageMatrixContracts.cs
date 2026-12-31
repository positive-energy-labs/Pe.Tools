using Newtonsoft.Json;
using Newtonsoft.Json.Converters;

namespace Pe.Shared.RevitData;

[JsonConverter(typeof(StringEnumConverter))]
public enum RevitElementScope {
    All,
    ActiveViewVisible,
    ViewReferences,
    CurrentSelection,
    ExplicitHandles
}

[JsonConverter(typeof(StringEnumConverter))]
public enum RevitParameterLookupPreference {
    InstanceThenType,
    InstanceOnly,
    TypeOnly
}

public record RevitElementHandle(
    long ElementId,
    string UniqueId,
    string DisplayName,
    string? CategoryName,
    string? FamilyName,
    string? TypeName
);
