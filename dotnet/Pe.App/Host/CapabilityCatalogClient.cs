using Autodesk.Revit.UI;
using Newtonsoft.Json.Linq;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Global.Services.Host;
using Pe.Shared.HostContracts.Transport;
using Pe.Shared.Product;
using Pe.Shared.RevitData;
using System.IO;
using System.Net.Http;

namespace Pe.App.Host;

internal sealed record CapabilityTarget(string? Session, string? DocumentKey, DocumentOpenFence? Fence) {
    // Call on the Revit API thread. An unidentified active document must never become an unscoped request.
    internal static CapabilityTarget Capture(UIApplication uiapp) {
        var session = HostRuntime.ConnectedSessionId;
        if (uiapp.ActiveUIDocument?.Document is not { } doc) return new(session, null, null);
        return doc.TryGetOpenLifetime(out var key, out var fence)
            ? new(session, key.Value, new(fence.IncarnationId, fence.OpenId, fence.KeyEpoch))
            : new(null, null, null);
    }

    internal string RequireSession() => this.Session ??
        throw new InvalidOperationException("Waiting for the host to connect and identify this Revit target.");

    internal JObject ToWire() {
        var session = this.RequireSession();
        return this.DocumentKey is { } key && this.Fence is { } fence
            ? JObject.FromObject(new {
                kind = "document",
                key,
                session,
                fence = new { incarnationId = fence.IncarnationId, openId = fence.OpenId, keyEpoch = fence.KeyEpoch }
            })
            : JObject.FromObject(new { kind = "session", session });
    }
}

internal sealed record CapabilityCatalogRow(string Key, string Kind, string Title);

/// <summary>The native adapter to the host's capability catalog. Dispatch belongs to the host.</summary>
internal static class CapabilityCatalogClient {
    private static readonly HttpClient Http = new(new HttpClientHandler { AllowAutoRedirect = false }) {
        Timeout = TimeSpan.FromMinutes(5)
    };

    internal static async Task<IReadOnlyList<CapabilityCatalogRow>> FindAsync(CapabilityTarget target, CancellationToken ct) {
        var query = $"session={Uri.EscapeDataString(target.RequireSession())}";
        if (target.DocumentKey is { } doc) query += $"&target={Uri.EscapeDataString(doc)}";
        var host = await ResolveHostAsync(ct).ConfigureAwait(false);
        using var request = Request(HttpMethod.Get, new(host, $"/pe/capabilities?{query}"), target);
        var result = await SendAsync(request, ct).ConfigureAwait(false);
        return result["capabilities"]?.ToObject<List<CapabilityCatalogRow>>()
               ?? throw new InvalidDataException("The host did not return a capability catalog.");
    }

    internal static async Task<Uri> ResolveHostAsync(CancellationToken ct) {
        ct.ThrowIfCancellationRequested();
        var host = new TaskCompletionSource<Uri>(TaskCreationOptions.RunContinuationsAsynchronously);
        using var cancel = ct.Register(() => host.TrySetCanceled(ct));
        // Discovery performs a synchronous health check on first contact. A cancelled caller stops waiting immediately.
        _ = Task.Run(() => {
            if (host.Task.IsCompleted) return;
            try { host.TrySetResult(new Uri(HostEndpoint.ResolveHostBaseUrl())); }
            catch (Exception ex) { host.TrySetException(ex); }
        });
        return await host.Task.ConfigureAwait(false);
    }

    internal static HttpRequestMessage Request(HttpMethod method, Uri uri, CapabilityTarget? target = null) {
        var service = HostEndpoint.RuntimeServiceName;
        // Mirror hostContextTokenPath. The host mints this local operator credential beside its service receipt.
        var credential = Path.Combine(ProductRuntimeLayout.Current.State.RootPath, "service", $"{service}.context");
        string? token = null;
        try { token = File.ReadAllText(credential).Trim(); }
        catch (FileNotFoundException) { }
        catch (DirectoryNotFoundException) { }
        if (method == HttpMethod.Post && string.IsNullOrEmpty(token))
            throw new InvalidOperationException("The host has not issued its local operator credential.");

        var request = new HttpRequestMessage(method, uri);
        request.Headers.Add(HostEndpoint.RuntimeServiceHeader, service);
        if (!string.IsNullOrEmpty(token)) request.Headers.Add("x-pe-context", token);
        if (target?.Session is { } session) request.Headers.Add("x-pe-bridge-session-id", session);
        if (target?.DocumentKey is { } key) request.Headers.Add("x-pe-document-key", Uri.EscapeDataString(key));
        return request;
    }

    internal static async Task<JObject> SendAsync(HttpRequestMessage request, CancellationToken ct) =>
        (JObject)await SendJsonAsync(request, ct).ConfigureAwait(false);

    internal static async Task<JToken> SendJsonAsync(HttpRequestMessage request, CancellationToken ct) {
        using var response = await Http.SendAsync(request, ct).ConfigureAwait(false);
        // SendAsync buffers the body under ct before returning.
        var body = await response.Content.ReadAsStringAsync().ConfigureAwait(false);
        ct.ThrowIfCancellationRequested();
        if (response.IsSuccessStatusCode) return JToken.Parse(body);
        throw TsHostCallException.FromProblemJson(request.RequestUri!.AbsolutePath, (int)response.StatusCode, body);
    }
}
