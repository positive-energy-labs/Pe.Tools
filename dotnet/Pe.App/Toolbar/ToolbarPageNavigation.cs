namespace Pe.App.Toolbar;

internal static class ToolbarPageNavigation {
    internal static bool MatchesHostedPage(Uri? source, Uri? destination) =>
        source is { IsAbsoluteUri: true } && destination is { IsAbsoluteUri: true } &&
        string.Equals(source.Scheme, destination.Scheme, StringComparison.OrdinalIgnoreCase) &&
        string.Equals(source.IdnHost, destination.IdnHost, StringComparison.OrdinalIgnoreCase) &&
        source.Port == destination.Port &&
        source.AbsolutePath.TrimEnd('/') == destination.AbsolutePath.TrimEnd('/');

    internal static bool ShouldSkipNavigation(Uri target, Uri? destination, bool ready, bool navigating) =>
        (ready || navigating) && destination is not null && MatchesHostedPage(target, destination) &&
        target.Query == destination.Query && target.Fragment == destination.Fragment;
}
