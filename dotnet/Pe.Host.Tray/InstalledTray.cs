using System.Diagnostics;
using System.Text.Json;

namespace Pe.Host.Tray;

internal static class InstalledTray {
    internal static async Task<int> ActivateAsync(string root, bool open) {
        var installed = ReadRunningService(root);
        using var launcher = installed is null
            ? Process.Start(new ProcessStartInfo(Path.Combine(root, "bin", "host", "Pe.Host.exe")) {
                UseShellExecute = false, CreateNoWindow = true,
            }) ?? throw new IOException("Pe.Host.exe did not start.")
            : null;
        var waiting = Stopwatch.StartNew();
        while (waiting.Elapsed < TimeSpan.FromSeconds(60)) {
            if (installed is { } running) {
                var (launch, service) = running;
                if (open) return await PwaLauncher.LaunchWindowAsync(service.Origin + "/");
                // The claim can appear before Node's tray begins accepting show requests.
                if (await TraySingleton.RequestShowAsync(launch, null)) return 0;
            } else if (launcher is { HasExited: true, ExitCode: not 0 }) return 1;
            await Task.Delay(100);
            installed = ReadRunningService(root);
        }
        return 1;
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
