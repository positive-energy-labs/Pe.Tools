using Newtonsoft.Json;
using Newtonsoft.Json.Converters;
using Newtonsoft.Json.Serialization;
using NJsonSchema;
using NJsonSchema.Generation;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Ducts;
using Pe.Shared.StorageRuntime.Capabilities;
using System.Collections.Concurrent;
using System.Reflection;

namespace Pe.Shared.HostContracts.Operations;

public static class BridgeOpSchemaGenerator {
    private static readonly ConcurrentDictionary<(Type, bool), string> SchemaJsonByType = new();

    private static readonly ContractSchemaSettings GeneratorSettings = new() {
        DefaultReferenceTypeNullHandling = ReferenceTypeNullHandling.NotNull,
        SchemaProcessors = { new ExplicitNullability(), new DuctPeerDiscriminatedSchema() },
        SerializerSettings = new JsonSerializerSettings {
            NullValueHandling = NullValueHandling.Ignore,
            ContractResolver = new DefaultContractResolver {
                NamingStrategy = new CamelCaseNamingStrategy {
                    ProcessDictionaryKeys = false,
                    OverrideSpecifiedNames = false
                }
            },
            Converters = [new StringEnumConverter()]
        }
    };

    private sealed class ExplicitNullability : ISchemaProcessor {
        public void Process(SchemaProcessorContext context) {
            foreach (var pair in context.Schema.Properties) {
                var property = FindClrProperty(context.ContextualType.Type, pair.Key);
                if (property?.GetCustomAttribute<JsonPropertyAttribute>()?.Required != Required.AllowNull || IsNullable(pair.Value))
                    continue;
                var schema = pair.Value;
                if (schema.Type == JsonObjectType.None && schema.Reference is null && schema.OneOf.Count == 0)
                    continue;
                if (schema.Reference is { } reference) {
                    schema.Reference = null;
                    schema.OneOf.Add(new JsonSchema { Reference = reference });
                }
                if (schema.OneOf.Count > 0)
                    schema.OneOf.Add(new JsonSchema { Type = JsonObjectType.Null });
                else
                    schema.Type |= JsonObjectType.Null;
            }
        }
    }

    private sealed class DuctPeerDiscriminatedSchema : ISchemaProcessor {
        public void Process(SchemaProcessorContext context) {
            if (context.ContextualType.Type != typeof(DuctPeer))
                return;
            var ductRefSchema = context.Generator.Generate(typeof(DuctRef), context.Resolver);
            var schema = context.Schema;
            schema.Properties.Clear();
            schema.RequiredProperties.Clear();
            schema.Type = JsonObjectType.None;
            schema.AllowAdditionalProperties = true;
            schema.OneOf.Clear();

            var targetless = new JsonSchema {
                Type = JsonObjectType.Object,
                AllowAdditionalProperties = false
            };
            var targetlessKind = new JsonSchemaProperty { Type = JsonObjectType.String };
            targetlessKind.Enumeration.Add("vacant");
            targetlessKind.Enumeration.Add("unresolved");
            targetless.Properties["kind"] = targetlessKind;
            targetless.Properties["target"] = new JsonSchemaProperty { Type = JsonObjectType.Null };
            targetless.RequiredProperties.Add("kind");

            var targeted = new JsonSchema {
                Type = JsonObjectType.Object,
                AllowAdditionalProperties = false
            };
            var targetedKind = new JsonSchemaProperty { Type = JsonObjectType.String };
            targetedKind.Enumeration.Add("element");
            targetedKind.Enumeration.Add("excluded");
            targeted.Properties["kind"] = targetedKind;
            targeted.Properties["target"] = new JsonSchemaProperty { Reference = ductRefSchema };
            targeted.RequiredProperties.Add("kind");
            targeted.RequiredProperties.Add("target");

            schema.OneOf.Add(targetless);
            schema.OneOf.Add(targeted);
        }
    }

    public static string GetRequestSchemaJson(Type type) =>
        SchemaJsonByType.GetOrAdd(
            (type, false),
            static key => {
                var (schema, resolver) = GenerateSchema(key.Item1);
                MarkRequiredRequestProperties(key.Item1, schema, resolver, []);
                return SerializeSchema(schema);
            }
        );

    public static string GetResponseSchemaJson(Type type) =>
        SchemaJsonByType.GetOrAdd(
            (type, true),
            static key => {
                var (schema, _) = GenerateSchema(key.Item1);
                MarkNonNullablePropertiesRequired(schema, []);
                return SerializeSchema(schema);
            }
        );

    private static string SerializeSchema(JsonSchema schema) => schema.ToJson().Replace("\r\n", "\n");

    private static (JsonSchema Schema, JsonSchemaResolver Resolver) GenerateSchema(Type type) {
        var schema = new JsonSchema();
        var resolver = new JsonSchemaResolver(schema, GeneratorSettings);
        new JsonSchemaGenerator(GeneratorSettings).Generate(schema, type, resolver);
        return (schema, resolver);
    }

    private static void MarkRequiredRequestProperties(
        Type type,
        JsonSchema schema,
        JsonSchemaResolver resolver,
        HashSet<Type> visited
    ) {
        if (!visited.Add(type))
            return;

        var objectSchema = schema.ActualSchema;
        var constructorParameters = LargestConstructorParameters(type);
        foreach (var pair in objectSchema.ActualProperties) {
            if (!IsNullable(pair.Value) &&
                constructorParameters.TryGetValue(pair.Key, out var parameter) &&
                !parameter.HasDefaultValue &&
                !objectSchema.RequiredProperties.Contains(pair.Key))
                objectSchema.RequiredProperties.Add(pair.Key);

            var clrProperty = FindClrProperty(type, pair.Key);
            if (clrProperty == null)
                continue;
            ApplyFieldOptions(clrProperty, pair.Value);
            foreach (var nested in CandidateObjectTypes(clrProperty.PropertyType, []))
                if (resolver.HasSchema(nested, false))
                    MarkRequiredRequestProperties(nested, resolver.GetSchema(nested, false), resolver, visited);
        }
    }

    private static void ApplyFieldOptions(PropertyInfo property, JsonSchemaProperty schema) {
        var attribute = property.GetCustomAttribute<FieldOptionsAttribute>();
        if (attribute == null)
            return;
        schema.ExtensionData ??= new Dictionary<string, object?>();
        schema.ExtensionData["x-options"] = SettingsValueDomainDescriptors.Get(attribute.SourceKey).ToOptionsPayload();
    }

    private static Dictionary<string, ParameterInfo> LargestConstructorParameters(Type type) {
        var constructor = type
            .GetConstructors()
            .OrderByDescending(candidate => candidate.GetParameters().Length)
            .FirstOrDefault();
        var parameters = new Dictionary<string, ParameterInfo>(StringComparer.OrdinalIgnoreCase);
        foreach (var parameter in constructor?.GetParameters() ?? [])
            if (parameter.Name != null)
                parameters[parameter.Name] = parameter;
        return parameters;
    }

    private static PropertyInfo? FindClrProperty(Type type, string jsonName) =>
        type.GetProperties(BindingFlags.Public | BindingFlags.Instance)
            .FirstOrDefault(property => string.Equals(property.GetCustomAttribute<JsonPropertyAttribute>()?.PropertyName ?? property.Name,
                jsonName, StringComparison.OrdinalIgnoreCase));

    private static IEnumerable<Type> CandidateObjectTypes(Type type, HashSet<Type> seen) {
        type = Nullable.GetUnderlyingType(type) ?? type;
        if (!seen.Add(type) || type == typeof(string) || type.IsPrimitive || type.IsEnum)
            yield break;
        if (type.IsArray) {
            foreach (var nested in CandidateObjectTypes(type.GetElementType()!, seen))
                yield return nested;
            yield break;
        }

        if (type.IsGenericType) {
            foreach (var argument in type.GetGenericArguments())
            foreach (var nested in CandidateObjectTypes(argument, seen))
                yield return nested;
            yield break;
        }

        yield return type;
    }

    private static void MarkNonNullablePropertiesRequired(JsonSchema schema, HashSet<JsonSchema> visited) {
        if (!visited.Add(schema))
            return;

        foreach (var definition in schema.Definitions.Values)
            MarkNonNullablePropertiesRequired(definition, visited);

        var objectSchema = schema.ActualSchema;
        if (visited.Add(objectSchema))
            MarkNonNullablePropertiesRequired(objectSchema, visited);

        foreach (var pair in objectSchema.ActualProperties) {
            if (!IsNullable(pair.Value) && !objectSchema.RequiredProperties.Contains(pair.Key))
                objectSchema.RequiredProperties.Add(pair.Key);
            MarkNonNullablePropertiesRequired(pair.Value, visited);
        }

        if (schema.Item != null)
            MarkNonNullablePropertiesRequired(schema.Item, visited);
        if (schema.AdditionalPropertiesSchema != null)
            MarkNonNullablePropertiesRequired(schema.AdditionalPropertiesSchema, visited);
    }

    private static bool IsNullable(JsonSchemaProperty property) {
        if (property.Type.HasFlag(JsonObjectType.Null))
            return true;
        return property.OneOf.Any(branch => branch.Type == JsonObjectType.Null);
    }
}
