using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Media;
using Panel = System.Windows.Controls.Panel;

namespace Pe.App.Toolbar;

// A strip WebView is a child of Revit's ribbon window, so whatever its Page draws below the strip is clipped. While the
// strip Page holds the keyboard and shows a [popover] reaching below the strip, the same WebView (no reload) moves into
// this taller window at the same screen origin, above the ribbon and the canvas.
// A child of Revit's main frame, not an owned popup: keyboard focus may only sit in the active window or its children,
// so a popup would take activation from Revit; a child also moves and minimizes with Revit with no tracking code.
internal sealed class StripPopover {
    private const double MaxHeight = 320; // DIPs, so the canvas below stays mostly visible.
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

    private StripPopover(nint stripWindow, int inset, Brush? background) {
        this._frame = GetAncestor(stripWindow, 2 /* GA_ROOT */);
        this._strip = stripWindow;
        this._inset = inset;
        this._window = new HwndSource(new HwndSourceParameters("Pe.Tools.Toolbar.Popover") {
            ParentWindow = this._frame, WindowStyle = ChildClipped, Width = 1, Height = 1
        });
        try {
            this._root = new Border { Background = background };
            this._window.RootVisual = this._root;
            this.Follow();
        } catch {
            this._window.Dispose(); // nobody owns the window until the constructor returns
            throw;
        }
    }

    internal Brush? Background { set => this._root.Background = value; }

    // Moves `page` (whose window is `webViewWindow`) out of its ribbon `slot` into a new popover `height` DIPs tall,
    // keeping its slot in `stripWindow`. One step: if any part fails, the page is back in its slot and the error rethrown.
    internal static StripPopover Lift(nint stripWindow, nint webViewWindow, Panel slot, UIElement page, Brush? background,
        double height) {
        // Measured before the move: once out of the slot, WPF parks the page's window elsewhere.
        var inset = GetWindowRect(stripWindow, out var strip) && GetWindowRect(webViewWindow, out var view)
            ? view.Left - strip.Left
            : 0;
        slot.Children.Remove(page);
        StripPopover? popover = null;
        try {
            popover = new StripPopover(stripWindow, inset, background);
            if (!popover.Show(height)) throw new InvalidOperationException("Windows did not place the toolbar popover.");
            popover._root.Child = page;
            return popover;
        } catch {
            popover?.Drop(null);
            slot.Children.Add(page);
            throw;
        }
    }

    // Returns the page to `slot` (none when the page is going away) and closes the window.
    internal void Drop(Panel? slot) {
        try {
            var page = this._root.Child;
            this._root.Child = null;
            if (slot is not null && page is not null) slot.Children.Add(page);
        } finally {
            this._window.Dispose();
        }
    }

    // Gives `webViewWindow` the keyboard, so a lift or drop keeps the Page's caret. Never takes the OS foreground:
    // SetFocus activates the window's top-level parent, so it runs only while that Revit window is already the
    // foreground app, checked at the last moment (the owner types in other apps while Revit works).
    internal static bool KeepFocus(nint webViewWindow) =>
        KeepFocus(webViewWindow, window => GetAncestor(window, 2 /* GA_ROOT */), GetForegroundWindow, SetFocus);

    // The decision with its Win32 calls passed in, so a test can drive it without a real foreground window.
    internal static bool KeepFocus(nint webViewWindow, Func<nint, nint> root, Func<nint> foreground,
        Func<nint, nint> setFocus) {
        var revit = root(webViewWindow);
        if (revit == 0 || foreground() != revit) return false;
        _ = setFocus(webViewWindow);
        return true;
    }

    // Re-anchor to the strip slot's current screen origin and width, in the frame's client coordinates.
    internal void Follow() {
        if (!GetWindowRect(this._strip, out var rect)) return;
        this._origin = new POINT { X = rect.Left + this._inset, Y = rect.Top };
        _ = ScreenToClient(this._frame, ref this._origin);
        this._width = rect.Right - rect.Left - this._inset;
        if (this._height > 0) _ = this.Place();
    }

    // Whether Windows placed the window `height` DIPs tall, shown above the ribbon and the canvas.
    internal bool Show(double height) {
        var scale = GetDpiForWindow(this._window.Handle) / 96.0;
        this._height = (int)Math.Ceiling(Math.Min(height, MaxHeight) * scale);
        return this.Place();
    }

    private bool Place() =>
        SetWindowPos(this._window.Handle, Top, this._origin.X, this._origin.Y, this._width, this._height,
            0x0010 | 0x0040); // SWP_NOACTIVATE | SWP_SHOWWINDOW, above the ribbon and the canvas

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
    private static extern nint GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern nint SetFocus(nint window);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetWindowPos(nint window, nint after, int x, int y, int width, int height, uint flags);
}
