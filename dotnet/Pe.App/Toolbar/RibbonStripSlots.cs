using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Threading;
using Visibility = System.Windows.Visibility;

namespace Pe.App.Toolbar;

// AdWindows has distinct HWND hosts for the expanded panel and the flyout. Build and Destroy belong to each host.
internal sealed class RibbonStripSlots(Dispatcher dispatcher, Action changed) {
    private readonly List<Slot> _slots = [];
    private bool _queued;

    internal Slot Build(nint parent, string id, int width, RoutedEventHandler open) {
        var window = new HwndSource(new HwndSourceParameters(id) {
            ParentWindow = parent, WindowStyle = 0x50000000, Width = width, Height = StripOverlay.StripHeight
        });
        var slot = new Slot(window, open);
        this._slots.Add(slot);
        window.AddHook(this.OnWindowMessage);
        window.Disposed += this.OnWindowDisposed;
        slot.Layout.LayoutUpdated += this.OnLayoutUpdated;
        window.RootVisual = slot.Layout;
        this.QueueChanged();
        return slot;
    }

    internal Slot? Current(nint frame) =>
        CurrentIndex(this._slots, frame, static (slot, frame) => (slot.Visible, slot.InPopup(frame))) is >= 0 and var index
            ? this._slots[index] : null;

    // Prefer a displayed flyout during the handoff. Closing it reveals the surviving frame slot.
    internal static int CurrentIndex<T>(IReadOnlyList<T> slots, nint frame, Func<T, nint, (bool Visible, bool Popup)> state) {
        var frameIndex = -1;
        for (var i = slots.Count - 1; i >= 0; i--) {
            var (visible, popup) = state(slots[i], frame);
            if (!visible) continue;
            if (popup) return i;
            if (frameIndex < 0) frameIndex = i;
        }
        return frameIndex;
    }

    internal IEnumerable<Slot> All => this._slots;

    internal void Destroy(nint window) {
        var index = this._slots.FindIndex(slot => slot.Handle == window);
        if (index < 0) return;
        var slot = this._slots[index];
        this._slots.RemoveAt(index);
        slot.Window.Disposed -= this.OnWindowDisposed;
        slot.Layout.LayoutUpdated -= this.OnLayoutUpdated;
        if (!slot.Window.IsDisposed) slot.Window.RemoveHook(this.OnWindowMessage);
        slot.Dispose();
        this.QueueChanged();
    }

    internal void QueueChanged() {
        if (this._queued) return;
        this._queued = true;
        _ = dispatcher.BeginInvoke(DispatcherPriority.Render, () => {
            this._queued = false;
            changed();
        });
    }

    private void OnLayoutUpdated(object? sender, EventArgs args) => this.QueueChanged();

    private void OnWindowDisposed(object? sender, EventArgs args) {
        if (this._slots.Find(slot => ReferenceEquals(slot.Window, sender)) is { } slot) this.Destroy(slot.Handle);
    }

    private nint OnWindowMessage(nint hwnd, int message, nint wParam, nint lParam, ref bool handled) {
        if (message is 0x0047 or 0x0018) this.QueueChanged(); // WM_WINDOWPOSCHANGED, WM_SHOWWINDOW
        return 0;
    }

    internal sealed class Slot : IDisposable {
        private readonly RoutedEventHandler _open;

        internal Slot(HwndSource window, RoutedEventHandler open) {
            this.Window = window;
            this.Handle = window.Handle;
            this._open = open;
            this.Button.Click += open;
            this.Anchor.Child = this.Button;
            this.Layout.Children.Add(this.Anchor);
        }

        internal HwndSource Window { get; }
        internal nint Handle { get; }
        internal DockPanel Layout { get; } = new() { Height = StripOverlay.StripHeight, Background = SystemColors.ControlBrush };
        internal Border Anchor { get; } = new();
        internal Button Button { get; } = new() {
            Content = "Open in pane", Height = 24, Padding = new Thickness(8, 0, 8, 0),
            HorizontalAlignment = HorizontalAlignment.Left, VerticalAlignment = VerticalAlignment.Top,
            Visibility = Visibility.Hidden
        };
        internal RibbonHwndVisibility? VisibilityFix { get; set; }
        internal bool Visible => !this.Window.IsDisposed && IsWindowVisible(this.Handle);
        internal bool InPopup(nint frame) => frame != 0 && GetAncestor(this.Handle, 2) != frame; // GA_ROOT

        public void Dispose() {
            this.VisibilityFix?.Dispose();
            this.Button.Click -= this._open;
            this.Layout.Children.Clear();
            if (!this.Window.IsDisposed) this.Window.Dispose();
        }
    }

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsWindowVisible(nint window);

    [DllImport("user32.dll")]
    private static extern nint GetAncestor(nint window, uint flags);
}
