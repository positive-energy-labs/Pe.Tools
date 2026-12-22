using System.Diagnostics;

namespace Pe.App.Host;

internal static class PeToolsBrowser {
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
