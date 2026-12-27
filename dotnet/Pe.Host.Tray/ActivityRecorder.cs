using Microsoft.Win32;
using Pe.Shared.Product;
using System.ComponentModel;
using System.Text.Json;
using System.Threading.Channels;

namespace Pe.Host.Tray;

internal sealed class ActivityRecorder : IDisposable {
    private readonly string _pausePath = Path.Combine(ProductRuntimeLayout.Current.RootPath, "activity.paused");
    private readonly ToolStripMenuItem _toggle = new();
    private readonly System.Windows.Forms.Timer _timer = new() { Interval = 5000 };
    private readonly Channel<string> _lines = Channel.CreateBounded<string>(new BoundedChannelOptions(2) {
        FullMode = BoundedChannelFullMode.DropOldest, SingleReader = true
    });
    private readonly NotifyIcon _icon;
    private readonly CancellationToken _stop;
    private readonly ActivitySampler _sampler = new();
    private Guid _session;
    private long _sequence;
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
        _toggle.Text = enabled ? "Stop local activity recording (window titles, web addresses, microphone and camera use)" : "Resume local activity recording";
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
            Emit(_sampler.Observe(at, _locked), at);
        } catch (Exception e) when (e is Win32Exception or InvalidOperationException or ArgumentException
                                             or NotSupportedException or System.Security.SecurityException
                                             or IOException or UnauthorizedAccessException) {
            Emit(new { kind = "gap" });
        }
    }

    private void Emit(object value, long? sampledAt = null) {
        var json = JsonSerializer.Serialize(new {
            source = "tray", session = _session, sequence = ++_sequence,
            at = sampledAt ?? DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), @event = value
        });
        _lines.Writer.TryWrite("activity " + json);
    }

    private async Task SendAsync() {
        try {
            while (await _lines.Reader.WaitToReadAsync())
                while (_lines.Reader.TryRead(out var line)) Console.WriteLine(line);
        } catch (IOException) { }
    }

    public void Dispose() {
        if (_disposed) return;
        _disposed = true;
        SystemEvents.SessionSwitch -= OnSessionSwitch;
        _timer.Dispose();
        if (_recording) Emit(new { kind = "stop" });
        _lines.Writer.TryComplete();
    }
}
