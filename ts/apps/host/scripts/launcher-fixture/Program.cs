using System.Diagnostics;

internal static class LauncherFixture {
    private static int Main(string[] args) {
        if (Path.GetFileName(Environment.ProcessPath) == "Pe.Host.exe") return Pe.Launcher.Host.Main(args);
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
        internal void Bind(Process node) { }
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
