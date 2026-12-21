using Pe.Shared.Product;
using System.IO;
using System.Net.Http;

namespace Pe.Shared.HostContracts.Transport;

internal static class NativeHostRequest {
    internal static HttpRequestMessage Create(HttpMethod method, Uri uri) {
        var origin = HostEndpoint.ResolveHostBaseUrl();
        var destination = new Uri(new Uri(origin), uri);
        if (destination.GetLeftPart(UriPartial.Authority) != origin)
            throw new InvalidOperationException("The request does not address this payload's host.");

        var (service, token) = OperatorContext(ProductRuntimeLayout.Current, method);
        var request = new HttpRequestMessage(method, destination);
        request.Headers.Add(HostEndpoint.RuntimeServiceHeader, service);
        if (!string.IsNullOrEmpty(token)) request.Headers.Add("x-pe-context", token);
        return request;
    }

    // The host alone validates opaque contexts. Re-read on every request across service restarts.
    internal static (string Service, string? Token) OperatorContext(ProductRuntimeLayout runtime, HttpMethod method) {
        var service = HostEndpoint.ResolveServiceName(runtime);
        string? token = null;
        try { token = File.ReadAllText(Path.Combine(runtime.State.RootPath, "service", $"{service}.context")).Trim(); }
        catch (FileNotFoundException) { }
        catch (DirectoryNotFoundException) { }
        if (method == HttpMethod.Post && string.IsNullOrEmpty(token))
            throw new InvalidOperationException("The host has not issued its local operator credential.");
        return (service, token);
    }
}
