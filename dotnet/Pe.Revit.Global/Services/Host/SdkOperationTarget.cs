using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Families;

namespace Pe.Revit.Global.Services.Host;

internal sealed record SdkOperationTarget(string Key, DocumentOpenFence Fence) {
    internal long? ChangeRevision { get; init; }

    /// <summary>The reviewed SDK basis source, checked with <see cref="ChangeRevision" />.</summary>
    internal string? Source { get; init; }

    internal static SdkOperationTarget? Parse(string? json, bool required) {
        if (json is null) {
            if (!required) return null;
            throw ProductOpDispatcher.DocumentActRefused("stale-fence",
                "This operation requires a document target: pass --doc <openId>.");
        }
        try {
            if (JObject.Parse(json, new JsonLoadSettings { DuplicatePropertyNameHandling = DuplicatePropertyNameHandling.Error })
                    is { } target &&
                ReadId(target["key"]) is { } key && target["fence"] is JObject fence &&
                ReadId(fence["incarnationId"]) is { } incarnationId && ReadId(fence["openId"]) is { } openId &&
                fence["keyEpoch"] is { Type: JTokenType.Integer } epoch &&
                int.TryParse(epoch.ToString(Formatting.None), out var keyEpoch) && keyEpoch >= 0)
            {
                var act = new SdkOperationTarget(key, new(incarnationId, openId, keyEpoch));
                if (target["changeRevision"] is not { } revision) return act;
                var source = target["source"];
                if (revision.Type == JTokenType.Integer && long.TryParse(revision.ToString(), out var value) && value >= 0
                    && (source is null || ReadId(source) is not null))
                    return act with { ChangeRevision = value, Source = ReadId(source) };
            }
        } catch (JsonException) {
            // A malformed target has no usable execution fence.
        }
        throw ProductOpDispatcher.DocumentActRefused("stale-fence");
    }

    internal void RequireMatch(TemporaryDocumentRef? expected) {
        if (expected is null || this.Key != expected.Key || this.Fence != expected.Fence)
            throw ProductOpDispatcher.DocumentActRefused("stale-fence");
    }

    private static string? ReadId(JToken? token) =>
        token is { Type: JTokenType.String } && (string?)token is { } value && !string.IsNullOrWhiteSpace(value)
            ? value : null;
}
