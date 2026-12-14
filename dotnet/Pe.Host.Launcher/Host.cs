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
        if (args.Length == 1 && args[0] is "--show-tray" or "--open") {
            using var tray = Launcher.Start(TrayCommand(args[0]));
            return Launcher.WaitForExit(tray);
        }
        if (args.Length >= 1 && args[0] == "--breakaway") {
            if (args.Length < 2) throw new InvalidOperationException("Expected an executable after --breakaway.");
            return Launcher.RunBreakaway(args[1], args.Skip(2).ToArray());
        }
        if (args.Length != 0) throw new InvalidOperationException("Expected --show-tray, --open, or --breakaway.");

        var root = Path.GetFullPath(Path.Combine(Launcher.Bin, ".."));
        using var sha = SHA256.Create();
        var rootKey = Convert.ToBase64String(sha.ComputeHash(Encoding.UTF8.GetBytes(root.ToUpperInvariant())))
            .Replace('/', '_');
        // Login and open requests can arrive before Node publishes its service receipt.
        using var owner = new Mutex(false, "Global\\PeTools.Host." + rootKey);
        try {
            if (!owner.WaitOne(0)) return 0;
        } catch (AbandonedMutexException) { }
        try {
            return Serve(root);
        } finally {
            owner.ReleaseMutex();
        }
    });

    private static int Serve(string root) {
        var port = ResolvePort(HostPort(root));
        using var lifetime = new ChildLifetime(allowBreakaway: true);
        using var node = Launcher.Start(ServerCommand(Launcher.Bin, Launcher.AppDirectory, root, port));
        lifetime.Bind(node);
        using (var stdin = node.StandardInput) WriteBootstrap(stdin, port);
        return Launcher.WaitForExit(node);
    }

    internal static ProcessStartInfo TrayCommand(string option) => Launcher.Command(
        Path.Combine(Launcher.AppDirectory, "tray", "Pe.Host.Tray.exe"),
        "--lane", "installed", "--root", Path.GetFullPath(Path.Combine(Launcher.Bin, "..")),
        option == "--open" ? "--open-installed" : "--show-installed");

    internal static ProcessStartInfo ServerCommand(string bin, string host, string root, int port) {
        // The former sidecar owns state/t3. Windows folds case, so state/T3 would open its databases.
        var command = Launcher.Command(Path.Combine(bin, "runtime", "node.exe"), Path.Combine(bin, "t3", "dist", "bin.mjs"),
            "serve", "--mode", "desktop", "--port", port.ToString(CultureInfo.InvariantCulture),
            "--host", "127.0.0.1", "--base-dir", Path.Combine(root, "state", "PeaServer"), "--bootstrap-fd", "0");
        command.CreateNoWindow = true;
        command.RedirectStandardInput = true;
        command.WorkingDirectory = host;
        command.EnvironmentVariables["PE_LANE"] = "installed";
        command.EnvironmentVariables["T3CODE_PLUGIN_ENTRY"] = Path.Combine(host, "pe-plugin.mjs");
        command.EnvironmentVariables["PE_TOOLS_WEB_DIST"] = Path.Combine(host, "web", "client");
        return command;
    }

    // T3's DesktopBackendBootstrap is one UTF-8 JSON line. Only fixed strings, JSON numbers
    // and a generated hex value occur here, so there is no ambient input to escape or persist.
    internal static void WriteBootstrap(TextWriter stdin, int port) {
        using var random = RandomNumberGenerator.Create();
        var bytes = new byte[32];
        random.GetBytes(bytes);
        var secret = BitConverter.ToString(bytes).Replace("-", "").ToLowerInvariant();
        stdin.WriteLine(FormattableString.Invariant(
            $"{{\"mode\":\"desktop\",\"noBrowser\":true,\"host\":\"127.0.0.1\",\"port\":{port},\"desktopBootstrapToken\":\"\",\"desktopBootstrapSecret\":\"{secret}\",\"tailscaleServeEnabled\":false,\"tailscaleServePort\":443}}"));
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
