using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using System.IO;
using System.Net;
using System.Text.RegularExpressions;
using PagePlace = Pe.App.Host.PeRoutes.Page;

namespace Pe.App.Toolbar;

internal static class ToolbarPageNavigation {
    internal static Uri WithTarget(Uri address, string? key) {
        // An unscoped native pane opens the Place itself, bypassing the browser opener's sole-document choice.
        if (PageSlug(address) is { } slug) {
            if (key is not null)
                return new UriBuilder(address) { Path = $"/pages/{slug}/@{Uri.EscapeDataString(key)}/" }.Uri;
            var fields = ReadQuery(address) ?? throw new ArgumentException("Invalid Page query.", nameof(address));
            var subject = Uri.EscapeDataString(PageSubject(slug));
            var queryJson = Uri.EscapeDataString(JsonConvert.SerializeObject(fields));
            return new UriBuilder(address) {
                Path = PagePlace.Path, Query = $"{PagePlace.Keys.Page}={subject}&{PagePlace.Keys.Query}={queryJson}"
            }.Uri;
        }
        var query = address.Query.TrimStart('?').Split('&', StringSplitOptions.RemoveEmptyEntries)
            .Where(pair => WebUtility.UrlDecode(pair.Split('=', 2)[0]) != "target");
        if (key is not null) query = query.Append("target=" + Uri.EscapeDataString(key));
        return new UriBuilder(address) { Query = string.Join("&", query) }.Uri;
    }

    // Json.NET allows JavaScript extensions. The iframe query accepts only a JSON object of strings.
    private const string JsonSpace = """[ \t\r\n]*""";
    private const string UnicodeScalarEscape = """(?:[0-9a-cA-Ce-fE-F][0-9a-fA-F]{3}|[dD][0-7][0-9a-fA-F]{2})""";
    private const string SurrogatePairEscape = """[dD][89a-bA-B][0-9a-fA-F]{2}\\u[dD][c-fC-F][0-9a-fA-F]{2}""";
    private const string JsonString = $$"""
        "(?:[^"\\\x00-\x1F]|\\(?:["\\/bfnrt]|u(?:{{UnicodeScalarEscape}}|{{SurrogatePairEscape}})))*"
        """;
    private const string JsonField = JsonString + JsonSpace + ":" + JsonSpace + JsonString + JsonSpace;
    private static readonly Regex FrameQuery = new(
        "\\A" + JsonSpace + "\\{" + JsonSpace + "(?:" + JsonField + "(?:," + JsonSpace + JsonField + ")*)?\\}" + JsonSpace + "\\z",
        RegexOptions.NonBacktracking);

    private static string? PageSlug(Uri address) =>
        address.AbsolutePath.Split('/') switch {
            ["", "pages", { Length: > 0 } slug, ""] => slug,
            ["", "pages", { Length: > 0 } slug, ['@', _, ..], ""] => slug,
            _ => null
        };

    internal static bool IsCanonicalPage(Uri destination) => PageSlug(destination) is not null;

    internal static string? PageDocument(Uri address) =>
        address.AbsolutePath.Split('/') is ["", "pages", _, ['@', _, ..] marker, ""]
            ? Uri.UnescapeDataString(marker[1..]) : null;

    private static string PageSubject(string slug) => $$"""{"kind":"ids","ids":["name:[\"{{slug}}\"]"]}""";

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
         (MatchesOrigin(redirectedFrom, destination) && source.Fragment == destination.Fragment &&
          MatchesPagePlace(source, destination)));

    internal static bool MatchesPaneFrame(Uri shell, Uri frame) =>
        MatchesOrigin(shell, frame) && MatchesPagePlace(shell, frame);

    private static bool MatchesPagePlace(Uri source, Uri destination) {
        if (source.AbsolutePath != PagePlace.Path || PageSlug(destination) is not { } slug ||
            ReadQuery(source) is not { } shell || ReadQuery(destination) is not { } expected) return false;
        // Hosted Page slugs are single portable segments. A Page's Place (ADR 0062) names one Page subject and the
        // document it opens on, never a session; the rest of the Page's query rides its frame query.
        if (shell.GetValueOrDefault(PagePlace.Keys.Page) != PageSubject(slug) ||
            shell.GetValueOrDefault(PagePlace.Keys.Fragment) is not (null or "\"\"") ||
            shell.GetValueOrDefault("target") != PageDocument(destination) ||
            shell.ContainsKey("session")) return false;
        // The web runtime adds its service identity to the frame URL, outside the Page's authored query.
        expected.Remove("peRuntimeService");
        try {
            var encoded = shell.GetValueOrDefault(PagePlace.Keys.Query) ?? "{}";
            if (!FrameQuery.IsMatch(encoded)) return false;
            using var reader = new JsonTextReader(new StringReader(encoded)) { DateParseHandling = DateParseHandling.None };
            var query = JObject.Load(reader, new JsonLoadSettings { DuplicatePropertyNameHandling = DuplicatePropertyNameHandling.Error });
            return query.Count == expected.Count && query.Properties().All(field =>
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
