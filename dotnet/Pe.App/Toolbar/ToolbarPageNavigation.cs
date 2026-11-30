using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using System.IO;
using System.Net;
using Bind = Pe.App.Host.PeRoutes.Bind;

namespace Pe.App.Toolbar;

internal static class ToolbarPageNavigation {
    internal static bool IsCanonicalPage(Uri destination) =>
        destination.AbsolutePath.Split('/') is ["", "pages", { Length: > 0 }, ""];

    internal static bool MatchesHostedPage(Uri? source, Uri? destination) =>
        source is not null && destination is not null && MatchesOrigin(source, destination) &&
        source.AbsolutePath.TrimEnd('/') == destination.AbsolutePath.TrimEnd('/');

    private static bool MatchesOrigin(Uri? source, Uri? destination) =>
        source is { IsAbsoluteUri: true } && destination is { IsAbsoluteUri: true } &&
        string.Equals(source.Scheme, destination.Scheme, StringComparison.OrdinalIgnoreCase) &&
        string.Equals(source.IdnHost, destination.IdnHost, StringComparison.OrdinalIgnoreCase) &&
        source.Port == destination.Port;

    internal static bool ShouldSkipNavigation(Uri target, Uri? destination, bool ready, bool navigating) =>
        (ready || navigating) && MatchesDestination(target, destination);

    internal static bool MatchesDestination(Uri? source, Uri? destination) =>
        source is not null && destination is not null && MatchesHostedPage(source, destination) &&
        source.Query == destination.Query && source.Fragment == destination.Fragment;

    internal static bool MatchesPane(Uri? source, Uri? destination, Uri? redirectedFrom) =>
        source is { IsAbsoluteUri: true } && destination is { IsAbsoluteUri: true } &&
        source.Scheme == destination.Scheme && source.IdnHost == destination.IdnHost && source.UserInfo.Length == 0 &&
        // The Host can redirect SPA requests to its dev frontend on another loopback port.
        (source.Port == destination.Port || (source.IsLoopback && MatchesOrigin(redirectedFrom, destination))) &&
        (source.PathAndQuery == destination.PathAndQuery && source.Fragment == destination.Fragment ||
         (MatchesOrigin(redirectedFrom, destination) && MatchesBindPage(source, destination)));

    internal static bool MatchesPaneFrame(Uri shell, Uri frame) =>
        MatchesOrigin(shell, frame) && MatchesBindPage(shell, frame);

    internal static bool IsMountedPaneFrame(Uri frame, string proof, ulong version, ulong current, JObject? mounted) =>
        version == current && (string?)mounted?["proof"] == proof &&
        Uri.TryCreate((string?)mounted?["source"], UriKind.Absolute, out var source) &&
        MatchesOrigin(source, frame) && source.PathAndQuery == frame.PathAndQuery;

    private static bool MatchesBindPage(Uri source, Uri destination) {
        if (source.AbsolutePath != Bind.Path || !IsCanonicalPage(destination) || source.Fragment != destination.Fragment ||
            ReadQuery(source) is not { } shell || ReadQuery(destination) is not { } expected) return false;
        var slug = destination.AbsolutePath["/pages/".Length..^1];
        // Hosted Page slugs are single portable segments. Bind encodes one name subject and the iframe query.
        if (shell.GetValueOrDefault(Bind.Keys.Page) != $$"""{"kind":"ids","ids":["name:[\"{{slug}}\"]"]}""" ||
            shell.GetValueOrDefault(Bind.Keys.View) != "true" ||
            shell.GetValueOrDefault(Bind.Keys.Fragment) is not (null or "\"\"") ||
            shell.GetValueOrDefault("target") != expected.GetValueOrDefault("target") ||
            shell.ContainsKey("session")) return false;
        try {
            var encoded = shell.GetValueOrDefault(Bind.Keys.Query) ?? "{}";
            using var reader = new JsonTextReader(new StringReader(encoded)) { DateParseHandling = DateParseHandling.None };
            var query = JObject.Load(reader);
            // The frontend reads JSON, while Json.NET also accepts syntax that JSON.parse rejects.
            return query.ToString(Formatting.None) == encoded && query.Count == expected.Count &&
                query.Properties().All(field => field.Value.Type == JTokenType.String &&
                    expected.TryGetValue(field.Name, out var value) && (string?)field.Value == value);
        } catch (JsonException) {
            return false;
        }
    }

    private static Dictionary<string, string>? ReadQuery(Uri uri) {
        var query = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var pair in uri.Query.TrimStart('?').Split('&', StringSplitOptions.RemoveEmptyEntries)) {
            var parts = pair.Split('=', 2);
            if (!query.TryAdd(WebUtility.UrlDecode(parts[0]), WebUtility.UrlDecode(parts.Length == 2 ? parts[1] : "")))
                return null;
        }
        return query;
    }
}

internal sealed class ToolbarFocusRequest(Uri destination) {
    private readonly TaskCompletionSource<bool> _readiness = new(TaskCreationOptions.RunContinuationsAsynchronously);
    internal Uri Destination { get; } = destination;
    internal Task<bool> Ready => this._readiness.Task;

    internal static bool CanRestoreDrawing(bool foreground, nint webView, nint focused, Func<nint, nint, bool> isChild) =>
        foreground && webView != 0 && (focused == webView || isChild(webView, focused));

    internal void Observe(Uri? current, bool available, bool ready) {
        if (!available || !ToolbarPageNavigation.MatchesDestination(current, this.Destination))
            this.Cancel();
        else if (ready)
            this._readiness.TrySetResult(true);
    }

    internal void Cancel() => this._readiness.TrySetResult(false);
}
