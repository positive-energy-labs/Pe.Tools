using System.Text.Json;

namespace Pe.Host.Tray;

internal abstract record RendererMessage {
    internal sealed record Ready : RendererMessage;
    internal sealed record Pin(bool Pinned) : RendererMessage;
    internal sealed record Hide(bool UnpinnedOnly) : RendererMessage;
    internal sealed record Open(string Url) : RendererMessage;
    internal sealed record Card(int Height) : RendererMessage;
    internal sealed record Dismiss : RendererMessage;
    internal sealed record Expand(string? Route) : RendererMessage;

    internal static RendererMessage? Parse(JsonElement body, bool notice) {
        if (body.ValueKind != JsonValueKind.Object || !body.TryGetProperty("type", out var type)
            || type.ValueKind != JsonValueKind.String) return null;

        // Counting properties alongside required names rejects extras, including duplicate keys.
        var count = body.EnumerateObject().Count();
        string? url = body.TryGetProperty("url", out var target) && target.ValueKind == JsonValueKind.String
            ? target.GetString() : null;
        return (type.GetString(), count) switch {
            ("open-window", 2) when url is { Length: > 0 } => new Open(url),
            ("chrome-ready", 1) when !notice => new Ready(),
            ("panel-pin", 2) when !notice && body.TryGetProperty("pinned", out var pinned)
                && pinned.ValueKind is JsonValueKind.True or JsonValueKind.False => new Pin(pinned.GetBoolean()),
            ("panel-hide", 2) when !notice && body.TryGetProperty("unpinnedOnly", out var only)
                && only.ValueKind is JsonValueKind.True or JsonValueKind.False => new Hide(only.GetBoolean()),
            ("notice-hide", 1) when notice => new Dismiss(),
            ("notice-panel", 1) when notice => new Expand(null),
            ("notice-panel", 2) when notice && url is { Length: > 0 } => new Expand(url),
            ("notice-card", 2) when notice && body.TryGetProperty("height", out var height)
                && height.ValueKind == JsonValueKind.Number && height.TryGetDouble(out var css)
                && css is >= 0 and <= int.MaxValue && css == Math.Truncate(css) => new Card((int)css),
            _ => null
        };
    }
}
