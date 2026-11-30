namespace Pe.App.Toolbar;

internal static class ToolbarPageNavigation {
    internal static bool IsCanonicalPage(Uri destination) =>
        destination.AbsolutePath.Split('/') is ["", "pages", { Length: > 0 }, ""];

    internal static bool MatchesHostedPage(Uri? source, Uri? destination) =>
        source is { IsAbsoluteUri: true } && destination is { IsAbsoluteUri: true } &&
        string.Equals(source.Scheme, destination.Scheme, StringComparison.OrdinalIgnoreCase) &&
        string.Equals(source.IdnHost, destination.IdnHost, StringComparison.OrdinalIgnoreCase) &&
        source.Port == destination.Port &&
        source.AbsolutePath.TrimEnd('/') == destination.AbsolutePath.TrimEnd('/');

    internal static bool ShouldSkipNavigation(Uri target, Uri? destination, bool ready, bool navigating) =>
        (ready || navigating) && MatchesDestination(target, destination);

    internal static bool MatchesDestination(Uri? source, Uri? destination) =>
        source is not null && destination is not null && MatchesHostedPage(source, destination) &&
        source.Query == destination.Query && source.Fragment == destination.Fragment;

    internal static bool MatchesPane(Uri? source, Uri? destination, bool redirected, string pageShellPath) =>
        source is { IsAbsoluteUri: true } && destination is { IsAbsoluteUri: true } &&
        source.Scheme == destination.Scheme && source.IdnHost == destination.IdnHost &&
        // The source host redirects its SPA requests to its own dev frontend on another loopback port.
        (source.Port == destination.Port || (redirected && source.IsLoopback)) &&
        (source.PathAndQuery == destination.PathAndQuery && source.Fragment == destination.Fragment ||
         (redirected && source.AbsolutePath == pageShellPath && IsCanonicalPage(destination)));
}

internal sealed class ToolbarFocusRequest(Uri destination) {
    private readonly TaskCompletionSource<bool> _readiness = new(TaskCreationOptions.RunContinuationsAsynchronously);
    internal Uri Destination { get; } = destination;
    internal Task<bool> Ready => this._readiness.Task;

    internal void Observe(Uri? current, bool available, bool ready) {
        if (!available || !ToolbarPageNavigation.MatchesDestination(current, this.Destination))
            this.Cancel();
        else if (ready)
            this._readiness.TrySetResult(true);
    }

    internal void Cancel() => this._readiness.TrySetResult(false);
}
