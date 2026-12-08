using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Threading;
using Autodesk.Revit.Attributes;
using Autodesk.Revit.DB;
using Autodesk.Revit.UI;
using Autodesk.Revit.UI.Events;
using Newtonsoft.Json.Linq;
using Pe.Revit.Loader;
using Pe.Revit.Tasks;

namespace S1Wv2;

/// <summary>
/// Spike J-G0-S1 payload. Pre-warms the overlay on first Idling, then (once a view is active and Revit is foreground)
/// self-drives the measurement with injected keystrokes and writes %TEMP%\pe-s1-wv2.json (override: PE_S1_OUT).
/// The "S1 Run" ribbon button re-runs it.
/// </summary>
public sealed class AppCore : IPePayload {
    internal static AppCore? Current;
    private UIControlledApplication? _app;
    private RevitTaskQueue? _queue;
    private Overlay? _overlay;
    private bool _autorun = true;
    internal bool Running;
    internal Dispatcher? Ui;
    internal JObject Prewarm = new();

    public void Startup(PePayloadContext context) {
        Current = this;
        this._app = context.Application;
        this._queue = new RevitTaskQueue(context.Application);
        var target = context.Commands.Bind("s1.run", typeof(CmdS1Run));
        context.Application.CreateRibbonPanel("S1 Spike").AddItem(
            new PushButtonData("S1Wv2.Run", "S1\nRun", target.AssemblyPath, target.ClassName));
        context.Application.Idling += this.OnIdling;
        Harness.Log("startup");
    }

    private void OnIdling(object? sender, IdlingEventArgs args) {
        if (sender is not UIApplication app) return;
        this.Ui ??= Dispatcher.CurrentDispatcher;
        if (this._overlay is null && !this.Prewarm.ContainsKey("startedMs")) {
            this.Prewarm["startedMs"] = 0;
            var owner = app.MainWindowHandle;
            _ = this.Ui.InvokeAsync(() => this.StartPrewarm(owner)); // run under the dispatcher's sync context
        }
        if (!this._autorun) return;
        args.SetRaiseWithoutDelay(); // keep ticking until the autorun preconditions hold, then go quiet
        if (this._overlay is null || app.ActiveUIDocument?.ActiveView is null) return;
        this._autorun = false;
        this.Start(app);
    }

    private async Task StartPrewarm(nint owner) {
        var clock = Stopwatch.StartNew();
        try {
            var folder = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "Pe.Tools", "spikes", "s1-wv2", "WebView2");
            var overlay = await Overlay.CreateAsync(owner, folder);
            this.Prewarm["coldReadyMs"] = clock.Elapsed.TotalMilliseconds;
            this.Prewarm["browserVersion"] = overlay.Core.Environment.BrowserVersionString;
            this._overlay = overlay;
            Harness.Log($"prewarm ready in {clock.Elapsed.TotalMilliseconds:F1} ms ({overlay.Core.Environment.BrowserVersionString})");
        } catch (Exception error) {
            this.Prewarm["error"] = error.ToString();
            Harness.Log($"prewarm failed: {error}");
        }
    }

    internal void Start(UIApplication app) {
        if (this.Running || this._overlay is not { } overlay || this._queue is not { } queue || this.Ui is not { } ui) return;
        this.Running = true;
        var harness = new Harness(app.MainWindowHandle, overlay, queue, this.Prewarm);
        _ = ui.InvokeAsync(async () => {
            try { await harness.RunAsync(); } catch (Exception error) { Harness.Log($"harness failed: {error}"); } finally {
                this.Running = false;
            }
        });
    }

    public void Shutdown() {
        var clock = Stopwatch.StartNew();
        if (this._app is { } app) app.Idling -= this.OnIdling;
        try {
            this._overlay?.Dispose();
            this._overlay = null;
            this._queue?.Dispose();
            this._queue = null;
            Harness.Log($"shutdown disposed cleanly in {clock.Elapsed.TotalMilliseconds:F1} ms");
        } catch (Exception error) {
            Harness.Log($"shutdown dispose threw: {error}");
        }
        Current = null;
    }
}

[Transaction(TransactionMode.Manual)]
public sealed class CmdS1Run : IExternalCommand {
    public Result Execute(ExternalCommandData data, ref string message, ElementSet elements) {
        AppCore.Current?.Start(data.Application);
        return Result.Succeeded;
    }
}

/// <summary>
/// Three phases, every timestamp from one instrument per claim:
/// A warm show -> first injected keystroke received by the page (Stopwatch, C# side; includes the page->host
///   message hop, so an upper bound);
/// B Esc -> focus lands on AfxFrameOrView* and an injected "VV" opens Visibility/Graphics (behavioral proof);
/// C Enter "vg" in the page -> RevitTaskQueue admission -> PostCommand(VisibilityOrGraphics), with the
///   whole span on one Stopwatch (QPC): stamped just before the Enter SendInput, then at host receipt and at
///   admission. Revit's own dialog-open time is reported separately.
/// </summary>
internal sealed class Harness(nint main, Overlay overlay, RevitTaskQueue queue, JObject prewarm) {
    private const int RepsA = 20, RepsB = 10, RepsC = 10;
    private static readonly string Out = Environment.GetEnvironmentVariable("PE_S1_OUT") is { Length: > 0 } path
        ? path : Path.Combine(Path.GetTempPath(), "pe-s1-wv2.json");
    private static readonly RevitCommandId Vg = RevitCommandId.LookupPostableCommandId(PostableCommand.VisibilityOrGraphics);
    private readonly Stopwatch _clock = Stopwatch.StartNew();
    private readonly Dictionary<string, TaskCompletionSource<(JObject Message, double At)>> _waits = new();
    private JObject? _run; // the in-flight Phase C record, stamped by the message handler and the queued delegate
    private Task<RevitTaskResult<Nothing>>? _runTask;

    internal static void Log(string line) {
        try { File.AppendAllText(Path.ChangeExtension(Out, ".log"), $"{DateTime.Now:HH:mm:ss.fff} {line}\r\n"); } catch { }
    }

    private double Now => this._clock.Elapsed.TotalMilliseconds;

    internal async Task RunAsync() {
        overlay.Message += this.OnMessage;
        var result = new JObject {
            ["spike"] = "J-G0-S1 s1-wv2",
            ["startedUtc"] = DateTime.UtcNow.ToString("O"),
            ["revitProcessId"] = Environment.ProcessId,
            ["prewarm"] = prewarm
        };
        try {
            Log($"run start -> {Out}");
            if (!await this.EnsureForeground()) {
                result["error"] = "Revit never became the foreground window; injected keys would go elsewhere.";
                return;
            }
            result["A_warmShowToKey"] = await this.PhaseA();
            result["B_escThenVV"] = await this.PhaseB();
            result["C_enterToPostCommand"] = await this.PhaseC();
        } catch (Exception error) {
            result["error"] = error.ToString();
        } finally {
            overlay.Message -= this.OnMessage;
            result["verdict"] = Verdict(result);
            File.WriteAllText(Out, result.ToString());
            Log($"run done: {result["verdict"]}");
        }
    }

    private async Task<JObject> PhaseA() {
        var reps = new JArray();
        for (var i = 0; i < RepsA; i++) {
            await this.FocusCanvas();
            var shown = this.Expect("shown");
            var key = this.Expect("key");
            var t0 = this.Now;
            overlay.Show();
            var showMs = this.Now - t0;
            Keys.Send(Keys.K); // immediately: the felt proposition is "type right after the trigger"
            var gotKey = await Done(key, 1000);
            var gotShown = await Done(shown, 1000);
            var rep = new JObject {
                ["showCallMs"] = showMs,
                ["showMoveMs"] = overlay.LastShowSplit.MoveMs,
                ["showMoveFocusMs"] = overlay.LastShowSplit.FocusMs,
                ["firstFrameFocusedMs"] = gotShown ? shown.Result.At - t0 : null,
                ["pageFocused"] = gotShown ? shown.Result.Message["focused"] : null,
                ["firstKeyMs"] = gotKey ? key.Result.At - t0 : null,
                ["keyInInput"] = gotKey ? key.Result.Message["inInput"] : null
            };
            rep["escFocus"] = await this.EscAndCheck();
            reps.Add(rep);
            Log($"A{i}: {rep.ToString(Newtonsoft.Json.Formatting.None)}");
        }
        return Summarize(reps, ("firstKeyMs", 30), ("firstFrameFocusedMs", 30));
    }

    private async Task<JObject> PhaseB() {
        var reps = new JArray();
        for (var i = 0; i < RepsB; i++) {
            await this.FocusCanvas();
            var shown = this.Expect("shown");
            overlay.Show();
            await Done(shown, 1000);
            var rep = new JObject { ["escFocus"] = await this.EscAndCheck() };
            var t = this.Now;
            Keys.Send(Keys.V, Keys.V);
            var dialog = await this.WaitDialog(3000);
            rep["vvOpenedVg"] = dialog != 0;
            rep["vvToDialogMs"] = dialog != 0 ? this.Now - t : null;
            rep["afterDialogFocus"] = await this.CloseDialog(dialog);
            reps.Add(rep);
            Log($"B{i}: {rep.ToString(Newtonsoft.Json.Formatting.None)}");
        }
        return Summarize(reps);
    }

    private async Task<JObject> PhaseC() {
        var reps = new JArray();
        for (var i = 0; i < RepsC; i++) {
            await this.FocusCanvas();
            var shown = this.Expect("shown");
            overlay.Show();
            await Done(shown, 1000);
            var rep = this._run = new JObject();
            // Type "vg" and wait for the page to echo both keys, so the Enter stamp below times Enter alone.
            foreach (var k in new[] { Keys.V, Keys.G }) {
                var typed = this.Expect("key");
                Keys.Send(k);
                await Done(typed, 1000);
            }
            var ran = this.Expect("run");
            rep["enterSentMs"] = this.Now; // same Stopwatch (QPC) as recvMs/admitMs: one clock for Claim 2
            Keys.Send(Keys.Enter);
            rep["runReceived"] = await Done(ran, 1000);
            if (this._runTask is { } queued && await Done(queued, 3000)) {
                rep["queueOutcome"] = queued.Result.Outcome.ToString();
                var recv = (double)rep["recvMs"]!;
                rep["recvToExecMs"] = (double?)rep["execMs"] - recv;
                rep["recvToPostedMs"] = (double?)rep["postedMs"] - recv;
            }
            if (rep["admitMs"] is { } admit) {
                var sent = (double)rep["enterSentMs"]!;
                rep["enterToRecvMs"] = (double?)rep["recvMs"] - sent;
                rep["enterToAdmitMs"] = (double)admit - sent;
            }
            var dialog = await this.WaitDialog(5000);
            rep["dialogOpened"] = dialog != 0;
            if (dialog != 0 && rep["postedMs"] is { } posted) rep["postedToDialogMs"] = this.Now - (double)posted;
            rep["afterDialogFocus"] = await this.CloseDialog(dialog);
            // Keep only the deltas; absolute clock values are meaningless across runs.
            foreach (var name in new[] { "enterSentMs", "recvMs", "admitMs", "execMs", "postedMs" }) rep.Remove(name);
            reps.Add(rep);
            this._run = null;
            this._runTask = null;
            Log($"C{i}: {rep.ToString(Newtonsoft.Json.Formatting.None)}");
        }
        return Summarize(reps, ("enterToAdmitMs", 5), ("enterToRecvMs", 5), ("recvToAdmitMs", 5), ("recvToPostedMs", 5));
    }

    private void OnMessage(string json) {
        var at = this.Now;
        var message = JObject.Parse(json);
        var kind = (string?)message["kind"] ?? "";
        if (kind == "esc") overlay.Hide("esc-js");
        if (kind == "run" && this._run is { } run && (string?)message["cmd"] == "vg") {
            run["recvMs"] = at;
            this._runTask = queue.RunForResult(ctx => {
                run["execMs"] = this.Now;
                ctx.Application!.PostCommand(Vg);
                run["postedMs"] = this.Now;
            }, new RevitRunOptions { Label = "s1.vg" });
            run["admitMs"] = this.Now;
            run["recvToAdmitMs"] = this.Now - at;
            overlay.Hide("post-action"); // after admission so the hide cost is not counted in it
            run["hideReturn"] = overlay.LastReturn;
        }
        if (this._waits.Remove(kind, out var wait)) wait.TrySetResult((message, at));
    }

    private Task<(JObject Message, double At)> Expect(string kind) {
        // Async continuations: the harness must not run inside WebView2's message callback.
        var wait = new TaskCompletionSource<(JObject, double)>(TaskCreationOptions.RunContinuationsAsynchronously);
        this._waits[kind] = wait;
        return wait.Task;
    }

    private static async Task<bool> Done(Task task, int ms) => await Task.WhenAny(task, Task.Delay(ms)) == task;

    private async Task<JObject> EscAndCheck() {
        var t = this.Now;
        Keys.Send(Keys.Esc);
        await this.Until(() => !overlay.IsShown, 1000);
        var hidden = !overlay.IsShown;
        var hideMs = this.Now - t;
        await Task.Delay(50); // let Revit process the focus change before reading it
        return new JObject {
            ["hidden"] = hidden, ["hideMs"] = hidden ? hideMs : null, ["by"] = overlay.LastHideReason,
            ["return"] = overlay.LastReturn, ["onView"] = this.OnView()
        };
    }

    private bool OnView() => Native.GetForegroundWindow() == main && Overlay.IsView(Overlay.GetFocus());

    private async Task FocusCanvas() {
        if (this.OnView()) return;
        if (Overlay.ActiveMdiView(main) is var view and not 0) Overlay.SetFocus(view);
        await this.Until(this.OnView, 500);
        await Task.Delay(50);
    }

    // Visibility/Graphics is a modal owned by Revit's UI thread; English title assumed. Revit 2026 titles it
    // "Visibility/Graphic Overrides for <view>" (observed 2026-12-08), so match the shared stem.
    private async Task<nint> WaitDialog(int ms) {
        nint found = 0;
        await this.Until(() => {
            var w = Native.GetForegroundWindow();
            if (w == main || w == 0 || Native.GetWindowThreadProcessId(w, out _) != Native.GetCurrentThreadId()) return false;
            if (!Native.Title(w).Contains("Visibility/Graphic",StringComparison.OrdinalIgnoreCase)) return false;
            found = w;
            return true;
        }, ms);
        return found;
    }

    private async Task<JObject> CloseDialog(nint dialog) {
        if (dialog == 0) return new JObject { ["skipped"] = "no dialog" };
        await Task.Delay(150);
        Keys.Send(Keys.Esc);
        await this.Until(() => Native.GetForegroundWindow() == main, 3000);
        await Task.Delay(100);
        return new JObject { ["onView"] = this.OnView(), ["focusClass"] = Overlay.ClassOf(Overlay.GetFocus()) };
    }

    private async Task<bool> EnsureForeground() {
        for (var i = 0; i < 60 && Native.GetForegroundWindow() != main; i++) {
            if (i >= 10 && i % 5 == 0) {
                // ponytail: foreground-lock bypass, spike-only; a product hotkey never needs it. A background process
                // cannot take the foreground (the Alt-tap alone lands in the foreground app's queue and was refused on
                // the 2026-12-08 run), so join the foreground thread's input state for the activation call.
                var fg = Native.GetForegroundWindow();
                var fgThread = Native.GetWindowThreadProcessId(fg, out _);
                var self = Native.GetCurrentThreadId();
                var attached = fgThread != 0 && fgThread != self && Native.AttachThreadInput(self, fgThread, true);
                Keys.Send(Keys.Alt);
                Native.BringWindowToTop(main);
                var set = Native.SetForegroundWindow(main);
                if (attached) Native.AttachThreadInput(self, fgThread, false);
                Log($"Revit not foreground (fg '{Native.Title(fg)}'); forced attach={attached} set={set}");
            }
            await Task.Delay(1000);
        }
        return Native.GetForegroundWindow() == main;
    }

    private async Task Until(Func<bool> done, int ms) {
        var end = this.Now + ms;
        while (!done() && this.Now < end) await Task.Delay(1); // ponytail: ~15.6 ms timer granularity; only for waits, never for measured stamps
    }

    private static JObject Summarize(JArray reps, params (string Field, double Limit)[] limits) {
        var summary = new JObject { ["reps"] = reps };
        foreach (var (field, limit) in limits) {
            var values = reps.Select(r => (double?)r[field]).ToList();
            var ok = values.Where(v => v is not null).Select(v => v!.Value).OrderBy(v => v).ToList();
            summary[field] = ok.Count == 0 ? new JObject { ["missing"] = values.Count } : new JObject {
                ["n"] = ok.Count, ["missing"] = values.Count - ok.Count, ["min"] = ok[0], ["p50"] = Pct(ok, 0.5),
                ["p95"] = Pct(ok, 0.95), ["max"] = ok[^1], ["limit"] = limit,
                ["passP95"] = ok.Count == values.Count && Pct(ok, 0.95) < limit,
                ["passMax"] = ok.Count == values.Count && ok[^1] < limit
            };
        }
        return summary;
    }

    private static double Pct(List<double> sorted, double p) => sorted[(int)Math.Ceiling(p * sorted.Count) - 1];

    private static JObject Verdict(JObject result) {
        bool All(string phase, string path) =>
            result[phase]?["reps"] is JArray reps && reps.Count > 0 && reps.All(r => (bool?)r.SelectToken(path) == true);
        return new JObject {
            ["warmKeyUnder30ms_p95"] = result.SelectToken("A_warmShowToKey.firstKeyMs.passP95"),
            ["warmKeyUnder30ms_max"] = result.SelectToken("A_warmShowToKey.firstKeyMs.passMax"),
            ["enterToAdmissionUnder5ms_p95"] = result.SelectToken("C_enterToPostCommand.enterToAdmitMs.passP95"),
            ["enterToAdmissionUnder5ms_max"] = result.SelectToken("C_enterToPostCommand.enterToAdmitMs.passMax"),
            ["admissionUnder5ms_p95"] = result.SelectToken("C_enterToPostCommand.recvToAdmitMs.passP95"),
            ["postedUnder5ms_p95"] = result.SelectToken("C_enterToPostCommand.recvToPostedMs.passP95"),
            ["escReturnsToView_A"] = All("A_warmShowToKey", "escFocus.onView"),
            ["escReturnsToView_B"] = All("B_escThenVV", "escFocus.onView"),
            ["vvLandsInCanvas_B"] = All("B_escThenVV", "vvOpenedVg"),
            ["postActionDialogOpened_C"] = All("C_enterToPostCommand", "dialogOpened"),
            ["focusBackOnViewAfterDialog_C"] = All("C_enterToPostCommand", "afterDialogFocus.onView")
        };
    }
}

internal static class Keys {
    internal const ushort K = 0x4B, V = 0x56, G = 0x47, Enter = 0x0D, Esc = 0x1B, Alt = 0x12;

    internal static void Send(params ushort[] keys) {
        var inputs = keys.SelectMany(k => new[] { Input(k, 0), Input(k, 2 /* KEYEVENTF_KEYUP */) }).ToArray();
        Native.SendInput((uint)inputs.Length, inputs, Marshal.SizeOf<Native.KeyInput>());
    }

    private static Native.KeyInput Input(ushort key, uint flags) => new() { Type = 1, Vk = key, Flags = flags };
}

internal static class Native {
    // INPUT on x64: type (4) + pad (4) + union sized by MOUSEINPUT (32) = 40 bytes.
    [StructLayout(LayoutKind.Explicit, Size = 40)]
    internal struct KeyInput {
        [FieldOffset(0)] public uint Type;
        [FieldOffset(8)] public ushort Vk;
        [FieldOffset(10)] public ushort Scan;
        [FieldOffset(12)] public uint Flags;
        [FieldOffset(16)] public uint Time;
        [FieldOffset(24)] public nint Extra;
    }

    [DllImport("user32.dll")] internal static extern uint SendInput(uint count, KeyInput[] inputs, int size);
    [DllImport("user32.dll")] internal static extern nint GetForegroundWindow();
    [DllImport("user32.dll")] internal static extern bool SetForegroundWindow(nint hwnd);
    [DllImport("user32.dll")] internal static extern bool BringWindowToTop(nint hwnd);
    [DllImport("user32.dll")] internal static extern bool AttachThreadInput(uint from, uint to, bool attach);
    [DllImport("user32.dll")] internal static extern uint GetWindowThreadProcessId(nint hwnd, out uint pid);
    [DllImport("kernel32.dll")] internal static extern uint GetCurrentThreadId();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(nint hwnd, StringBuilder text, int capacity);

    internal static string Title(nint hwnd) {
        var text = new StringBuilder(256);
        return GetWindowText(hwnd, text, text.Capacity) == 0 ? "" : text.ToString();
    }
}
