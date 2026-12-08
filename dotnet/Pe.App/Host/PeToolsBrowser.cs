using System.Diagnostics;

namespace Pe.App.Host;

/// <summary>Opens the Pe Tools web app, served by the TS host at its bound address, in the default browser.</summary>
internal static class PeToolsBrowser {
    /// <summary>Opens a product route without inferring a document target or a Work identity.</summary>
    public static bool TryLaunchRoute(string route, string? resolvedHost = null) {
        try {
            if (!route.StartsWith("/", StringComparison.Ordinal)) return false;
            var baseUrl = (resolvedHost ?? TsHostLauncher.ResolveHostBaseUrl()).TrimEnd('/');
            _ = Process.Start(new ProcessStartInfo($"{baseUrl}{route}") { UseShellExecute = true });
            return true;
        } catch (Exception ex) {
            Serilog.Log.Warning(ex, "Could not open Pe.Tools product route {Route}", route);
            return false;
        }
    }
}
