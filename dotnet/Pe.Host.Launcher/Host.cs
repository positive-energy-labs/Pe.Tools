using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;
using System.Security.Cryptography;
using System.Text;
using System.Threading;

namespace Pe.Launcher;

internal static class Host {
    internal static int Main(string[] args) => Launcher.Run(() => {
        if (args.Length >= 1 && args[0] == "--breakaway") {
            var recordsPid = args.Length >= 3 && args[1] == "--pid-file";
            var command = args.Skip(recordsPid ? 3 : 1).ToArray();
            if (command.Length == 0) throw new InvalidOperationException("Expected an executable after --breakaway.");
            return Launcher.RunBreakaway(command[0], command.Skip(1).ToArray(), recordsPid ? args[2] : null);
        }
        var showTray = args.Length == 1 && args[0] == "--show-tray";
        var open = args.Length == 1 && args[0] == "--open";
        if (args.Length != 0 && !showTray && !open) throw new InvalidOperationException("Expected --show-tray, --open, or --breakaway.");

        var root = Path.GetFullPath(Path.Combine(Launcher.Bin, ".."));
        using var sha = SHA256.Create();
        var rootKey = Convert.ToBase64String(sha.ComputeHash(Encoding.UTF8.GetBytes(root.ToUpperInvariant())))
            .Replace('/', '_');
        var mutexName = "Global\\PeTools.Host." + rootKey;
        if (!open) {
            using var owner = new Mutex(false, mutexName);
            bool acquired;
            try { acquired = owner.WaitOne(0); }
            catch (AbandonedMutexException) { acquired = true; }
            if (acquired) {
                try { return Serve(root, showTray); }
                finally { owner.ReleaseMutex(); }
            }
            if (!showTray) return 0;
        }
        using var tray = Launcher.Start(Launcher.Command(
            Path.Combine(Launcher.AppDirectory, "tray", "Pe.Host.Tray.exe"),
            "--lane", "installed", "--root", root, open ? "--open-installed" : "--show-installed", mutexName));
        return Launcher.WaitForExit(tray);
    });

    private static int Serve(string root, bool showTray) {
        var port = ResolvePort(HostPort(root));
        using var lifetime = new ChildLifetime(allowBreakaway: true);
        var command = ServerCommand(Launcher.Bin, Launcher.AppDirectory, root, port);
        command.EnvironmentVariables["PE_TOOLS_SHOW_TRAY"] = showTray ? "1" : "0";
        using var node = Launcher.Start(command);
        lifetime.Bind(node);
        using (var stdin = node.StandardInput) WriteBootstrap(stdin, port, TailscaleServeEnabled(root));
        return Launcher.WaitForExit(node);
    }

    internal static ProcessStartInfo ServerCommand(string bin, string host, string root, int port) {
        var command = Launcher.Command(Path.Combine(bin, "runtime", "node.exe"), Path.Combine(bin, "t3", "dist", "bin.mjs"),
            "serve", "--mode", "desktop", "--port", port.ToString(CultureInfo.InvariantCulture),
            "--host", "127.0.0.1", "--base-dir", Path.Combine(root, "state", "PeaServer"), "--bootstrap-fd", "0");
        command.CreateNoWindow = true;
        command.RedirectStandardInput = true;
        command.WorkingDirectory = host;
        command.EnvironmentVariables["PE_LANE"] = "installed";
        command.EnvironmentVariables["T3CODE_TELEMETRY_ENABLED"] = "false";
        command.EnvironmentVariables.Remove("T3CODE_RELAY_URL");
        command.EnvironmentVariables.Remove("T3CODE_CLERK_PUBLISHABLE_KEY");
        command.EnvironmentVariables.Remove("T3CODE_HOSTED_APP_URL");
        command.EnvironmentVariables["T3CODE_PLUGIN_ENTRY"] = Path.Combine(host, "pe-plugin.mjs");
        command.EnvironmentVariables["PE_TOOLS_WEB_DIST"] = Path.Combine(host, "web", "client");
        return command;
    }

    internal static bool TailscaleServeEnabled(string root) {
        var env = Environment.GetEnvironmentVariable("T3CODE_TAILSCALE_SERVE");
        if (string.Equals(env, "true", StringComparison.OrdinalIgnoreCase) || env == "1") return true;
        if (string.Equals(env, "false", StringComparison.OrdinalIgnoreCase) || env == "0") return false;
        return File.Exists(Path.Combine(root, "state", "tailscale-serve.enabled"));
    }

    internal static void WriteBootstrap(TextWriter stdin, int port, bool tailscaleServeEnabled = false) {
        using var random = RandomNumberGenerator.Create();
        var bytes = new byte[32];
        random.GetBytes(bytes);
        var secret = BitConverter.ToString(bytes).Replace("-", "").ToLowerInvariant();
        var serve = tailscaleServeEnabled ? "true" : "false";
        stdin.WriteLine(FormattableString.Invariant(
            $"{{\"mode\":\"desktop\",\"noBrowser\":true,\"host\":\"127.0.0.1\",\"port\":{port},\"desktopBootstrapToken\":\"\",\"desktopBootstrapSecret\":\"{secret}\",\"tailscaleServeEnabled\":{serve},\"tailscaleServePort\":443}}"));
    }

    internal static int ResolvePort(int preferredPort) {
        try {
            return BindLoopback(preferredPort);
        } catch (SocketException error) when (error.SocketErrorCode is SocketError.AddressAlreadyInUse or SocketError.AccessDenied) {
            return BindLoopback(0);
        }
    }

    private static int BindLoopback(int port) {
        var listener = new TcpListener(IPAddress.Loopback, port) { ExclusiveAddressUse = true };
        try {
            listener.Start();
            return ((IPEndPoint)listener.LocalEndpoint).Port;
        } finally {
            listener.Stop();
        }
    }

    private static int HostPort(string root) {
        using var manifest = File.OpenRead(Path.Combine(root, "product.payloads.json"));
        var layout = (Layout)new DataContractJsonSerializer(typeof(Layout)).ReadObject(manifest);
        var port = layout.Payloads.Single(payload => payload.Name == "host").Service.Port;
        return port is > 0 and <= 65535 ? port : throw new InvalidDataException("Invalid installed Host port.");
    }

    [DataContract] private sealed class Layout {
        [DataMember(Name = "payloads", IsRequired = true)] public Payload[] Payloads { get; set; }
    }
    [DataContract] private sealed class Payload {
        [DataMember(Name = "name", IsRequired = true)] public string Name { get; set; }
        [DataMember(Name = "service")] public Service Service { get; set; }
    }
    [DataContract] private sealed class Service {
        [DataMember(Name = "preferredPort", IsRequired = true)] public int Port { get; set; }
    }
}
