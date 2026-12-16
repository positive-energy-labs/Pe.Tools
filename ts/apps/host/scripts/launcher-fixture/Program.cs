using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Text.Json;

internal static class LauncherFixture {
    private static int Main(string[] args) {
        if (args is ["--hold-exclusive-wildcard"]) {
            using var listener = new TcpListener(IPAddress.Any, 0) { ExclusiveAddressUse = true };
            listener.Start();
            Console.WriteLine(((IPEndPoint)listener.LocalEndpoint).Port);
            using var client = listener.AcceptTcpClient();
            client.GetStream().Write("wildcard owner"u8);
            return 0;
        }
        if (args.Length == 2 && args[0] == "--resolve-port") {
            Console.WriteLine(Pe.Launcher.Host.ResolvePort(int.Parse(args[1])));
            return 0;
        }
        if (args.Length == 1 && args[0] == "--probe-launcher-flags") {
            Console.WriteLine(JsonSerializer.Serialize(new {
                hostJobFlags = Pe.Launcher.Launcher.JobLimitFlags(true),
                peaJobFlags = Pe.Launcher.Launcher.JobLimitFlags(false),
                breakawayCreationFlags = Pe.Launcher.Launcher.BreakawayCreationFlags,
                breakawayCommandLine = Pe.Launcher.Launcher.BuildCommandLine(
                    @"C:\Program Files\pe-revit.exe",
                    ["update", "apply", "a\"b", @"C:\dir with space\"]
                ),
            }));
            return 0;
        }
        if (args.Length > 0 && args[0] == "--parent-pid") {
            using var tray = new Pe.Host.Tray.TraySingleton(Pe.Host.Tray.TrayLaunch.Parse(args));
            _ = tray.ListenAsync(_ => { });
            Console.ReadLine(); // the server releases its tray by closing stdin
            return 0;
        }
        var name = Path.GetFileName(Environment.ProcessPath);
        if (name == "Pe.Host.exe") return Pe.Launcher.Host.Main(args);
        if (name == "pea.exe") return Pe.Launcher.Pea.Main(args);
        try {
            return Pe.Host.Tray.InstalledTray.ActivateAsync(args[3], args[4] == "--open-installed", args[5]).GetAwaiter().GetResult();
        } catch (Exception error) {
            Console.Error.WriteLine(error.Message);
            return 1;
        }
    }
}

namespace Pe.Launcher {
    // The Windows fixture covers the Win32 Job Object. Linux runs the same launch and stdin code.
    internal sealed class ChildLifetime : IDisposable {
        internal ChildLifetime(bool allowBreakaway = false) {
            if (Environment.GetEnvironmentVariable("PE_FIXTURE_JOB_LOG") is { Length: > 0 } log)
                File.AppendAllText(log, $"{Path.GetFileName(Environment.ProcessPath)}:{allowBreakaway}\n");
        }
        internal void Bind(Process node) {
            if (Environment.GetEnvironmentVariable("PE_FIXTURE_JOB_LOG") is { Length: > 0 } log)
                File.AppendAllText(log, $"bind:{node.Id}\n");
        }
        public void Dispose() { }
    }
}

namespace Pe.Host.Tray {
    internal static class PwaLauncher {
        internal static Task<int> LaunchWindowAsync(string destination) {
            File.WriteAllText(Path.Combine(Environment.GetEnvironmentVariable("PE_FIXTURE_WINDOW_LOG")!,
                Environment.ProcessId.ToString()), destination);
            return Task.FromResult(0);
        }
    }

    // The fixture only exercises top-level installed activation, which has no custom tray route.
    internal static class TrayContext {
        internal static bool TryGetWindowUrl(string candidate, string origin, out string canonical) =>
            throw new NotSupportedException();
    }
}
