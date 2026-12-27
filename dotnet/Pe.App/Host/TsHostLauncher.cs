using Pe.Revit.Public.Ui;
using Pe.Revit.ServiceClient;
using Pe.Shared.HostContracts.Transport;
using Pe.Shared.Product;
using System.Diagnostics;
using System.IO;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Pe.App.Host;

[JsonSourceGenerationOptions(PropertyNameCaseInsensitive = true)]
[JsonSerializable(typeof(TsHostLauncher.DevWatcherReceipt))]
internal sealed partial class TsHostLauncherJsonContext : JsonSerializerContext;

internal static class TsHostLauncher {
    private const string SourceRootEnvironmentVariable = "PE_TOOLS_SOURCE_ROOT";
    private const string TsWorkspaceDirectory = "ts";
    internal static readonly TimeSpan DevStartupTimeout = TimeSpan.FromSeconds(90);

    public static string Lane => ProductRuntimeLayout.Current.LaneName;

    private static ProductRuntimeLayout Runtime => ProductRuntimeLayout.Current;

    public static void Capture(PeProductStartupContext context) {
        var (lane, root) = Owner(context.Lane, context.InstallRoot, context.SourceRoot);
        ProductRuntimeLayout.Configure(lane, root);
        HostEndpoint.InstalledExecutablePath = lane == ProductLane.Installed
            ? InstalledProduct.Open(root)?.ResolvePayloadPath(HostEndpoint.ServiceName)
            : null;
    }

    internal static (ProductLane Lane, string Root) Owner(string lane, string? installRoot, string? sourceRoot) =>
        lane switch {
            "installed" when !string.IsNullOrWhiteSpace(installRoot) => (ProductLane.Installed, installRoot!),
            "installed" => throw new InvalidOperationException("The SDK loaded an installed payload without an install root; reinstall Pe.Tools."),
            "dev" when !string.IsNullOrWhiteSpace(sourceRoot) => (ProductLane.Dev, sourceRoot!),
            "dev" => throw new InvalidOperationException(
                "This dev payload has no SDK source-session descriptor, so it cannot know its checkout. Start Revit with `pe-revit session start --project Pe.App`."),
            _ => throw new InvalidOperationException($"The SDK reported unknown lane '{lane}'.")
        };

    public static TsHostLaunchResult EnsureRunning() {
        try {
            if (DevWatcherOwnsHost(Runtime)) {
                Environment.SetEnvironmentVariable(HostEndpoint.HostBaseUrlVariable, null);
                return new TsHostLaunchResult(false, false, false, "The checkout's dev watcher is responsible for starting its host.", WatcherOwnsStartup: true);
            }
            var endpoint = Runtime.Lane == ProductLane.Installed ? EnsureInstalled() : EnsureDev();
            return endpoint.AlreadyRunning
                ? new TsHostLaunchResult(true, true, false, $"Sharing the running host: {Describe(endpoint.Service)}")
                : new TsHostLaunchResult(true, false, true, $"Started {Lane} host: {Describe(endpoint.Service)}");
        } catch (Exception ex) {
            return new TsHostLaunchResult(false, false, false, ex.Message);
        }
    }

    public static string ResolveHostBaseUrl() => HostEndpoint.ResolveHostBaseUrl();

    private static string ServiceName => HostEndpoint.ResolveServiceName(Runtime);

    internal static string ServiceAppBase => Runtime.RootPath;

    private static PeServiceEndpoint EnsureInstalled() {
        var product = InstalledProduct.Open(Runtime.OwnerRoot)
            ?? throw new InvalidOperationException($"No product manifest at '{Runtime.OwnerRoot}'; reinstall Pe.Tools.");
        return product.EnsureServiceRunning(HostEndpoint.ServiceName, new ServiceEnsureOptions {
            StateRoot = ServiceAppBase,
            ServiceName = ServiceName,
            Lane = Lane,
            Timeout = DevStartupTimeout
        });
    }

    private static bool DevWatcherOwnsHost(ProductRuntimeLayout runtime) {
        if (runtime.Lane != ProductLane.Dev) return false;

        var path = Path.Combine(runtime.OwnerRoot, ".artifacts", "dev-tray", "supervisor.json");
        try {
            var watcher = JsonSerializer.Deserialize(File.ReadAllText(path), TsHostLauncherJsonContext.Default.DevWatcherReceipt);
            if (watcher is not { SchemaVersion: 1, Pid: > 0 }
                || !PathsEqual(watcher.SourceRoot, runtime.OwnerRoot)
                || !PathsEqual(watcher.WatchedHostRoot, runtime.RootPath))
                return false;
            using var process = Process.GetProcessById(watcher.Pid);
            return Math.Abs((process.StartTime.ToUniversalTime() - watcher.ProcessStartUtc.UtcDateTime).TotalSeconds) <= 2;
        } catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException
                                      or ArgumentException or InvalidOperationException or System.ComponentModel.Win32Exception) {
            return false;
        }
    }

    internal sealed record DevWatcherReceipt(int SchemaVersion, string? SourceRoot, string? WatchedHostRoot, int Pid, DateTimeOffset ProcessStartUtc);

    private static PeServiceEndpoint EnsureDev() {
        var sourceRoot = Runtime.OwnerRoot;
        var workingDirectory = Path.Combine(sourceRoot, TsWorkspaceDirectory);
        if (!Directory.Exists(Path.Combine(workingDirectory, "node_modules")))
            throw new InvalidOperationException($"'{workingDirectory}' has no node_modules; run `vp i` there, then retry.");

        var manifest = InstalledProduct.Open(sourceRoot)
            ?? throw new InvalidOperationException($"No product.payloads.json at '{sourceRoot}'.");
        var payload = manifest.Resolve(HostEndpoint.ServiceName)
            ?? throw new InvalidOperationException("The checkout manifest declares no host payload block.");
        var command = payload.DevCommand
            ?? throw new InvalidOperationException("The checkout manifest declares no host dev command.");
        var start = CreateDevStartInfo(command, workingDirectory);
        start.EnvironmentVariables[HostEndpoint.ServiceNameVariable] = ServiceName;
        start.EnvironmentVariables[SourceRootEnvironmentVariable] = sourceRoot;

        return InstalledProduct.EnsureServiceRunning(
            ServiceAppBase,
            ServiceName,
            start,
            new ServiceEnsureOptions {
                StateRoot = ServiceAppBase,
                ServiceName = ServiceName,
                Lane = Lane,
                Timeout = DevStartupTimeout,
                Predicate = file => file.Lane == "dev" && PathsEqual(file.SourceRoot, sourceRoot)
            });
    }

    internal static ProcessStartInfo CreateDevStartInfo(string command, string workingDirectory) {
        var split = command.IndexOf(' ');
        var fileName = split < 0 ? command : command.Substring(0, split);
        var arguments = split < 0 ? "" : command.Substring(split + 1);

        var resolved = ResolveLocalBin(fileName, workingDirectory) ?? fileName;
        var isBatchShim = resolved.EndsWith(".cmd", StringComparison.OrdinalIgnoreCase)
            || resolved.EndsWith(".bat", StringComparison.OrdinalIgnoreCase);

        if (isBatchShim) {
            var cmdLine = string.IsNullOrEmpty(arguments)
                ? $"\"\"{resolved}\"\""
                : $"\"\"{resolved}\" {arguments}\"";
            return new ProcessStartInfo("cmd.exe", $"/d /s /c {cmdLine}") {
                WorkingDirectory = workingDirectory,
                UseShellExecute = false,
                CreateNoWindow = true
            };
        }

        return new ProcessStartInfo(resolved, arguments) {
            WorkingDirectory = workingDirectory,
            UseShellExecute = false,
            CreateNoWindow = true
        };
    }

    private static string? ResolveLocalBin(string fileName, string workingDirectory) {
        if (string.IsNullOrWhiteSpace(fileName)
            || fileName.IndexOfAny(['\\', '/']) >= 0
            || Path.HasExtension(fileName))
            return null;

        var binDir = Path.Combine(workingDirectory, "node_modules", ".bin");
        var exe = Path.Combine(binDir, $"{fileName}.exe");
        if (File.Exists(exe)) return exe;
        var cmd = Path.Combine(binDir, $"{fileName}.cmd");
        return File.Exists(cmd) ? cmd : null;
    }

    private static string Describe(DiscoveredService file) =>
        $"{file.Lane} host '{file.ExecutablePath ?? "unknown executable"}' (pid {file.Pid}) on http://127.0.0.1:{file.Port}";

    private static bool PathsEqual(string? left, string right) =>
        !string.IsNullOrWhiteSpace(left)
        && PeServiceDiscovery.NormalizeSourceRoot(left!) == PeServiceDiscovery.NormalizeSourceRoot(right);
}

internal sealed record TsHostLaunchResult(bool Success, bool AlreadyRunning, bool StartedProcess, string Message, bool WatcherOwnsStartup = false);
