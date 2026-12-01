using System.ComponentModel;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Threading;

namespace Pe.App.Toolbar;

// Revit's ribbon (AdWindows PanelListScrollViewer.OnScrollChanged) hides every HwndHost whose rect is not inside the
// panel scroller, but builds both rects from a screen-pixel origin plus a DIP size. Above 100% display scale the
// scroller's rect shrinks while host origins do not, so every strip window reads "outside" and is Hidden for good.
// This re-runs Revit's own containment rule in one unit (DIPs, scroller coordinates) whenever Revit sets Hidden, and
// after each layout pass (a tab shown again keeps the Hidden it got while off screen, so no value change fires). A
// strip really scrolled out of the panel stays hidden and one inside it shows.
internal sealed class RibbonHwndVisibility : IDisposable {
    private static readonly DependencyPropertyDescriptor Visibility =
        DependencyPropertyDescriptor.FromProperty(UIElement.VisibilityProperty, typeof(UIElement));
    private readonly WeakReference<HwndHost> _host;
    private readonly Action _onPresentationChanged;
    private readonly Action _onDetached;
    private bool _observingLayout;
    private bool _disposed;

    private RibbonHwndVisibility(HwndHost host, Action onPresentationChanged, Action onDetached) {
        this._host = new(host);
        this._onPresentationChanged = onPresentationChanged;
        this._onDetached = onDetached;
        host.Loaded += this.OnLoaded;
        host.Unloaded += this.OnUnloaded;
        host.IsVisibleChanged += this.OnHostVisibilityChanged;
        PresentationSource.AddSourceChangedHandler(host, this.OnSourceChanged);
        if (host.IsLoaded) this.ObserveLayout(host);
    }

    // The ribbon's own HwndHost for `window` lives in the ribbon's visual tree, not ours; find it by its child window.
    internal static RibbonHwndVisibility? Adopt(DependencyObject ribbon, nint window, Action onPresentationChanged,
        Action onDetached) =>
        Descendants(ribbon).OfType<HwndHost>().FirstOrDefault(host => host.Handle == window) is { } host
            ? new RibbonHwndVisibility(host, onPresentationChanged, onDetached)
            : null;

    private void OnHostVisibilityChanged(object sender, DependencyPropertyChangedEventArgs args) =>
        this._onPresentationChanged();

    private void OnSourceChanged(object sender, SourceChangedEventArgs args) {
        this._onPresentationChanged();
        if (args.NewSource is not null) return;
        var host = (HwndHost)sender;
        // WPF parks a detached host's HWND. Let the source-change notification finish before retiring it.
        _ = host.Dispatcher.BeginInvoke(DispatcherPriority.Loaded, () => {
            if (!this._disposed && PresentationSource.FromVisual(host) is null) this._onDetached();
        });
    }

    private void OnLoaded(object sender, RoutedEventArgs args) {
        this.ObserveLayout((HwndHost)sender);
        this._onPresentationChanged();
    }

    private void OnUnloaded(object sender, RoutedEventArgs args) {
        this.StopObservingLayout((HwndHost)sender);
        this._onPresentationChanged();
    }

    private void ObserveLayout(HwndHost host) {
        if (this._observingLayout) return;
        this._observingLayout = true;
        Visibility.AddValueChanged(host, this.OnVisibilityChanged);
        host.LayoutUpdated += this.OnVisibilityChanged;
        this.OnVisibilityChanged(host, EventArgs.Empty);
    }

    private void StopObservingLayout(HwndHost host) {
        if (!this._observingLayout) return;
        this._observingLayout = false;
        Visibility.RemoveValueChanged(host, this.OnVisibilityChanged);
        host.LayoutUpdated -= this.OnVisibilityChanged;
    }

    // A hosted window paints its own background (black when unset); match the ribbon panel it sits in, in either theme.
    // The nearest opaque brush is the one drawn behind the strip: in Revit's dark theme that is a panel border's
    // gradient, while the panel control further up keeps a light solid brush that the gradient covers.
    internal Brush? PanelBackground() {
        if (!this._host.TryGetTarget(out var host)) return null;
        for (DependencyObject? node = host; node is not null; node = VisualTreeHelper.GetParent(node)) {
            var brush = node switch {
                System.Windows.Controls.Panel panel => panel.Background, Border border => border.Background,
                System.Windows.Controls.Control control => control.Background, _ => null
            };
            if (brush is SolidColorBrush { Color.A: 255 } ||
                (brush is GradientBrush { GradientStops: var stops } && stops.All(stop => stop.Color.A == 255)))
                return brush;
        }
        return null;
    }

    internal static bool IsInside(UIElement element, ScrollViewer viewport) {
        var bounds = element.TransformToAncestor(viewport).TransformBounds(new Rect(element.RenderSize));
        var view = new Rect(viewport.RenderSize);
        view.Inflate(0.5, 0.5); // layout rounding
        return view.Contains(bounds);
    }

    private void OnVisibilityChanged(object? sender, EventArgs args) {
        if (!this._host.TryGetTarget(out var host) || host.Visibility != System.Windows.Visibility.Hidden) return;
        for (var parent = VisualTreeHelper.GetParent(host); parent is not null; parent = VisualTreeHelper.GetParent(parent))
            if (parent is ScrollViewer viewport) {
                if (IsInside(host, viewport)) host.Visibility = System.Windows.Visibility.Visible;
                return;
            }
    }

    private static IEnumerable<DependencyObject> Descendants(DependencyObject root) {
        var pending = new Stack<DependencyObject>([root]);
        while (pending.TryPop(out var node)) {
            yield return node;
            for (var i = VisualTreeHelper.GetChildrenCount(node) - 1; i >= 0; i--)
                pending.Push(VisualTreeHelper.GetChild(node, i));
        }
    }

    public void Dispose() {
        this._disposed = true;
        if (!this._host.TryGetTarget(out var host)) return;
        this.StopObservingLayout(host);
        host.Loaded -= this.OnLoaded;
        host.Unloaded -= this.OnUnloaded;
        host.IsVisibleChanged -= this.OnHostVisibilityChanged;
        PresentationSource.RemoveSourceChangedHandler(host, this.OnSourceChanged);
    }
}
