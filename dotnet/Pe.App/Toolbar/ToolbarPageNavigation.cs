namespace Pe.App.Toolbar;

internal static class ToolbarPageNavigation {
    internal static Uri InView(Uri address, string surface, string session) {
        var query = address.Query.TrimStart('?').Split(['&'], StringSplitOptions.RemoveEmptyEntries)
            .Where(item => Uri.UnescapeDataString(item.Split('=')[0]) is not ("surface" or "session"))
            .Append($"surface={surface}").Append($"session={Uri.EscapeDataString(session)}");
        return new UriBuilder(address) { Query = string.Join("&", query) }.Uri;
    }

    internal static bool IsCanonicalPage(Uri destination) =>
        destination.AbsolutePath.Split('/') is ["", "pages", { Length: > 0 }, ""];

    internal static Uri? SameOrigin(Uri host, string? path) =>
        path is { Length: > 0 } && path[0] == '/' && !path.StartsWith("//", StringComparison.Ordinal) &&
        !path.Contains('\\') && !path.Any(c => char.IsControl(c) || char.IsWhiteSpace(c)) &&
        Uri.TryCreate(host, path, out var uri) && host.GetLeftPart(UriPartial.Authority) == uri.GetLeftPart(UriPartial.Authority)
            ? uri
            : null;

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

}

internal sealed class ToolbarFocusRequest(Uri destination) {
    private readonly TaskCompletionSource<bool> _readiness = new(TaskCreationOptions.RunContinuationsAsynchronously);
    internal Uri Destination { get; } = destination;
    internal Task<bool> Ready => this._readiness.Task;
    internal bool IsCancelled { get; private set; }

    internal void Observe(Uri? current, bool available, bool ready, bool inFlyout = false) {
        if (inFlyout || !available || !ToolbarPageNavigation.MatchesDestination(current, this.Destination))
            this.Cancel();
        else if (ready)
            this._readiness.TrySetResult(true);
    }

    internal void Cancel() {
        this.IsCancelled = true;
        this._readiness.TrySetResult(false);
    }
}
