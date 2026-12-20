using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.Revit.ServiceClient;
using Pe.Shared.HostContracts.Transport;
using Pe.Shared.Product;
using System.Diagnostics;
using System.Net;
using System.Net.Http;
using System.Text;

namespace Pe.App.Host;

internal static class RevitReceiptClient {
    private static readonly HttpClient Http = new(new HttpClientHandler { AllowAutoRedirect = false });

    internal enum Delivery { Accepted, Invalid, Retry }

    internal static byte[]? FetchSpaceMemory(string jsonBody, CancellationToken ct) =>
        Task.Run(async () => {
            var runtime = ProductRuntimeLayout.Current;
            var host = PeServiceDiscovery.TryDiscover(runtime.RootPath, HostEndpoint.RuntimeServiceName);
            if (host == null || host.Lane != runtime.LaneName) return null;
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeout.CancelAfter(TimeSpan.FromSeconds(10));
            using var req = CapabilityCatalogClient.Request(HttpMethod.Post, new Uri($"http://127.0.0.1:{host.Port}/api/revit/space-memory"));
            req.Content = new StringContent(jsonBody, Encoding.UTF8, "application/json");
            using var res = await Http.SendAsync(req, timeout.Token).ConfigureAwait(false);
            return res.IsSuccessStatusCode ? await res.Content.ReadAsByteArrayAsync().ConfigureAwait(false) : null;
        }, ct).GetAwaiter().GetResult();

    internal static Task<Delivery> ForwardAsync(JObject fact, CancellationToken cancellationToken) =>
        PostAsync("receipts", "fact", fact, (string?)fact["emitter"]?["build"], cancellationToken);

    internal static Task<Delivery> ObserveAsync(JObject observation, string? build, CancellationToken cancellationToken) =>
        PostAsync("observations", "observation", observation, build, cancellationToken);

    private static async Task<Delivery> PostAsync(string route, string field, JObject value, string? build, CancellationToken cancellationToken) {
        try {
            // SDK discovery probes synchronously. Keep that work off the Revit API thread.
            return await Task.Run(async () => {
                var runtime = ProductRuntimeLayout.Current;
                var host = PeServiceDiscovery.TryDiscover(runtime.RootPath, HostEndpoint.RuntimeServiceName);
                if (host == null || host.Lane != runtime.LaneName) return Delivery.Retry;
                using var process = Process.GetCurrentProcess();
                var envelope = new JObject {
                    ["processId"] = process.Id,
                    ["processStartUtcUnixMs"] = new DateTimeOffset(process.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds(),
                    ["buildStamp"] = build,
                    [field] = value,
                };
                var uri = new Uri($"http://127.0.0.1:{host.Port}/api/revit/{route}");
                using var request = CapabilityCatalogClient.Request(HttpMethod.Post, uri);
                request.Content = new StringContent(envelope.ToString(Formatting.None), Encoding.UTF8, "application/json");
                using var response = await Http.SendAsync(request, cancellationToken).ConfigureAwait(false);
                if (response.StatusCode == HttpStatusCode.BadRequest) return Delivery.Invalid;
                return response.IsSuccessStatusCode ? Delivery.Accepted : Delivery.Retry;
            }, cancellationToken).ConfigureAwait(false);
        } catch {
            // An unavailable host leaves the bounded buffer intact for retry.
            return Delivery.Retry;
        }
    }
}
