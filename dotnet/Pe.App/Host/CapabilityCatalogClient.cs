using Autodesk.Revit.UI;
using Pe.App.Shell;
using Pe.Revit.Public.Db;
using Pe.Shared.HostContracts.Transport;
using Pe.Shared.RevitData;
using System.Globalization;
using System.Net.Http;
#if NET8_0_OR_GREATER
using System.IO;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
#endif

namespace Pe.App.Host;

#if NET8_0_OR_GREATER
[JsonSourceGenerationOptions(PropertyNameCaseInsensitive = true)]
[JsonSerializable(typeof(List<CapabilityCatalogRow>))]
internal sealed partial class CapabilityCatalogJsonContext : JsonSerializerContext;
#endif

internal sealed record CapabilityTarget(string? Session, string? DocumentKey, DocumentOpenFence? Fence) {
    internal static CapabilityTarget Capture(UIApplication uiapp) {
        var session = PeAppShell.ConnectedSessionId;
        if (uiapp.ActiveUIDocument?.Document is not { } doc) return new(session, null, null);
        var basis = PeAppShell.Documents?.CaptureBasis(doc)
            ?? DocumentTracker.CaptureBasisOrUntracked(PeAppShell.Documents, doc);
        var keyEpoch = PeAppShell.ResolveDocumentKeyEpoch(
            basis.OpenIncarnationId,
            basis.OpenSequence,
            basis.DocumentKeyId);
        return new(
            session,
            basis.DocumentKeyId,
            new DocumentOpenFence(
                basis.OpenIncarnationId,
                basis.OpenSequence.ToString(CultureInfo.InvariantCulture),
                keyEpoch));
    }

    internal string RequireSession() => this.Session ??
        throw new InvalidOperationException("Waiting for the host to connect and identify this Revit target.");

#if NET8_0_OR_GREATER
    internal JsonObject ToWire() {
        var session = this.RequireSession();
        if (this.DocumentKey is { } key && this.Fence is { } fence) {
            return new JsonObject {
                ["kind"] = "document",
                ["key"] = key,
                ["session"] = session,
                ["fence"] = new JsonObject {
                    ["incarnationId"] = fence.IncarnationId,
                    ["openId"] = fence.OpenId,
                    ["keyEpoch"] = fence.KeyEpoch
                }
            };
        }
        return new JsonObject {
            ["kind"] = "session",
            ["session"] = session
        };
    }
#endif
}

internal sealed record CapabilityCatalogRow(string Key, string Kind, string Title);

internal static class CapabilityCatalogClient {
#if NET8_0_OR_GREATER
    private static readonly HttpClient Http = new(new HttpClientHandler { AllowAutoRedirect = false }) {
        Timeout = TimeSpan.FromMinutes(5)
    };

    internal static async Task<IReadOnlyList<CapabilityCatalogRow>> FindAsync(CapabilityTarget target, CancellationToken ct) {
        var query = $"session={Uri.EscapeDataString(target.RequireSession())}";
        if (target.DocumentKey is { } doc) query += $"&target={Uri.EscapeDataString(doc)}";
        var host = await ResolveHostAsync(ct).ConfigureAwait(false);
        using var request = Request(HttpMethod.Get, new(host, $"/pe/capabilities?{query}"), target);
        var result = await SendAsync(request, ct).ConfigureAwait(false);
        var rowsNode = result["capabilities"];
        if (rowsNode is null)
            throw new InvalidDataException("The host did not return a capability catalog.");
        return JsonSerializer.Deserialize(rowsNode.ToJsonString(), CapabilityCatalogJsonContext.Default.ListCapabilityCatalogRow)
               ?? throw new InvalidDataException("The host did not return a capability catalog.");
    }
#endif

    internal static async Task<Uri> ResolveHostAsync(CancellationToken ct) {
        ct.ThrowIfCancellationRequested();
        var host = new TaskCompletionSource<Uri>(TaskCreationOptions.RunContinuationsAsynchronously);
        using var cancel = ct.Register(() => host.TrySetCanceled(ct));
        _ = Task.Run(() => {
            if (host.Task.IsCompleted) return;
            try { host.TrySetResult(new Uri(HostEndpoint.ResolveHostBaseUrl())); }
            catch (Exception ex) { host.TrySetException(ex); }
        });
        return await host.Task.ConfigureAwait(false);
    }

    internal static HttpRequestMessage Request(HttpMethod method, Uri uri, CapabilityTarget? target = null) {
        var request = NativeHostRequest.Create(method, uri);
        if (target?.Session is { } session) request.Headers.Add("x-pe-bridge-session-id", session);
        if (target?.DocumentKey is { } key) request.Headers.Add("x-pe-document-key", Uri.EscapeDataString(key));
        return request;
    }

#if NET8_0_OR_GREATER
    internal static async Task<JsonObject> SendAsync(HttpRequestMessage request, CancellationToken ct) =>
        await SendJsonAsync(request, ct).ConfigureAwait(false) as JsonObject
        ?? throw new InvalidDataException("Expected a JSON object response from the host.");

    internal static async Task<JsonNode> SendJsonAsync(HttpRequestMessage request, CancellationToken ct) {
        using var response = await Http.SendAsync(request, ct).ConfigureAwait(false);
        var body = await response.Content.ReadAsStringAsync().ConfigureAwait(false);
        ct.ThrowIfCancellationRequested();
        if (response.IsSuccessStatusCode)
            return JsonNode.Parse(body) ?? throw new InvalidDataException("Host returned an empty JSON response.");
        throw TsHostCallException.FromProblemJson(request.RequestUri!.AbsolutePath, (int)response.StatusCode, body);
    }
#endif
}
