using System.Diagnostics;
using System.Text.Json;

namespace Pe.Host.Tray;

internal static class InstalledTray {
    internal static async Task<int> ActivateAsync(string root, bool open) {
        var installed = ReadRunningService(root);
        if (open && installed is null) installed = await StartAndWaitAsync(root);
        if (installed is not { } running) return 1;
        var (launch, service) = running;
        if (open) return await PwaLauncher.LaunchWindowAsync(service.Origin + "/");
        // The running Node server owns the tray. Relay the show request to that exact incarnation.
        using var singleton = new TraySingleton(launch);
        return !singleton.IsOwner && await singleton.ShowAsync(null) ? 0 : 1;
    }

    private static async Task<(TrayLaunch, ServiceRecord)?> StartAndWaitAsync(string root) {
        using var launcher = Process.Start(new ProcessStartInfo(Path.Combine(root, "bin", "host", "Pe.Host.exe")) {
            UseShellExecute = false, CreateNoWindow = true,
        }) ?? throw new IOException("Pe.Host.exe did not start.");
        var waiting = Stopwatch.StartNew();
        while (waiting.Elapsed < TimeSpan.FromSeconds(60)) {
            if (ReadRunningService(root) is { } running) return running;
            // A second launcher exits successfully when another startup already owns Node.
            if (launcher.HasExited && launcher.ExitCode != 0) return null;
            await Task.Delay(100);
        }
        return null;
    }

    private static (TrayLaunch, ServiceRecord)? ReadRunningService(string root) {
        try {
            var path = Path.Combine(root, "state", "service", "host.json");
            using var json = JsonDocument.Parse(File.ReadAllText(path));
            var receipt = json.RootElement;
            var launch = new TrayLaunch(receipt.GetProperty("pid").GetInt32(),
                TrayLaunch.ParseStart(receipt.GetProperty("processStartUtc").GetString()!), path);
            using var server = Process.GetProcessById(launch.ParentPid);
            if (server.HasExited || !launch.MatchesParent(server.Id, server.StartTime.ToUniversalTime())
                || !string.Equals(server.MainModule?.FileName, Path.Combine(root, "bin", "runtime", "node.exe"),
                    StringComparison.OrdinalIgnoreCase)) return null;
            return (launch, launch.ReadService());
        } catch (Exception error) when (error is IOException or InvalidDataException or ArgumentException
                                       or JsonException or FormatException or InvalidOperationException
                                       or KeyNotFoundException or System.ComponentModel.Win32Exception) {
            return null;
        }
    }
}
