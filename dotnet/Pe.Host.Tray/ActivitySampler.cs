using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

namespace Pe.Host.Tray;

internal sealed class ActivitySampler {
    private const uint IdleMs = 5 * 60 * 1000;
    private readonly ActivityDetail _detail = new();
    private uint? _lastInputTick;
    private long _lastInputMs;

    internal object Observe(long at, bool locked) {
        var capture = ActivityCapture.Read();
        if (locked) return new { kind = "locked", capture };
        var desktop = OpenInputDesktop(0, false, 1);
        if (desktop == 0) return new { kind = "gap" };
        try {
            var name = new StringBuilder(128);
            if (!GetUserObjectInformation(desktop, 2, name, name.Capacity * sizeof(char), out _) ||
                !string.Equals(name.ToString(), "Default", StringComparison.OrdinalIgnoreCase))
                return new { kind = "gap" };
        } finally { _ = CloseDesktop(desktop); }

        var last = new LastInputInfo { Size = (uint)Marshal.SizeOf<LastInputInfo>() };
        if (!GetLastInputInfo(ref last)) return new { kind = "gap" };
        var age = unchecked((uint)Environment.TickCount - last.Tick);
        if (_lastInputTick != last.Tick || _lastInputMs > at) {
            _lastInputTick = last.Tick;
            _lastInputMs = at - age;
        }
        if (age >= IdleMs && capture.Length == 0) return new { kind = "idle", lastInputMs = _lastInputMs, capture };
        var window = GetForegroundWindow();
        if (window == 0 || GetWindowThreadProcessId(window, out var pid) == 0 || pid <= 0)
            return new { kind = "gap" };
        using var process = Process.GetProcessById(pid);
        var app = process.ProcessName;
        var start = new DateTimeOffset(process.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds();
        var title = new StringBuilder(513);
        _ = GetWindowText(window, title, title.Capacity);
        if (window != GetForegroundWindow() || GetWindowThreadProcessId(window, out var current) == 0 || current != pid)
            return new { kind = "gap" };
        return new {
            kind = "foreground", lastInputMs = _lastInputMs,
            app = app[..Math.Min(app.Length, 128)], pid, processStartMs = start, title = title.ToString(),
            detail = _detail.Read(window, app, title.ToString()), capture
        };
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct LastInputInfo { internal uint Size; internal uint Tick; }

    [DllImport("user32.dll")] private static extern bool GetLastInputInfo(ref LastInputInfo info);
    [DllImport("user32.dll")] private static extern nint GetForegroundWindow();
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(nint window, out int pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(nint window, StringBuilder text, int length);
    [DllImport("user32.dll")] private static extern nint OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll")] private static extern bool CloseDesktop(nint desktop);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern bool GetUserObjectInformation(nint handle, int index, StringBuilder name, int length, out int required);
}
