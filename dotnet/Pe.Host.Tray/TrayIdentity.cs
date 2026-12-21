using System.Runtime.InteropServices;

namespace Pe.Host.Tray;

internal static class TrayIdentity {
    internal static string AppUserModelId(TrayLaunch launch) => launch.IsDev
        ? "PositiveEnergy.PeTools.Tray.Dev." + launch.ProfileKey["dev-".Length..]
        : "PositiveEnergy.PeTools.Tray";

    internal static void Apply(TrayLaunch launch) => SetCurrentProcessExplicitAppUserModelID(AppUserModelId(launch));

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    private static extern int SetCurrentProcessExplicitAppUserModelID(string appId);
}
