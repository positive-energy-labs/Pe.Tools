using System.Diagnostics;
using System.Reflection;
using System.Text.Json;

internal static class LauncherFixture {
    private static int Main(string[] args) {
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
        var name = Path.GetFileName(Environment.ProcessPath);
        if (name == "Pe.Host.exe") return Pe.Launcher.Host.Main(args);
        if (name == "pea.exe") return Pe.Launcher.Pea.Main(args);
        try {
            return Pe.Host.Tray.InstalledTray.ActivateAsync(args[3], args[4] == "--open-installed").GetAwaiter().GetResult();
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
            File.AppendAllLines(Environment.GetEnvironmentVariable("PE_FIXTURE_WINDOW_LOG")!, [destination]);
            return Task.FromResult(0);
        }
    }

    // The fixture only exercises top-level installed activation, which has no custom tray route.
    internal static class TrayContext {
        internal static bool TryGetWindowUrl(string candidate, string origin, out string canonical) =>
            throw new NotSupportedException();
    }
}
