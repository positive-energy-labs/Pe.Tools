using Microsoft.Win32;
using Pe.Shared.Product;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Threading.Channels;

namespace Pe.Host.Tray;

/// <summary>Installed Tray only. Observe the input desktop, never keys, pointer positions or screenshots.
/// A pause marker is a preference. Host alone writes history.</summary>
internal sealed class ActivityRecorder : IDisposable {
    private const uint IdleMs = 5 * 60 * 1000;
    private readonly string _pausePath = Path.Combine(ProductRuntimeLayout.Current.RootPath, "activity.paused");
    private readonly ToolStripMenuItem _toggle = new();
    private readonly System.Windows.Forms.Timer _timer = new() { Interval = 5000 };
    private readonly Channel<string> _lines = Channel.CreateBounded<string>(new BoundedChannelOptions(2) {
        FullMode = BoundedChannelFullMode.DropOldest, SingleReader = true
    });
    private readonly NotifyIcon _icon;
    private readonly CancellationToken _stop;
    private Guid _session;
    private long _sequence;
    private uint? _lastInputTick;
    private long _lastInputMs;
    private bool _recording;
    private bool _locked;
    private bool _disposed;

    internal string Status => _recording ? " · Recording activity locally" : " · Activity paused";

    internal ActivityRecorder(ContextMenuStrip menu, NotifyIcon icon, CancellationToken stop) {
        _icon = icon;
        _stop = stop;
        menu.Items.Add(_toggle);
        _toggle.Click += (_, _) => Toggle();
        _timer.Tick += (_, _) => Sample();
        // Ensure SystemEvents marshals switches onto the WinForms thread.
        SystemEvents.SessionSwitch += OnSessionSwitch;
        _ = Task.Run(SendAsync);
        try {
            _ = File.GetAttributes(_pausePath);
            SetRecording(false);
        } catch (FileNotFoundException) {
            SetRecording(true);
        } catch (Exception e) when (PreferenceFault(e)) {
            SetRecording(false);
            _toggle.Text = "Activity paused · cannot read preference";
        }
    }

    private static bool PreferenceFault(Exception e) =>
        e is IOException or UnauthorizedAccessException or System.Security.SecurityException;

    private void Toggle() {
        var resume = !_recording;
        if (!resume) SetRecording(false);
        try {
            if (resume) {
                File.Delete(_pausePath);
                SetRecording(true);
            } else {
                using var marker = File.Create(_pausePath);
                marker.Flush(flushToDisk: true);
            }
        } catch (Exception e) when (PreferenceFault(e)) {
            _toggle.Text = "Paused for this session · preference unavailable";
            _icon.ShowBalloonTip(5000, "Pe.Tools activity paused",
                "The preference could not be saved. Check it after restarting Pe.Tools.", ToolTipIcon.Warning);
        }
    }

    private void SetRecording(bool enabled) {
        if (_recording && !enabled) Emit(new { kind = "stop" });
        _recording = enabled;
        _timer.Enabled = enabled;
        _toggle.Text = enabled ? "Stop local activity recording (includes window titles)" : "Resume local activity recording";
        _toggle.Checked = enabled;
        _icon.Text = "Pe.Tools" + Status;
        if (enabled) {
            _session = Guid.NewGuid();
            Sample();
        }
    }

    private void OnSessionSwitch(object sender, SessionSwitchEventArgs args) {
        if (_disposed) return;
        switch (args.Reason) {
            case SessionSwitchReason.SessionLock:
            case SessionSwitchReason.RemoteDisconnect:
            case SessionSwitchReason.ConsoleDisconnect:
                _locked = true;
                break;
            case SessionSwitchReason.SessionUnlock:
            case SessionSwitchReason.RemoteConnect:
            case SessionSwitchReason.ConsoleConnect:
                _locked = false;
                break;
            default:
                return;
        }
        Sample();
    }

    private void Sample() {
        if (!_recording || _stop.IsCancellationRequested || _disposed) return;
        try {
            var at = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            Emit(Observe(at), at);
        } catch (Exception e) when (e is Win32Exception or InvalidOperationException or ArgumentException
                                             or NotSupportedException or System.Security.SecurityException) {
            // Foreground processes and windows can disappear between any two system calls.
            Emit(new { kind = "gap" });
        }
    }

    private object Observe(long at) {
        if (_locked) return new { kind = "locked" };
        // At launch a lock notification may already have passed. Never sample through a secure desktop.
        var desktop = OpenInputDesktop(0, false, 1); // DESKTOP_READOBJECTS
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
        // Reuse the UTC translation of an unchanged input tick. Sampling jitter between
        // the two clocks must never look like a fresh input during a break.
        if (_lastInputTick != last.Tick || _lastInputMs > at) {
            _lastInputTick = last.Tick;
            _lastInputMs = at - age;
        }
        if (age >= IdleMs) return new { kind = "idle", lastInputMs = _lastInputMs };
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
            app = app[..Math.Min(app.Length, 128)], pid, processStartMs = start, title = title.ToString()
        };
    }

    private void Emit(object value, long? sampledAt = null) {
        var json = JsonSerializer.Serialize(new {
            source = "tray", session = _session, sequence = ++_sequence,
            at = sampledAt ?? DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), @event = value
        });
        _lines.Writer.TryWrite("activity " + json);
    }

    // One escaped ASCII line per observation shares Console.Out's synchronized writer with exit reports.
    // Backpressure must never hold the menu, disposal or the parent's EOF path.
    private async Task SendAsync() {
        try {
            await foreach (var line in _lines.Reader.ReadAllAsync()) Console.WriteLine(line);
        } catch (IOException) { } // Owning host is gone.
    }

    public void Dispose() {
        if (_disposed) return;
        _disposed = true;
        SystemEvents.SessionSwitch -= OnSessionSwitch;
        _timer.Dispose();
        if (_recording) Emit(new { kind = "stop" });
        _lines.Writer.TryComplete();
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
