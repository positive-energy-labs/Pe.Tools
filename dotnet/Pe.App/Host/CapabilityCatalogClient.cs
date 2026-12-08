using Autodesk.Revit.UI;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Global.Services.Host;
using Pe.Shared.HostContracts.Transport;
using Pe.Shared.Product;
using Pe.Shared.RevitData;
using Pe.App.Toolbar;
using System.IO;
using System.Net.Http;
using System.Text;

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

internal sealed record CapabilityCatalogIcon(string? Glyph, string? Image);
internal sealed record CapabilityAvailability(string State, string? Reason);
internal sealed record CapabilitySourceStatus(string State, string? Reason);
internal sealed record CapabilityCatalog(
    IReadOnlyList<CapabilityCatalogRow> Rows, IReadOnlyDictionary<string, CapabilitySourceStatus> Sources);
internal sealed record CapabilityPackage(string Id, string Path, string Sha256);
internal sealed record CapabilityCatalogRow(string Key, string Kind, string Title, string Description,
    CapabilityCatalogIcon Icon, CapabilityAvailability? Availability, CapabilityPackage? Package, string? Mode,
    string Needs, IReadOnlyList<string> Principal, IReadOnlyList<string>? Finds) {
    internal Uri Host { get; init; } = null!;
}

internal sealed record CapabilityActResult(string Kind, JToken? Data, JObject? Receipt);
internal sealed record CapabilityActOutcome(string Kind, string? Reason, string? Code,
    string? Href, CapabilityActResult? Result, string? CommandId) {
    internal Uri Host { get; init; } = null!;

    internal bool TryOpen() =>
        this.Kind == "opened" &&
        ToolbarPageNavigation.SameOrigin(this.Host, this.Href) is { } destination &&
        PeToolsBrowser.TryLaunchRoute(destination.PathAndQuery + destination.Fragment, this.Host.AbsoluteUri);
}

/// <summary>The native adapter to capabilities.find and capabilities.act. Dispatch belongs to the host.</summary>
internal static class CapabilityCatalogClient {
    private static readonly HttpClient Http = new(new HttpClientHandler { AllowAutoRedirect = false }) {
        Timeout = TimeSpan.FromMinutes(5)
    };

    private sealed record ResolvedHostMemo(int Generation, Uri Host);
    private static ResolvedHostMemo? _resolvedHost;

    internal static async Task<CapabilityCatalog> FindAsync(
        CapabilityTarget target, CancellationToken ct, string? kind = null, string? key = null,
        bool revalidate = false) {
        var query = $"session={Uri.EscapeDataString(target.RequireSession())}";
        if (target.DocumentKey is { } doc) query += $"&target={Uri.EscapeDataString(doc)}";
        if (kind is not null) query += $"&kind={Uri.EscapeDataString(kind)}";
        if (key is not null) query += $"&key={Uri.EscapeDataString(key)}";
        var (host, result) = await SendGetWithHostRetryAsync($"/pe/capabilities?{query}", target, revalidate, ct)
            .ConfigureAwait(false);
        var rows = result["capabilities"]?.ToObject<List<CapabilityCatalogRow>>()
                   ?? throw new InvalidDataException("The host did not return a capability catalog.");
        var sources = result["sources"]?.ToObject<Dictionary<string, CapabilitySourceStatus>>()
                      ?? throw new InvalidDataException("The host did not return capability source statuses.");
        return new(rows.Select(row => row with { Host = host }).ToArray(), sources);
    }

    private static async Task<(Uri Host, JObject Result)> SendGetWithHostRetryAsync(
        string pathAndQuery, CapabilityTarget target, bool revalidate, CancellationToken ct) {
        for (var attempt = 0; ; attempt++) {
            var host = await ResolveHostAsync(ct).ConfigureAwait(false);
            using var request = Request(HttpMethod.Get, new(host, pathAndQuery), target);
            if (revalidate) request.Headers.CacheControl = new() { NoCache = true };
            try {
                var result = await SendAsync(request, ct).ConfigureAwait(false);
                return (host, result);
            } catch (Exception ex) when (attempt == 0 && !ct.IsCancellationRequested &&
                                         ex is HttpRequestException or IOException) {
                // SendJsonAsync invalidated the cached host endpoint; retry once against a re-probed host.
            }
        }
    }

    internal static async Task<CapabilityActOutcome> ActAsync(string key, CapabilityTarget target,
        CancellationToken ct, string? mode = null, string surface = "revit-palette", JObject? input = null) {
        var id = Guid.NewGuid();
        var body = new JObject { ["id"] = id.ToString(), ["key"] = key, ["target"] = target.ToWire(), ["surface"] = surface };
        if (mode is not null) body["mode"] = mode;
        if (input is not null) body["input"] = input;
        var host = await ResolveHostAsync(ct).ConfigureAwait(false);
        if (key.StartsWith("page:", StringComparison.Ordinal) ||
            (key.StartsWith("route:", StringComparison.Ordinal) && key.EndsWith(".open", StringComparison.Ordinal))) {
            using var reading = Request(HttpMethod.Get, new(host, "/pe/places"), target);
            var places = await SendAsync(reading, ct).ConfigureAwait(false);
            body["opening"] = new JObject {
                ["requestId"] = id.ToString(),
                ["hostStart"] = places.Value<string>("hostStart"),
                ["ticket"] = places.Value<long>("ticket")
            };
        }
        using var request = Request(HttpMethod.Post, new(host, "/pe/do"), target);
        request.Content = new StringContent(body.ToString(Formatting.None), Encoding.UTF8, "application/json");
        try {
            var result = await SendAsync(request, ct).ConfigureAwait(false);
            var outcome = result.ToObject<CapabilityActOutcome>()
                          ?? throw new InvalidDataException("The host did not return an act outcome.");
            return outcome with { Host = host };
        } catch (Exception ex) when (!ct.IsCancellationRequested &&
                                     ex is HttpRequestException or OperationCanceledException or JsonException) {
            throw new InvalidOperationException("The host did not confirm the action. Check the action history before trying again.", ex);
        }
    }

    internal static async Task<(byte[] Bytes, bool IsSvg)?> ReadIconAsync(
        CapabilityCatalogRow row, CapabilityTarget target, CancellationToken ct) {
        const int maxBytes = 1024 * 1024;
        if (ToolbarPageNavigation.SameOrigin(row.Host, row.Icon.Image) is not { } uri) return null;
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(10));
        var token = timeout.Token;
        using var request = Request(HttpMethod.Get, uri, target);
        try {
            using var response = await Http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, token)
                .ConfigureAwait(false);
            if (!response.IsSuccessStatusCode || response.Content.Headers.ContentLength > maxBytes) return null;
            var mediaType = response.Content.Headers.ContentType?.MediaType;
            if (mediaType?.StartsWith("image/", StringComparison.OrdinalIgnoreCase) != true) return null;
#if NETFRAMEWORK
            // Framework aborts a pending read on disposal, which can block for 500 ms per icon.
            // The palette cancels all six downloads on the Revit UI thread.
            using var abort = token.Register(() => ThreadPool.QueueUserWorkItem(_ => response.Dispose()));
#endif
            using var stream = await response.Content.ReadAsStreamAsync().ConfigureAwait(false);
            using var bytes = new MemoryStream();
            var buffer = new byte[8192];
            int read;
            while ((read = await stream.ReadAsync(buffer, 0, buffer.Length, token).ConfigureAwait(false)) > 0) {
                if (bytes.Length + read > maxBytes) return null;
                bytes.Write(buffer, 0, read);
            }

            token.ThrowIfCancellationRequested();
            return (bytes.ToArray(), string.Equals(mediaType, "image/svg+xml", StringComparison.OrdinalIgnoreCase));
        } catch (Exception ex) when (!token.IsCancellationRequested && ex is HttpRequestException or IOException) {
            Volatile.Write(ref _resolvedHost, null);
            throw;
        } catch (Exception ex) when (token.IsCancellationRequested &&
                                     ex is IOException or HttpRequestException or ObjectDisposedException or OperationCanceledException) {
            // Framework reports an aborted response body as an I/O error. Keep the initiating token.
            throw new OperationCanceledException("The catalog icon read was cancelled.", ex,
                ct.IsCancellationRequested ? ct : token);
        }
    }

    internal static async Task<Uri> ResolveHostAsync(CancellationToken ct) {
        ct.ThrowIfCancellationRequested();
        var generation = HostRuntime.ConnectionGeneration;
        if (generation != 0 && Volatile.Read(ref _resolvedHost) is { } cached && cached.Generation == generation)
            return cached.Host;

        var host = new TaskCompletionSource<Uri>(TaskCreationOptions.RunContinuationsAsynchronously);
        using var cancel = ct.Register(() => host.TrySetCanceled(ct));
        // Discovery performs a synchronous health check on first contact. Closing the palette cancels its wait immediately.
        _ = Task.Run(() => {
            if (host.Task.IsCompleted) return;
            try {
                var resolved = new Uri(HostEndpoint.ResolveHostBaseUrl());
                if (generation != 0 && generation == HostRuntime.ConnectionGeneration)
                    Volatile.Write(ref _resolvedHost, new ResolvedHostMemo(generation, resolved));
                host.TrySetResult(resolved);
            } catch (Exception ex) { host.TrySetException(ex); }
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
        try {
            using var response = await Http.SendAsync(request, ct).ConfigureAwait(false);
            // SendAsync buffers the body under ct before returning.
            var body = await response.Content.ReadAsStringAsync().ConfigureAwait(false);
            ct.ThrowIfCancellationRequested();
            if (response.IsSuccessStatusCode) return JToken.Parse(body);
            throw TsHostCallException.FromProblemJson(request.RequestUri!.AbsolutePath, (int)response.StatusCode, body);
        } catch (Exception ex) when (!ct.IsCancellationRequested &&
                                     ex is HttpRequestException or IOException or OperationCanceledException) {
            Volatile.Write(ref _resolvedHost, null);
            throw;
        }
    }
}
