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
    internal const int StripHeight = 68; // DIPs: the strip slot; a popover reaching no further fits it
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

    // What decided one extent: lifted, or the check that returned the Page to its slot.
    internal enum Outcome { Lifted, Fits, StripHidden, NoKeyboard, PlacementRefused, KeyboardLost }

    // The Page's latest extent (design rule 1). Each report replaces the height and queues at most one apply; the
    // apply reads the height when it runs, so a report already replaced (a close after an open) never lifts anything.
    internal sealed class LatestExtent(Action<Action> queue, Action<double> apply) {
        private double _height;
        private bool _queued;

        internal void Report(double height) {
            this._height = height;
            if (this._queued) return;
            this._queued = true;
            queue(() => {
                this._queued = false;
                apply(this._height);
            });
        }

        // A new document starts with nothing open.
        internal void Clear() => this._height = 0;
    }

    // The lift is level-triggered: each extent the Page sends replaces the last, and it applies only while the strip is
    // on screen and the Page holds the keyboard. Anything else returns the Page to its slot. Moving the WebView between
    // windows takes its keyboard (seen live in Revit 2025), so a Page that held it before the move gets it back through
    // `keepFocus`, which never takes the OS foreground; if it cannot, the lift is refused.
    // Each focus check is instantaneous: the keyboard can leave just after the last one, and Apply still answers
    // Lifted. That is by design (level-triggered, eventually consistent): the host's `place` moves the WebView and then
    // subscribes the Page's LostFocus, before the final keyboard check, so a loss after that check drops the lift from
    // that handler.
    internal static Outcome Apply(double height, bool onScreen, Func<bool> holdsKeyboard, Func<double, bool> place,
        Func<bool> keepFocus, Action drop) {
        var outcome = height <= StripHeight ? Outcome.Fits
            : !onScreen ? Outcome.StripHidden
            : !holdsKeyboard() ? Outcome.NoKeyboard
            : !place(height) ? Outcome.PlacementRefused
            : holdsKeyboard() || (keepFocus() && holdsKeyboard()) ? Outcome.Lifted
            : Outcome.KeyboardLost;
        if (outcome != Outcome.Lifted) drop();
        return outcome;
    }

    // Gives `webViewWindow` the keyboard back after a lift or drop moved it. Never takes the OS foreground: SetFocus
    // activates the window's top-level parent, so it runs only while that Revit window is already the foreground app,
    // checked at the last moment (the owner types in other apps while Revit works). Whether it gave the keyboard.
    internal static bool KeepFocus(nint webViewWindow) =>
        KeepFocus(webViewWindow, window => GetAncestor(window, 2 /* GA_ROOT */), GetForegroundWindow, SetFocus);

    // The decision with its Win32 calls passed in, so a test drives it without a real foreground window.
    // Check-then-act, unavoidably: another app can come to the front between the foreground read and SetFocus. The
    // boundary that still holds is Windows' foreground lock: a background process cannot take the foreground, and
    // SetFocus on Revit's own UI thread does not bring Revit in front of the app the person is using.
    internal static bool KeepFocus(nint webViewWindow, Func<nint, nint> root, Func<nint> foreground,
        Func<nint, nint> setFocus) {
        var revit = root(webViewWindow);
        if (revit == 0 || foreground() != revit) return false;
        _ = setFocus(webViewWindow);
        return true;
    }

    // Whether the strip slot is on screen: its own window and every ancestor shown. The ribbon hides the slot window with
    // its tab and when the panel scrolls it out of view, while a lifted Page's own view stays visible in this window.
    internal static bool SlotShown(nint stripWindow) => stripWindow != 0 && IsWindowVisible(stripWindow);

    // The ribbon moved, resized or hid the strip slot. A shown slot is followed now. A hidden one is dropped later, on
    // the dispatcher, outside the ribbon's window message: by then the slot may be shown again and the Page lifted to a
    // newer extent, so the deferred drop applies only while this lift is still `current()` and its slot still hidden.
    // The deferred work, or null when there is none.
    internal Action? SlotMoved(Func<StripPopover?> current, Action drop) {
        if (!SlotShown(this._strip))
            return () => {
                if (current() == this && !SlotShown(this._strip)) drop();
            };
        this.Follow();
        return null;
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
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsWindowVisible(nint window);

    [DllImport("user32.dll")]
    private static extern nint GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern nint SetFocus(nint window);


    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetWindowPos(nint window, nint after, int x, int y, int width, int height, uint flags);
}
