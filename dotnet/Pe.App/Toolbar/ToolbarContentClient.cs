using Pe.App.Host;
using System.IO;
using System.Net.Http;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;

namespace Pe.App.Toolbar;

[JsonSourceGenerationOptions(PropertyNameCaseInsensitive = true)]
[JsonSerializable(typeof(RibbonRead))]
internal sealed partial class ToolbarContentJsonContext : JsonSerializerContext;

internal sealed record RibbonTierRead(string Tier, string? Key, string? Href, string? Refusal, string? Sha256);
internal sealed record RibbonRead(string ProjectHome, string? ProjectFolder, string? ProjectSettingsHomeId, RibbonTierRead[] Tiers, string[]? Eligible) {
    internal Uri Host { get; init; } = null!;
}

internal static class ToolbarContentClient {
    internal static async Task<RibbonRead> ReadAsync(CapabilityTarget target, CancellationToken ct, JsonObject? picker = null) {
        var host = await CapabilityCatalogClient.ResolveHostAsync(ct).ConfigureAwait(false);
        using var request = Post(host, "/call", target, new JsonObject {
            ["key"] = "toolbar.ribbon.read",
            ["request"] = picker is null ? new JsonObject() : new JsonObject { ["picker"] = picker.DeepClone() }
        });
        if (target.ToWire()["fence"] is { } fence)
            request.Headers.Add("x-pe-document-fence", Uri.EscapeDataString(fence.ToJsonString()));
        var data = await CapabilityCatalogClient.SendAsync(request, ct).ConfigureAwait(false);
        return (JsonSerializer.Deserialize(data.ToJsonString(), ToolbarContentJsonContext.Default.RibbonRead)
                ?? throw new InvalidDataException("The host did not return toolbar tiers."))
            with { Host = host };
    }

    internal static async Task<string?> ApplyAsync(string key, CapabilityTarget target, JsonObject input, CancellationToken lifetime) {
        var id = Guid.NewGuid().ToString();
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(lifetime);
        timeout.CancelAfter(TimeSpan.FromMinutes(2));
        var ct = timeout.Token;
        var host = await CapabilityCatalogClient.ResolveHostAsync(ct).ConfigureAwait(false);
        using var request = Post(host, "/actions", target, new JsonObject {
            ["id"] = id,
            ["key"] = key,
            ["target"] = target.DocumentKey is null ? new JsonObject { ["kind"] = "host" } : target.ToWire(),
            ["input"] = input.DeepClone()
        });
        try {
            var receipt = await CapabilityCatalogClient.SendAsync(request, ct).ConfigureAwait(false);
            while (receipt["id"]?.GetValue<string>() == id && receipt["state"]?.GetValue<string>() == "running") {
                using var read = CapabilityCatalogClient.Request(HttpMethod.Get, new(host, $"/actions?id={id}&wait=30000"), target);
                var rows = await CapabilityCatalogClient.SendJsonAsync(read, ct).ConfigureAwait(false) as JsonArray
                    ?? throw new InvalidDataException("The host did not return an action receipt array.");
                receipt = rows.FirstOrDefault() as JsonObject
                    ?? throw new InvalidDataException("The host did not return the action receipt.");
            }
            if (receipt["id"]?.GetValue<string>() != id) throw new InvalidDataException("The host returned a different action receipt.");
            var state = receipt["state"]?.GetValue<string>();
            var reason = receipt["error"]?.GetValue<string>() ?? receipt["refusal"]?["reason"]?.GetValue<string>();
            return state switch {
                "succeeded" => null,
                "incomplete" => $"Incomplete: {reason ?? "The action only partially completed."}",
                _ => reason ?? $"Action {id} settled as {state}."
            };
        } catch (Exception error) when (!lifetime.IsCancellationRequested &&
                                       error is HttpRequestException or OperationCanceledException or JsonException or InvalidDataException) {
            return $"The host did not confirm action {id}. Check its receipt before retrying.";
        }
    }

    private static HttpRequestMessage Post(Uri host, string path, CapabilityTarget target, JsonObject body) {
        var request = CapabilityCatalogClient.Request(HttpMethod.Post, new(host, path), target);
        request.Content = new StringContent(body.ToJsonString(), Encoding.UTF8, "application/json");
        return request;
    }
}
