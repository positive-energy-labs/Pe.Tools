using Microsoft.Win32;

namespace Pe.Host.Tray;

internal static class ActivityCapture {
    private const string Store =
        @"Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\";

    internal sealed record Use(string device, string app);

    internal static Use[] Read() {
        List<Use> uses = [];
        foreach (var (device, capability) in new[] { ("microphone", "microphone"), ("camera", "webcam") }) {
            using var packaged = Registry.CurrentUser.OpenSubKey(Store + capability);
            using var loose = packaged?.OpenSubKey("NonPackaged");
            foreach (var (root, isPackaged) in new[] { (packaged, true), (loose, false) }) {
                if (root is null) continue;
                foreach (var name in root.GetSubKeyNames()) {
                    using var key = root.OpenSubKey(name);
                    if (key?.GetValue("LastUsedTimeStart") is long start && start != 0 &&
                        key.GetValue("LastUsedTimeStop") is long stop && stop == 0)
                        uses.Add(new(device, ActivityDetailRules.CaptureApp(name, isPackaged)));
                }
            }
        }
        return uses.Distinct().Take(16).ToArray();
    }
}
