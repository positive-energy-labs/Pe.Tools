#:project ../../../../dotnet/Pe.Shared.HostContracts/Pe.Shared.HostContracts.csproj
#:project ../../../../dotnet/Pe.ContractSchemas/Pe.ContractSchemas.csproj
#:property PublishAot=false

using Newtonsoft.Json;
using Newtonsoft.Json.Converters;
using Newtonsoft.Json.Serialization;
using NJsonSchema;
using NJsonSchema.Generation;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.HostContracts.Run;
using Pe.Shared.HostContracts;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Ducts;
using Pe.Shared.RevitData.Space;
using Pe.Shared.StorageRuntime.Capabilities;
using System.Reflection;

var types = new[] { typeof(NoRequest).Assembly, typeof(DuctPeer).Assembly, typeof(ParameterValueApplyBounds).Assembly, typeof(SpaceReplayQuestion).Assembly, typeof(Cancellation).Assembly }
    .SelectMany(a => a.GetExportedTypes()).ToLookup(t => t.Name);
var requests = Console.ReadLine()!.Split(' ').ToHashSet();
var responses = Console.ReadLine()!.Split(' ').ToHashSet();
ContractSchemaSettings Settings(bool request) => new() {
    DefaultReferenceTypeNullHandling = ReferenceTypeNullHandling.NotNull,
    SchemaProcessors = { new WireProperties(request) },
    SerializerSettings = new JsonSerializerSettings {
        NullValueHandling = NullValueHandling.Ignore,
        ContractResolver = new DefaultContractResolver { NamingStrategy = new CamelCaseNamingStrategy() },
        Converters = [new StringEnumConverter()]
    }
};
var requestSettings = Settings(true);
var responseSettings = Settings(false);
var dtos = requests.Union(responses).ToDictionary(name => name, name =>
    new JsonSchemaGenerator(requests.Contains(name) ? requestSettings : responseSettings)
        .Generate(types[name].Single()).ToJson().Replace("\r\n", "\n"));
var constants = new[] { typeof(ScriptPodMemberBounds), typeof(ParameterValueApplyBounds) }.ToDictionary(t => t.Name,
    t => t.GetFields(BindingFlags.Public | BindingFlags.Static).Where(f => f.IsLiteral).ToDictionary(f => f.Name, f => f.GetRawConstantValue()));
Console.WriteLine(JsonConvert.SerializeObject(new { dtos, constants }));

public record Cancellation(string RequestId);
public record CancellationResult(bool Cancelled, string RequestId, string Message);

sealed class WireProperties(bool request) : ISchemaProcessor {
    public void Process(SchemaProcessorContext context) {
        var type = context.ContextualType.Type;
        var schema = context.Schema;
        if (type == typeof(DuctPeer)) {
            var target = context.Generator.Generate(typeof(DuctRef), context.Resolver);
            schema.Properties.Clear();
            schema.RequiredProperties.Clear();
            schema.Type = JsonObjectType.None;
            schema.AllowAdditionalProperties = true;
            foreach (var targeted in new[] { false, true }) {
                var branch = new JsonSchema { Type = JsonObjectType.Object, AllowAdditionalProperties = false };
                var kind = new JsonSchemaProperty { Type = JsonObjectType.String };
                kind.Enumeration.Add(targeted ? "element" : "vacant");
                kind.Enumeration.Add(targeted ? "excluded" : "unresolved");
                branch.Properties["kind"] = kind;
                branch.Properties["target"] = targeted ? new() { Reference = target } : new() { Type = JsonObjectType.Null };
                branch.RequiredProperties.Add("kind");
                if (targeted) branch.RequiredProperties.Add("target");
                schema.OneOf.Add(branch);
            }
            return;
        }
        var ctor = type.GetConstructors().OrderByDescending(c => c.GetParameters().Length).FirstOrDefault()?.GetParameters() ?? [];
        foreach (var (name, field) in schema.Properties) {
            var property = type.GetProperties().FirstOrDefault(p => string.Equals(p.GetCustomAttribute<JsonPropertyAttribute>()?.PropertyName ?? p.Name, name, StringComparison.OrdinalIgnoreCase));
            if (property?.GetCustomAttribute<FieldOptionsAttribute>() is { } options)
                (field.ExtensionData ??= new Dictionary<string, object?>())["x-options"] = SettingsValueDomainDescriptors.Get(options.SourceKey).ToOptionsPayload();
            if (field.IsNullable(SchemaType.JsonSchema)) continue;
            if (property?.GetCustomAttribute<JsonPropertyAttribute>()?.Required == Required.AllowNull) {
                if (field.Reference is { } reference) {
                    field.Reference = null;
                    field.OneOf.Add(new JsonSchema { Reference = reference });
                }
                if (field.OneOf.Count > 0) field.OneOf.Add(new JsonSchema { Type = JsonObjectType.Null });
                else field.Type |= JsonObjectType.Null;
            } else if (!request || ctor.Any(p => !p.HasDefaultValue && name.Equals(p.Name, StringComparison.OrdinalIgnoreCase)))
                field.IsRequired = true;
        }
    }
}
