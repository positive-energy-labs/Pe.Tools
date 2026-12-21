using Newtonsoft.Json;
using Newtonsoft.Json.Converters;
using Newtonsoft.Json.Linq;
using Newtonsoft.Json.Serialization;

namespace Pe.Shared.StorageRuntime.Capabilities;

public enum SettingsOptionsMode {
    Suggestion,
    Constraint
}

public enum SettingsOptionsDependencyScope {
    Sibling,
    Context
}

public sealed record SettingsOptionsDependency(
    string Key,
    SettingsOptionsDependencyScope Scope
);

public sealed record SettingsValueDomainDescriptor(
    string Key,
    SettingsOptionsMode Mode,
    bool AllowsCustomValue,
    IReadOnlyList<SettingsOptionsDependency> DependsOn,
    SettingsRuntimeMode RequiredRuntimeMode
) {
    private static readonly JsonSerializer Serializer = JsonSerializer.CreateDefault(new JsonSerializerSettings {
        ContractResolver = new CamelCasePropertyNamesContractResolver(),
        Converters = [new StringEnumConverter()]
    });

    public JObject ToOptionsPayload() => JObject.FromObject(this, Serializer);
}
