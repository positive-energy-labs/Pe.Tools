using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace Pe.Revit.Global.Services.Host;

internal sealed record OpInvocationMetadata(
    string? Via,
    long? ChangeRevision,
    string? Source,
    string? Key) {
    internal static readonly OpInvocationMetadata Empty = new(null, null, null, null);

    internal static OpInvocationMetadata Parse(string? metadataJson) {
        if (string.IsNullOrWhiteSpace(metadataJson)) return Empty;
        try {
            if (JToken.Parse(metadataJson!) is not JObject obj) return Empty;
            var via = ReadString(obj["via"]);
            long? changeRevision = obj["changeRevision"] is JValue { Type: JTokenType.Integer } revVal && revVal.Value<long>() is var r && r >= 0
                ? r
                : null;
            return new OpInvocationMetadata(via, changeRevision, ReadString(obj["source"]), ReadString(obj["key"]));
        } catch (JsonException) {
            return Empty;
        }
    }

    private static string? ReadString(JToken? node) =>
        node is JValue { Type: JTokenType.String, Value: string s } && !string.IsNullOrWhiteSpace(s) ? s : null;
}
