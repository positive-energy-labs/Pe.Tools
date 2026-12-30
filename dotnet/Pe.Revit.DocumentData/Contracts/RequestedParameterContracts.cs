using System.ComponentModel;
using Newtonsoft.Json;
using Newtonsoft.Json.Converters;

namespace Pe.Shared.RevitData;

[JsonConverter(typeof(StringEnumConverter))]
public enum ElementIdentitySource {
    None,
    RequestedParameter,
    Mark
}

public record RequestedParameterQuery {
    public List<ParameterReference> Parameters { get; init; } = [];
}

[JsonConverter(typeof(StringEnumConverter))]
public enum RequestedParameterValueSource {
    None,
    Instance,
    Type
}

[Description(
    "A requested parameter read plus its write surface (all write-surface fields null when the\n" +
    "parameter was not found):\n" +
    "ParameterId — raw parameter handle (Parameter.Id) usable as the write target for\n" +
    "parameter-apply operations; type-ness of the resolved value is already carried by Source\n" +
    "(Instance vs Type).\n" +
    "RawValue — invariant raw value: String as-is, Integer invariant, Double G17 in internal\n" +
    "units, ElementId as long.\n" +
    "IsReadOnly — from Parameter.IsReadOnly ONLY; deliberately not derived from\n" +
    "Parameter.UserModifiable, which reports false for writable built-ins (Mark, Type Comments)\n" +
    "whose Set() succeeds — proven in ScheduleCellBindingProofTests.\n            ")]
public record RequestedElementParameterValue(
    ParameterDefinitionDescriptor Definition,
    bool Found,
    bool IsBlank,
    string? Value,
    string? DisplayValue,
    RequestedParameterStorageType StorageType,
    RequestedParameterValueSource Source,
    long? ParameterId = null,
    string? RawValue = null,
    bool? IsReadOnly = null
) {
    public string Name => this.Definition.Identity.Name;
    public ParameterIdentity Identity => this.Definition.Identity;
}
