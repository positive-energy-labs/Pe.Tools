using System.Diagnostics;
using System.Text.Json;
using Pe.Shared.Product;

namespace Pe.Host.Tray;

internal static class Program {
    [STAThread]
    private static int Main(string[] args) {
        try {
            // Every launcher (installed host, dev host, dev-tray supervisor and script) tells the tray its owner.
            var (lane, root, rest) = ProductRuntimeLayout.ParseOwnerArguments(args);
            if (rest is ["aps", ..])
                return ApsCommand.Run(lane, root, rest, Console.In, Console.Out);
            ProductRuntimeLayout.Configure(lane, root);
            args = rest;
            if (args is ["--show-installed"] or ["--open-installed"])
                return lane == ProductLane.Installed ? ActivateInstalledAsync(root, args[0] == "--open-installed").GetAwaiter().GetResult() : 1;
            if (args.Length == 2 && args[0] == "--launch-window")
                return PwaLauncher.LaunchWindowAsync(args[1]).GetAwaiter().GetResult();
            var launch = TrayLaunch.Parse(args);
            if (launch.IsDev != (ProductRuntimeLayout.Current.Lane == ProductLane.Dev)
                || launch.IsDev && !string.Equals(launch.SourceRoot, Path.GetFullPath(ProductRuntimeLayout.Current.OwnerRoot), StringComparison.OrdinalIgnoreCase))
                throw new ArgumentException("The tray launch does not belong to its --lane/--root owner.");
            using var parent = Process.GetProcessById(launch.ParentPid);
            if (parent.HasExited || !launch.MatchesParent(parent.Id, parent.StartTime.ToUniversalTime()))
                return 1;
            var service = launch.ReadService();
            using var singleton = new TraySingleton(launch);
            if (!singleton.IsOwner) return !launch.ShowOnStart || singleton.ShowAsync(launch.Route).GetAwaiter().GetResult() ? 0 : 1;
            TrayIdentity.Apply(launch);
            ApplicationConfiguration.Initialize();
            using var tray = new TrayContext(launch, service, parent);
            _ = Task.Run(() => singleton.ListenAsync(tray.RequestShow));
            Application.Run(tray);
            return 0;
        } catch (Exception error) when (error is ArgumentException or FormatException or InvalidDataException
                                       or System.Text.Json.JsonException or IOException
                                       or UnauthorizedAccessException or KeyNotFoundException
                                       or InvalidOperationException or System.ComponentModel.Win32Exception or HttpRequestException
                                       or OperationCanceledException or System.Security.SecurityException) {
            return 1;
        }
    }

    private static async Task<int> ActivateInstalledAsync(string root, bool open) {
        var path = Path.Combine(root, "state", "service", "host.json");
        using var json = JsonDocument.Parse(File.ReadAllText(path));
        var receipt = json.RootElement;
        var launch = new TrayLaunch(receipt.GetProperty("pid").GetInt32(),
            TrayLaunch.ParseStart(receipt.GetProperty("processStartUtc").GetString()!), path);
        using var server = Process.GetProcessById(launch.ParentPid);
        if (server.HasExited || !launch.MatchesParent(server.Id, server.StartTime.ToUniversalTime())
            || !string.Equals(server.MainModule?.FileName, Path.Combine(root, "bin", "runtime", "node.exe"),
                StringComparison.OrdinalIgnoreCase)) return 1;
        var service = launch.ReadService();
        if (open) return await PwaLauncher.LaunchWindowAsync(service.Origin + "/");
        // The running Node server owns the tray. Relay the show request to that exact incarnation.
        using var singleton = new TraySingleton(launch);
        return !singleton.IsOwner && await singleton.ShowAsync(null) ? 0 : 1;
    }
}
