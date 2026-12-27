#if NET8_0_OR_GREATER
using Newtonsoft.Json.Linq;
using System.Text.Json;
using System.Text.Json.Serialization;
#else
using Newtonsoft.Json;
using Newtonsoft.Json.Converters;
using Newtonsoft.Json.Serialization;
#endif

namespace Pe.Revit.Json;

public static class CollectibleJson {
#if NET8_0_OR_GREATER
    public static readonly JsonSerializerOptions Default = new() { PropertyNameCaseInsensitive = true };
    public static readonly JsonSerializerOptions Indented = new() { WriteIndented = true };
    public static readonly JsonSerializerOptions CamelCaseIndented = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase, PropertyNameCaseInsensitive = true, WriteIndented = true };
    public static readonly JsonSerializerOptions CamelCaseStrict = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase, DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull, UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow };
    public static readonly JsonSerializerOptions NamedFloats = new() { NumberHandling = JsonNumberHandling.AllowNamedFloatingPointLiterals };
    public static readonly JsonSerializerOptions Takeoff = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase, PropertyNameCaseInsensitive = true, IncludeFields = true, NumberHandling = JsonNumberHandling.AllowNamedFloatingPointLiterals };
    public static readonly JsonSerializerOptions Trace = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase, PropertyNameCaseInsensitive = true, IncludeFields = true, Converters = { new JsonStringEnumConverter() } };
    public static readonly JsonSerializerOptions Wire = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase, DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull, Converters = { new JsonStringEnumConverter(), new JTokenWriteConverter() } };

    public static string Serialize<T>(T value, JsonSerializerOptions? options = null) => JsonSerializer.Serialize(value, options ?? Default);
    public static string Serialize(object value, Type type, JsonSerializerOptions? options = null) => JsonSerializer.Serialize(value, type, options ?? Default);
    public static T? Deserialize<T>(string json, JsonSerializerOptions? options = null) => JsonSerializer.Deserialize<T>(json, options ?? Default);
    public static bool IsJsonException(Exception ex) => ex is JsonException or Newtonsoft.Json.JsonException;

    private sealed class JTokenWriteConverter : JsonConverter<JToken> {
        public override bool CanConvert(Type typeToConvert) => typeof(JToken).IsAssignableFrom(typeToConvert);
        public override JToken Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options) {
            using var doc = JsonDocument.ParseValue(ref reader);
            return JToken.Parse(doc.RootElement.GetRawText());
        }
        public override void Write(Utf8JsonWriter writer, JToken value, JsonSerializerOptions options) {
            using var doc = JsonDocument.Parse(value.ToString(Newtonsoft.Json.Formatting.None));
            doc.RootElement.WriteTo(writer);
        }
    }
#else
    private static readonly CamelCasePropertyNamesContractResolver CamelResolver = new();
    private static readonly DefaultContractResolver WireCamelResolver = new() { NamingStrategy = new CamelCaseNamingStrategy { ProcessDictionaryKeys = false, OverrideSpecifiedNames = false } };

    public static readonly JsonSerializerSettings Default = new();
    public static readonly JsonSerializerSettings Indented = new() { Formatting = Formatting.Indented };
    public static readonly JsonSerializerSettings CamelCaseIndented = new() { ContractResolver = CamelResolver, Formatting = Formatting.Indented };
    public static readonly JsonSerializerSettings CamelCaseStrict = new() { ContractResolver = CamelResolver, NullValueHandling = NullValueHandling.Ignore, MissingMemberHandling = MissingMemberHandling.Error };
    public static readonly JsonSerializerSettings NamedFloats = new() { FloatFormatHandling = FloatFormatHandling.String };
    public static readonly JsonSerializerSettings Takeoff = new() { ContractResolver = WireCamelResolver, FloatFormatHandling = FloatFormatHandling.String };
    public static readonly JsonSerializerSettings Trace = new() { ContractResolver = CamelResolver, Converters = [new StringEnumConverter()] };

    public static string Serialize<T>(T value, JsonSerializerSettings? settings = null) => JsonConvert.SerializeObject(value, settings ?? Default);
    public static string Serialize(object value, Type type, JsonSerializerSettings? settings = null) => JsonConvert.SerializeObject(value, type, settings ?? Default);
    public static T? Deserialize<T>(string json, JsonSerializerSettings? settings = null) => JsonConvert.DeserializeObject<T>(json, settings ?? Default);
    public static bool IsJsonException(Exception ex) => ex is JsonException;
#endif
}
