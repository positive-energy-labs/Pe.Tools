using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Media;

namespace Pe.App.Toolbar;

// A strip WebView is a child of Revit's ribbon window, so whatever its Page draws below the strip is clipped. While the
// strip Page holds the keyboard and shows a [popover] reaching below the strip, the same WebView (no reload) moves into
// this taller window at the same screen origin, above the ribbon and the canvas.
// A child of Revit's main frame, not an owned popup: keyboard focus may only sit in the active window or its children,
// so a popup would take activation from Revit; a child also moves and minimizes with Revit with no tracking code.
internal sealed class StripPopover : IDisposable {
    internal const double MaxHeight = 320; // DIPs, so the canvas below stays mostly visible.
    private const int ChildClipped = 0x46000000; // WS_CHILD | WS_CLIPSIBLINGS | WS_CLIPCHILDREN, shown after placing
    private static readonly nint Top = 0;
    private readonly HwndSource _window;
    private readonly Border _root;
    private readonly nint _frame;
    private readonly nint _strip;
    private readonly int _inset;
    private POINT _origin;
    private int _width;
    private int _height;

    // `webViewWindow` sits `_inset` pixels into `stripWindow` (after the native gear); the popover keeps that slot.
    internal StripPopover(nint stripWindow, nint webViewWindow, Brush? background) {
        this._frame = GetAncestor(stripWindow, 2 /* GA_ROOT */);
        this._strip = stripWindow;
        this._inset = GetWindowRect(stripWindow, out var strip) && GetWindowRect(webViewWindow, out var page)
            ? page.Left - strip.Left
            : 0;
        this._window = new HwndSource(new HwndSourceParameters("Pe.Tools.Toolbar.Popover") {
            ParentWindow = this._frame, WindowStyle = ChildClipped, Width = 1, Height = 1
        });
        this._root = new Border { Background = background };
        this._window.RootVisual = this._root;
        this.Follow();
    }

    internal nint Handle => this._window.Handle;
    internal Brush? Background { set => this._root.Background = value; }

    internal void Host(UIElement page) => this._root.Child = page;

    internal UIElement? Release() {
        var page = this._root.Child;
        this._root.Child = null;
        return page;
    }

    // Re-anchor to the strip slot's current screen origin and width, in the frame's client coordinates.
    internal void Follow() {
        if (!GetWindowRect(this._strip, out var rect)) return;
        this._origin = new POINT { X = rect.Left + this._inset, Y = rect.Top };
        _ = ScreenToClient(this._frame, ref this._origin);
        this._width = rect.Right - rect.Left - this._inset;
        if (this._height > 0) this.Place();
    }

    internal void Show(double height) {
        var scale = GetDpiForWindow(this._window.Handle) / 96.0;
        this._height = (int)Math.Ceiling(Math.Min(height, MaxHeight) * scale);
        this.Place();
    }

    private void Place() =>
        _ = SetWindowPos(this._window.Handle, Top, this._origin.X, this._origin.Y, this._width, this._height,
            0x0010 | 0x0040); // SWP_NOACTIVATE | SWP_SHOWWINDOW, above the ribbon and the canvas

    public void Dispose() {
        this._root.Child = null;
        this._window.Dispose();
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct POINT {
        public int X, Y;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT {
        public int Left, Top, Right, Bottom;
    }

    [DllImport("user32.dll")]
    private static extern nint GetAncestor(nint window, uint flags);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetWindowRect(nint window, out RECT rect);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool ScreenToClient(nint window, ref POINT point);

    [DllImport("user32.dll")]
    private static extern uint GetDpiForWindow(nint window);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetWindowPos(nint window, nint after, int x, int y, int width, int height, uint flags);
}
