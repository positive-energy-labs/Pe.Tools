using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Families;
using System.Text.Json;
using System.Text.Json.Nodes;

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
            if (JsonNode.Parse(metadataJson!) is not JsonObject obj) return Empty;
            var via = ReadString(obj["via"]);
            long? changeRevision = obj["changeRevision"] is JsonValue revVal && revVal.TryGetValue<long>(out var r) && r >= 0
                ? r
                : null;
            var source = ReadString(obj["source"]);
            var key = ReadString(obj["key"]);
            return new OpInvocationMetadata(via, changeRevision, source, key);
        } catch (JsonException) {
            return Empty;
        }
    }

    private static string? ReadString(JsonNode? node) =>
        node is JsonValue v && v.TryGetValue<string>(out var s) && !string.IsNullOrWhiteSpace(s) ? s : null;
}

internal sealed record SdkOperationTarget(string Key, DocumentOpenFence Fence) {
    internal long? ChangeRevision { get; init; }
    internal string? Source { get; init; }

    internal void RequireMatch(TemporaryDocumentRef? expected) {
        if (expected is null || this.Key != expected.Key || this.Fence != expected.Fence)
            throw ProductOpDispatcher.DocumentActRefused("stale-fence");
    }
}
