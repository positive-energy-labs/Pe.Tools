using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Web.WebView2.Core;

namespace S1Wv2;

/// <summary>
/// The candidate Pe.Revit.WebView core: one hidden, pre-warmed WebView2 overlay per Revit process on a raw Win32
/// owned popup (no WPF HwndHost, no airspace/TabInto focus games). Show moves keyboard focus into the page; Hide
/// returns Win32 focus to the Revit view HWND (AfxFrameOrView*) captured at Show.
/// All members run on Revit's UI thread.
/// </summary>
internal sealed class Overlay : IDisposable {
    internal const string Html = """
        <!doctype html><meta charset="utf-8">
        <style>:root{color-scheme:light dark}html,body{margin:0;height:100%;font:15px system-ui;background:Canvas;color:CanvasText}
        input{width:100%;box-sizing:border-box;font:inherit;padding:12px 14px;border:0;outline:none;background:Field;color:FieldText}</style>
        <input id="q" autocomplete="off" spellcheck="false" placeholder="Type a command (vg) and press Enter">
        <script>
        const q = document.getElementById('q'), w = chrome.webview, at = t => performance.timeOrigin + t;
        let seq = 0;
        w.addEventListener('message', e => {
          if (e.data.kind !== 'show') return;
          seq = e.data.seq; q.value = ''; q.focus();
          requestAnimationFrame(() => w.postMessage({ kind: 'shown', seq,
            focused: document.hasFocus() && document.activeElement === q, t: at(performance.now()) }));
        });
        document.addEventListener('keydown', e => {
          const t = at(e.timeStamp);
          if (e.key === 'Escape') { e.preventDefault(); w.postMessage({ kind: 'esc', seq, t }); return; }
          if (e.key === 'Enter') { e.preventDefault(); w.postMessage({ kind: 'run', seq, cmd: q.value.trim().toLowerCase(), t }); return; }
          w.postMessage({ kind: 'key', seq, key: e.key, inInput: e.target === q, t });
        }, true);
        </script>
        """;

    private const string ClassName = "PeS1Overlay";
    private readonly WndProc _wndProc; // rooted: the native class holds a pointer to it
    private readonly nint _owner;
    private nint _hwnd;
    private CoreWebView2Controller? _controller;
    private nint _origin;
    private bool _shown;
    private int _seq;

    private Overlay(nint owner) {
        this._owner = owner;
        this._wndProc = this.Proc;
    }

    internal CoreWebView2 Core => this._controller!.CoreWebView2;
    internal int Seq => this._seq;
    internal bool IsShown => this._shown;
    /// <summary>Which focus-return path the last Hide took: "origin" (Afx view captured at Show), "mdi" (active MDI
    /// child's view), or "owner" (no view found; Revit main window).</summary>
    internal string LastReturn { get; private set; } = "";
    internal string LastHideReason { get; private set; } = "";
    internal event Action? Hidden;

    /// <summary>Create the hidden popup, the controller, and load the page; completes when the page is ready.</summary>
    internal static async Task<Overlay> CreateAsync(nint owner, string userDataFolder) {
        var overlay = new Overlay(owner);
        overlay.CreateWindow();
        var environment = await CoreWebView2Environment.CreateAsync(null, userDataFolder);
        var controller = await environment.CreateCoreWebView2ControllerAsync(overlay._hwnd);
        overlay._controller = controller;
        controller.IsVisible = false;
        overlay.Fit();
        controller.AcceleratorKeyPressed += overlay.OnAccelerator;
        var core = controller.CoreWebView2;
        core.Settings.AreDefaultContextMenusEnabled = false;
        core.Settings.IsStatusBarEnabled = false;
        core.Settings.IsZoomControlEnabled = false;
        core.WebMessageReceived += overlay.OnMessage;
        var loaded = new TaskCompletionSource<bool>();
        core.NavigationCompleted += (_, args) => loaded.TrySetResult(args.IsSuccess);
        core.NavigateToString(Html);
        if (!await loaded.Task) throw new InvalidOperationException("Overlay page failed to load.");
        return overlay;
    }

    private void CreateWindow() {
        var cls = new WndClassEx {
            Size = Marshal.SizeOf<WndClassEx>(),
            WndProc = Marshal.GetFunctionPointerForDelegate(this._wndProc),
            Instance = GetModuleHandle(null),
            ClassName = ClassName
        };
        if (RegisterClassEx(ref cls) == 0 && Marshal.GetLastWin32Error() != 1410 /* ERROR_CLASS_ALREADY_EXISTS */)
            throw new InvalidOperationException($"RegisterClassEx failed: {Marshal.GetLastWin32Error()}");
        // Owned popup: stays above Revit, no taskbar entry, hidden until Show.
        this._hwnd = CreateWindowEx(WS_EX_TOOLWINDOW, ClassName, "Pe overlay", WS_POPUP | WS_CLIPCHILDREN,
            0, 0, 1, 1, this._owner, 0, cls.Instance, 0);
        if (this._hwnd == 0) throw new InvalidOperationException($"CreateWindowEx failed: {Marshal.GetLastWin32Error()}");
    }

    internal void Show() {
        if (this._shown || this._controller is not { } controller) return;
        this._origin = FocusedView();
        // Centered in the owner's upper third, sized at the owner's DPI.
        GetWindowRect(this._owner, out var owner);
        var scale = GetDpiForWindow(this._owner) / 96.0;
        int width = (int)(640 * scale), height = (int)(48 * scale);
        var x = owner.Left + (owner.Right - owner.Left - width) / 2;
        var y = owner.Top + (owner.Bottom - owner.Top) / 4;
        SetWindowPos(this._hwnd, 0, x, y, width, height, SWP_NOZORDER | SWP_NOACTIVATE);
        this._shown = true;
        this._seq++;
        ShowWindow(this._hwnd, SW_SHOW); // activates the popup (same UI thread as Revit's frame)
        controller.IsVisible = true;
        controller.MoveFocus(CoreWebView2MoveFocusReason.Programmatic);
        this.Core.PostWebMessageAsJson($$"""{"kind":"show","seq":{{this._seq}}}""");
    }

    /// <summary>Hide and, unless the user moved elsewhere (blur), hand Win32 focus back to the Revit view.</summary>
    internal void Hide(string reason, bool restoreFocus = true) {
        if (!this._shown) return;
        this._shown = false; // before ShowWindow: hiding re-enters Proc with WM_ACTIVATE(WA_INACTIVE)
        this.LastHideReason = reason;
        ShowWindow(this._hwnd, SW_HIDE);
        if (this._controller is { } controller) controller.IsVisible = false;
        if (restoreFocus) this.LastReturn = ReturnFocus(this._origin, this._owner);
        this.Hidden?.Invoke();
    }

    // The view under the keyboard right now, else the active MDI child's view. 0 when there is no view.
    private static nint FocusedView() {
        var focus = GetFocus();
        return IsView(focus) ? focus : 0;
    }

    private static string ReturnFocus(nint origin, nint owner) {
        if (IsView(origin) && IsWindowVisible(origin) && IsChild(owner, origin)) {
            SetFocus(origin);
            return "origin";
        }
        if (ActiveMdiView(owner) is var view and not 0) {
            SetFocus(view);
            return "mdi";
        }
        SetFocus(owner);
        return "owner";
    }

    internal static nint ActiveMdiView(nint owner) {
        var mdi = FindDescendant(owner, w => ClassOf(w) == "MDIClient");
        var child = mdi == 0 ? 0 : SendMessage(mdi, WM_MDIGETACTIVE, 0, 0);
        return child == 0 ? 0 : FindDescendant(child, w => IsView(w) && IsWindowVisible(w));
    }

    internal static bool IsView(nint window) =>
        window != 0 && ClassOf(window).StartsWith("AfxFrameOrView", StringComparison.Ordinal);

    internal static string ClassOf(nint window) {
        var name = new StringBuilder(128);
        return GetClassName(window, name, name.Capacity) == 0 ? "" : name.ToString();
    }

    private static nint FindDescendant(nint parent, Func<nint, bool> match) {
        nint found = 0;
        EnumChildWindows(parent, (w, _) => {
            if (!match(w)) return true;
            found = w;
            return false;
        }, 0);
        return found;
    }

    // Native Esc: independent of the page's JS. Esc maps to no character, so WebView2 reports it here.
    private void OnAccelerator(object? sender, CoreWebView2AcceleratorKeyPressedEventArgs args) {
        if (args.VirtualKey != 0x1B || args.KeyEventKind != CoreWebView2KeyEventKind.KeyDown) return;
        args.Handled = true;
        this.Hide("esc-native");
    }

    private void OnMessage(object? sender, CoreWebView2WebMessageReceivedEventArgs args) =>
        this.Message?.Invoke(args.WebMessageAsJson);

    internal event Action<string>? Message;

    private void Fit() {
        if (this._controller is null) return;
        GetClientRect(this._hwnd, out var rect);
        this._controller.Bounds = new System.Drawing.Rectangle(0, 0, rect.Right - rect.Left, rect.Bottom - rect.Top);
    }

    private nint Proc(nint hwnd, uint msg, nint wParam, nint lParam) {
        switch (msg) {
        case WM_SIZE:
            this.Fit();
            break;
        case WM_ACTIVATE when (wParam & 0xFFFF) == 0 && this._shown:
            // Blur: the user activated something else; do not steal focus back from it.
            this.Hide("blur", restoreFocus: false);
            break;
        }
        return DefWindowProc(hwnd, msg, wParam, lParam);
    }

    public void Dispose() {
        this._shown = false;
        if (this._controller is { } controller) {
            this._controller = null;
            controller.CoreWebView2.WebMessageReceived -= this.OnMessage;
            controller.AcceleratorKeyPressed -= this.OnAccelerator;
            controller.Close();
        }
        if (this._hwnd != 0) DestroyWindow(this._hwnd);
        this._hwnd = 0;
        UnregisterClass(ClassName, GetModuleHandle(null));
    }

    private delegate nint WndProc(nint hwnd, uint msg, nint wParam, nint lParam);
    private delegate bool EnumProc(nint hwnd, nint param);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct WndClassEx {
        public int Size, Style;
        public nint WndProc;
        public int ClsExtra, WndExtra;
        public nint Instance, Icon, Cursor, Background;
        public string? MenuName, ClassName;
        public nint IconSm;
    }

    internal struct Rect { public int Left, Top, Right, Bottom; }

    private const int WS_EX_TOOLWINDOW = 0x80;
    private const uint WS_POPUP = 0x80000000, WS_CLIPCHILDREN = 0x02000000;
    private const uint SWP_NOZORDER = 0x4, SWP_NOACTIVATE = 0x10;
    private const int SW_HIDE = 0, SW_SHOW = 5;
    private const uint WM_SIZE = 0x5, WM_ACTIVATE = 0x6, WM_MDIGETACTIVE = 0x229;

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern ushort RegisterClassEx(ref WndClassEx cls);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool UnregisterClass(string name, nint instance);
    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern nint CreateWindowEx(int exStyle, string cls, string title, uint style, int x, int y, int w, int h,
        nint parent, nint menu, nint instance, nint param);
    [DllImport("user32.dll")] private static extern bool DestroyWindow(nint hwnd);
    [DllImport("user32.dll")] private static extern nint DefWindowProc(nint hwnd, uint msg, nint wParam, nint lParam);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern nint GetModuleHandle(string? name);
    [DllImport("user32.dll")] private static extern bool ShowWindow(nint hwnd, int cmd);
    [DllImport("user32.dll")] private static extern bool SetWindowPos(nint hwnd, nint after, int x, int y, int w, int h, uint flags);
    [DllImport("user32.dll")] private static extern bool GetWindowRect(nint hwnd, out Rect rect);
    [DllImport("user32.dll")] private static extern bool GetClientRect(nint hwnd, out Rect rect);
    [DllImport("user32.dll")] private static extern uint GetDpiForWindow(nint hwnd);
    [DllImport("user32.dll")] internal static extern nint GetFocus();
    [DllImport("user32.dll")] internal static extern nint SetFocus(nint hwnd);
    [DllImport("user32.dll")] private static extern bool IsChild(nint parent, nint hwnd);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(nint hwnd);
    [DllImport("user32.dll")] private static extern nint SendMessage(nint hwnd, uint msg, nint wParam, nint lParam);
    [DllImport("user32.dll")] private static extern bool EnumChildWindows(nint parent, EnumProc proc, nint param);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(nint hwnd, StringBuilder name, int capacity);
}
