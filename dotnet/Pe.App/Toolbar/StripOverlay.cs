using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Threading;
using Point = System.Windows.Point;
using Visibility = System.Windows.Visibility;

namespace Pe.App.Toolbar;

// The WebView stays in this frame child for its whole lifetime. Only the rectangle follows the ribbon.
internal sealed class StripOverlay : IDisposable {
    internal const int StripHeight = 68;
    private const int MaxHeight = 320;
    private const int ChildClipped = 0x46000000; // WS_CHILD | WS_CLIPSIBLINGS | WS_CLIPCHILDREN
    private const uint KeepSizeAndPosition = 0x0003, NoZOrder = 0x0004, NoActivate = 0x0010;
    private const uint ShowWindow = 0x0040, HideWindow = 0x0080;
    private const uint ObjectShow = 0x8002, ObjectHide = 0x8003, ObjectStateChange = 0x800A, ObjectLocationChange = 0x800B;
    private readonly nint _frame;
    private readonly HwndSource _window;
    private readonly Border _root;
    private readonly Func<bool> _ribbonVisible;
    private readonly Func<bool> _canLift;
    private readonly Action<Exception> _onPlacementError;
    private readonly WinEventProc _onWindowEvent;
    private readonly nint _windowEvents;
    private FrameworkElement? _anchor;
    private HwndSource? _slot;
    private Int32Rect? _placed;
    private nint _restingPredecessor;
    private nint _restingSuccessor;
    private bool _lifted;
    private double _extent;
    private bool _pending;

    internal StripOverlay(nint frame, UIElement page, Func<bool> ribbonVisible, Func<bool> canLift,
        Action<Exception> onPlacementError) {
        this._frame = frame;
        this._ribbonVisible = ribbonVisible;
        this._canLift = canLift;
        this._onPlacementError = onPlacementError;
        this._onWindowEvent = this.OnWindowEvent;
        this._window = new HwndSource(new HwndSourceParameters("Pe.Tools.Toolbar.StripOverlay") {
            ParentWindow = frame, WindowStyle = ChildClipped, Width = 1, Height = 1
        });
        try {
            this._root = new Border { Child = page, Visibility = Visibility.Hidden };
            this._window.RootVisual = this._root;
            // Moving or hiding a native ribbon ancestor can leave the slot's own rectangle messages silent.
            this._windowEvents = SetWinEventHook(ObjectShow, ObjectLocationChange, 0, this._onWindowEvent,
                (uint)Environment.ProcessId, 0, 0); // WINEVENT_OUTOFCONTEXT, callbacks on this dispatcher thread
            if (this._windowEvents == 0) throw new Win32Exception();
        } catch {
            this._window.Dispose();
            throw;
        }
    }

    internal nint Handle => this._window.Handle;
    internal Brush? Background { set => this._root.Background = value; }
    internal bool IsShown => this._placed.HasValue && this.AnchorState().Visible;

    internal bool CanInteract => this._placed.HasValue && this._root.IsEnabled && this.AnchorState().Enabled;

    internal void AnchorTo(HwndSource? slot, FrameworkElement? anchor) {
        if (this._anchor == anchor) return;
        if (this._anchor is { } previous) {
            previous.LayoutUpdated -= this.OnLayoutUpdated;
            previous.IsVisibleChanged -= this.OnVisibilityChanged;
            previous.IsEnabledChanged -= this.OnVisibilityChanged;
            if (this._slot is { IsDisposed: false } previousSlot) previousSlot.RemoveHook(this.OnSlotMessage);
        }
        this._slot = slot;
        this._anchor = anchor;
        if (anchor is not null) {
            anchor.LayoutUpdated += this.OnLayoutUpdated;
            anchor.IsVisibleChanged += this.OnVisibilityChanged;
            anchor.IsEnabledChanged += this.OnVisibilityChanged;
            slot!.AddHook(this.OnSlotMessage);
            this.QueueFollow();
        } else {
            this.SetExtent(0);
        }
    }

    internal void SetExtent(double extent) {
        this._extent = extent;
        this.Follow();
    }

    private void OnLayoutUpdated(object? sender, EventArgs args) => this.QueueFollow();
    private void OnVisibilityChanged(object sender, DependencyPropertyChangedEventArgs args) => this.QueueFollow();

    private void OnWindowEvent(nint hook, uint kind, nint hwnd, int objectId, int childId, uint thread, uint timestamp) {
        if (kind is (ObjectShow or ObjectHide or ObjectStateChange or ObjectLocationChange) && objectId == 0 && childId == 0 && hwnd != 0 &&
            this._slot is { Handle: not 0 } slot && (hwnd == slot.Handle || IsChild(hwnd, slot.Handle)))
            this.QueueFollow();
    }

    private nint OnSlotMessage(nint hwnd, int message, nint wParam, nint lParam, ref bool handled) {
        if (message is 0x0047 or 0x0018 or 0x000A or 0x02E3) // WM_WINDOWPOSCHANGED, WM_SHOWWINDOW, WM_ENABLE, WM_DPICHANGED_AFTERPARENT
            this.QueueFollow();
        return 0;
    }

    // Measure after the ribbon's own message and layout, including changes to the gear column.
    private void QueueFollow() {
        if (this._pending || this._window.IsDisposed) return;
        this._pending = true;
        _ = this._window.Dispatcher.BeginInvoke(DispatcherPriority.Render, () => {
            this._pending = false;
            this.Follow();
        });
    }

    private (bool Visible, bool Enabled) AnchorState() {
        if (this._anchor is not { IsVisible: true, ActualWidth: > 0, ActualHeight: > 0 } anchor ||
            this._slot is not { Handle: not 0 } slot) return default;
        return EffectiveState(this._ribbonVisible(), IsWindowVisible(slot.Handle),
            GetAncestor(slot.Handle, 2) == this._frame, IsIconic(this._frame), anchor.IsEnabled,
            NativeInputEnabled(slot.Handle, this._frame));
    }

    internal static bool NativeInputEnabled(nint surface, nint frame) =>
        frame != 0 && surface != 0 && AncestorsEnabled(frame) && AncestorsEnabled(surface);

    internal static bool EffectiveInputEnabled(bool itemEnabled, bool ancestorsEnabled, bool nativeEnabled) =>
        itemEnabled && ancestorsEnabled && nativeEnabled;

    private static bool AncestorsEnabled(nint window) {
        for (; window != 0; window = GetAncestor(window, 1)) // GA_PARENT excludes owners.
            if (!IsWindowEnabled(window)) return false;
        return true;
    }

    private void SetEnabled(bool enabled) {
        if (this._root.IsEnabled == enabled) return;
        _ = EnableWindow(this.Handle, enabled);
        this._root.IsEnabled = enabled; // WPF coerces the WebView's effective IsEnabled through its ancestor.
    }

    private void Follow() {
        if (this._window.IsDisposed) return;
        try {
            var state = this.AnchorState();
            if (!state.Visible || !GetWindowRect(this._slot!.Handle, out var rect)) {
                this.Hide();
                return;
            }
            var origin = new Int32Point();
            if (!ClientToScreen(this._frame, ref origin)) {
                this.Hide();
                return;
            }
            var anchor = this._anchor!;
            var inset = anchor.TranslatePoint(new Point(), (UIElement)this._slot.RootVisual).X;
            if (!state.Enabled || this._extent > StripHeight && !this._canLift()) this._extent = 0;
            var height = ClampExtent(this._extent);
            var lifted = height > StripHeight;
            var bounds = FrameBounds(new(rect.Left, rect.Top, rect.Right - rect.Left, rect.Bottom - rect.Top),
                new(origin.X, origin.Y), inset, GetDpiForWindow(this._frame), height);
            if (bounds.Width == 0 || rect.Bottom <= rect.Top) {
                this.Hide();
                return;
            }
            if (this._placed == bounds && this._lifted == lifted) {
                this.SetEnabled(state.Enabled);
                return;
            }
            var firstPlacement = !this._placed.HasValue;
            this._placed = bounds;
            // Let WPF deliver the resize to a visible visual while the native window is still hidden.
            this._root.Visibility = Visibility.Visible;
            if (!this.Place(bounds, lifted, ShowWindow, firstPlacement))
                throw new Win32Exception();
            this.SetEnabled(state.Enabled);
        } catch (Exception error) {
            this.Hide();
            this._onPlacementError(error);
        }
    }

    private bool Place(Int32Rect bounds, bool lifted, uint placement, bool firstPlacement = false) {
        var flags = placement | PositionFlags(this._lifted, lifted);
        nint after = 0;
        if (!this._lifted && lifted) {
            this._restingPredecessor = GetWindow(this.Handle, 3); // GW_HWNDPREV
            this._restingSuccessor = GetWindow(this.Handle, 2); // GW_HWNDNEXT
            // The tracked drawing HWND is a descendant. Its frame-child branch is not a certified canvas boundary.
            // Raise to HWND_TOP only for the lift; the drop restores the resting position.
        } else if (this._lifted && !lifted) {
            after = this._restingPredecessor;
            if (after != 0 && GetAncestor(after, 1) != this._frame) {
                after = GetAncestor(this._restingSuccessor, 1) == this._frame
                    ? GetWindow(this._restingSuccessor, 3)
                    : 0;
            }
            if (after == 0 || after == this.Handle) flags |= NoZOrder;
        } else if (!lifted && firstPlacement && this._slot is { Handle: not 0 } slot) {
            // Child HWNDs can be created behind the ribbon. On first show, insert just above its branch.
            var ribbon = slot.Handle;
            for (var parent = GetAncestor(ribbon, 1); parent != 0 && parent != this._frame;
                 parent = GetAncestor(ribbon, 1)) ribbon = parent;
            after = GetWindow(ribbon, 3); // A null predecessor means the ribbon itself is first.
            if (after != this.Handle) flags &= ~NoZOrder;
        }
        if (!SetWindowPos(this.Handle, after, bounds.X, bounds.Y, bounds.Width, bounds.Height, flags)) return false;
        this._lifted = lifted;
        return true;
    }

    internal static uint PositionFlags(bool wasLifted, bool isLifted) =>
        NoActivate | (wasLifted == isLifted ? NoZOrder : 0);

    private void Hide() {
        this._extent = 0;
        this.SetEnabled(false);
        if (!this._placed.HasValue) return;
        this._placed = null;
        _ = this.Place(Int32Rect.Empty, false, HideWindow | KeepSizeAndPosition);
        this._root.Visibility = Visibility.Hidden;
    }

    internal static (bool Visible, bool Enabled) EffectiveState(bool ribbonVisible, bool slotVisible, bool inFrame,
        bool frameMinimized, bool anchorEnabled, bool nativeEnabled) {
        var visible = ribbonVisible && slotVisible && inFrame && !frameMinimized;
        return (visible, visible && EffectiveInputEnabled(true, anchorEnabled, nativeEnabled));
    }

    internal static double ClampExtent(double extent) =>
        double.IsFinite(extent) ? Math.Clamp(extent, StripHeight, MaxHeight) : StripHeight;

    internal static Int32Rect FrameBounds(Int32Rect slot, Int32Point frameOrigin, double inset, uint dpi, double extent) {
        var scale = dpi / 96d;
        var insetPixels = Math.Clamp((int)Math.Round(inset * scale, MidpointRounding.AwayFromZero), 0, slot.Width);
        return new(slot.X - frameOrigin.X + insetPixels, slot.Y - frameOrigin.Y, slot.Width - insetPixels,
            (int)Math.Ceiling(ClampExtent(extent) * scale));
    }

    public void Dispose() {
        _ = UnhookWinEvent(this._windowEvents);
        this.AnchorTo(null, null);
        this._window.Dispose();
    }

    // The dispatcher reads the latest height. A queued open followed by a close never lifts.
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

        internal void Clear() => this._height = 0;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct Int32Point {
        public int X, Y;

        internal Int32Point(int x, int y) => (this.X, this.Y) = (x, y);
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct NativeRect {
        public int Left, Top, Right, Bottom;
    }

    [DllImport("user32.dll")]
    private static extern nint GetAncestor(nint window, uint flags);

    [DllImport("user32.dll")]
    private static extern nint GetWindow(nint window, uint command);

    private delegate void WinEventProc(nint hook, uint kind, nint hwnd, int objectId, int childId, uint thread,
        uint timestamp);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern nint SetWinEventHook(uint min, uint max, nint module, WinEventProc callback,
        uint process, uint thread, uint flags);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool UnhookWinEvent(nint hook);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsChild(nint parent, nint window);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetWindowRect(nint window, out NativeRect rect);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool ClientToScreen(nint window, ref Int32Point point);

    [DllImport("user32.dll")]
    private static extern uint GetDpiForWindow(nint window);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsWindowVisible(nint window);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsIconic(nint window);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsWindowEnabled(nint window);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool EnableWindow(nint window, [MarshalAs(UnmanagedType.Bool)] bool enabled);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetWindowPos(nint window, nint after, int x, int y, int width, int height, uint flags);
}
