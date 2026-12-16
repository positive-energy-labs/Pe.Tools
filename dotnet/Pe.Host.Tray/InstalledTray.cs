using System.Diagnostics;
using System.Text.Json;

namespace Pe.Host.Tray;

internal static class InstalledTray {
    internal static async Task<int> ActivateAsync(string root, bool open, string mutexName) {
        var host = Path.Combine(root, "bin", "host", "Pe.Host.exe");
        Process? launcher = null;
        var retried = false;
        var waiting = Stopwatch.StartNew();
        try {
            while (waiting.Elapsed < TimeSpan.FromSeconds(60)) {
                if (ReadRunningService(root, host) is { } running) {
                    if (open) return await PwaLauncher.LaunchWindowAsync(running.Service.Origin + "/");
                    if (await TraySingleton.RequestShowAsync(running.Launch, null)) return 0;
                } else if (!OwnerPresent(mutexName)) {
                    if (launcher is { HasExited: true }) {
                        // A contender exits successfully when another owner wins the mutex.
                        // If that owner has since gone away, try once more.
                        if (retried || launcher.ExitCode != 0) return 1;
                        retried = true;
                        launcher.Dispose();
                        launcher = null;
                    }
                    // The previous owner may have been shutting down. A concurrent start
                    // still has to win the launcher's mutex before it can start Node.
                    launcher ??= Process.Start(new ProcessStartInfo(host) {
                        UseShellExecute = false, CreateNoWindow = true,
                    }) ?? throw new IOException("Pe.Host.exe did not start.");
                }
                await Task.Delay(100);
            }
            return 1;
        } finally { launcher?.Dispose(); }
    }

    private static bool OwnerPresent(string mutexName) {
        if (!Mutex.TryOpenExisting(mutexName, out var owner)) return false;
        owner.Dispose();
        return true;
    }

    private static (TrayLaunch Launch, ServiceRecord Service)? ReadRunningService(string root, string host) {
        try {
            var path = Path.Combine(root, "state", "service", "host.json");
            using var json = JsonDocument.Parse(File.ReadAllText(path));
            var receipt = json.RootElement;
            var launch = new TrayLaunch(receipt.GetProperty("pid").GetInt32(),
                TrayLaunch.ParseStart(receipt.GetProperty("processStartUtc").GetString()!), path);
            using var server = Process.GetProcessById(launch.ParentPid);
            if (server.HasExited || !launch.MatchesParent(server.Id, server.StartTime.ToUniversalTime())
                || !string.Equals(server.MainModule?.FileName, host, StringComparison.OrdinalIgnoreCase)) return null;
            return (launch, launch.ReadService());
        } catch (Exception error) when (error is IOException or InvalidDataException or ArgumentException
                                       or JsonException or FormatException or InvalidOperationException
                                       or KeyNotFoundException or System.ComponentModel.Win32Exception) {
            return null;
        }
    }
}
