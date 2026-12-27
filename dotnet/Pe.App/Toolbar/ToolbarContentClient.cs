using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.App.Host;
using Pe.Shared.HostContracts.Transport;
using System.IO;
using System.Net.Http;
using System.Text;

namespace Pe.App.Toolbar;

internal sealed record RibbonTierRead(string Tier, string? Key, string? Href, string? Refusal, string? Sha256);
internal sealed record RibbonRead(string ProjectHome, string? ProjectFolder, string? ProjectSettingsHomeId, RibbonTierRead[] Tiers, string[]? Eligible) {
    internal Uri Host { get; init; } = null!;
}

internal static class ToolbarContentClient {
    internal static async Task<RibbonRead> ReadAsync(CapabilityTarget target, CancellationToken ct, JObject? picker = null) {
        var host = await CapabilityCatalogClient.ResolveHostAsync(ct).ConfigureAwait(false);
        using var request = Post(host, "/call", target, new() {
            ["key"] = "toolbar.ribbon.read",
            ["request"] = picker is null ? new JObject() : new JObject { ["picker"] = picker }
        });
        if (target.ToWire()["fence"] is { } fence)
            request.Headers.Add("x-pe-document-fence", Uri.EscapeDataString(fence.ToString(Formatting.None)));
        var data = await CapabilityCatalogClient.SendAsync(request, ct).ConfigureAwait(false);
        return (data.ToObject<RibbonRead>() ?? throw new InvalidDataException("The host did not return toolbar tiers."))
            with { Host = host };
    }

    internal static async Task<string?> ApplyAsync(string key, CapabilityTarget target, JObject input, CancellationToken lifetime) {
        var id = Guid.NewGuid().ToString();
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(lifetime);
        timeout.CancelAfter(TimeSpan.FromMinutes(2));
        var ct = timeout.Token;
        var host = await CapabilityCatalogClient.ResolveHostAsync(ct).ConfigureAwait(false);
        using var request = Post(host, "/actions", target, new() {
            ["id"] = id,
            ["key"] = key,
            ["target"] = target.DocumentKey is null ? new JObject { ["kind"] = "host" } : target.ToWire(),
            ["input"] = input
        });
        try {
            var receipt = await CapabilityCatalogClient.SendAsync(request, ct).ConfigureAwait(false);
            while ((string?)receipt["id"] == id && (string?)receipt["state"] == "running") {
                using var read = CapabilityCatalogClient.Request(HttpMethod.Get, new(host, $"/actions?id={id}&wait=30000"), target);
                var rows = (JArray)await CapabilityCatalogClient.SendJsonAsync(read, ct).ConfigureAwait(false);
                receipt = rows.FirstOrDefault() as JObject
                    ?? throw new InvalidDataException("The host did not return the action receipt.");
            }
            if ((string?)receipt["id"] != id) throw new InvalidDataException("The host returned a different action receipt.");
            var state = (string?)receipt["state"];
            var reason = (string?)receipt["error"] ?? (string?)receipt["refusal"]?["reason"];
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

    private static HttpRequestMessage Post(Uri host, string path, CapabilityTarget target, JObject body) {
        var request = CapabilityCatalogClient.Request(HttpMethod.Post, new(host, path), target);
        request.Content = new StringContent(body.ToString(Formatting.None), Encoding.UTF8, "application/json");
        return request;
    }
}
