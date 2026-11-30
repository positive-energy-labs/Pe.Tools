using System.ComponentModel;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Media;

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
    private readonly HwndHost _host;

    private RibbonHwndVisibility(HwndHost host) {
        this._host = host;
        Visibility.AddValueChanged(host, this.OnVisibilityChanged);
        host.LayoutUpdated += this.OnVisibilityChanged; // fires after every layout pass on the dispatcher, not only this host's
        this.OnVisibilityChanged(host, EventArgs.Empty);
    }

    // The ribbon's own HwndHost for `window` lives in the ribbon's visual tree, not ours; find it by its child window.
    internal static RibbonHwndVisibility? Adopt(DependencyObject ribbon, nint window) =>
        Descendants(ribbon).OfType<HwndHost>().FirstOrDefault(host => host.Handle == window) is { } host
            ? new RibbonHwndVisibility(host)
            : null;

    // A hosted window paints its own background (black when unset); match the ribbon panel it sits in, in either theme.
    // The nearest opaque brush is the one drawn behind the strip: in Revit's dark theme that is a panel border's
    // gradient, while the panel control further up keeps a light solid brush that the gradient covers.
    internal Brush? PanelBackground() {
        for (DependencyObject? node = this._host; node is not null; node = VisualTreeHelper.GetParent(node)) {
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
        if (this._host.Visibility != System.Windows.Visibility.Hidden) return;
        for (var parent = VisualTreeHelper.GetParent(this._host); parent is not null; parent = VisualTreeHelper.GetParent(parent))
            if (parent is ScrollViewer viewport) {
                if (IsInside(this._host, viewport)) this._host.Visibility = System.Windows.Visibility.Visible;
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
        Visibility.RemoveValueChanged(this._host, this.OnVisibilityChanged);
        this._host.LayoutUpdated -= this.OnVisibilityChanged;
    }
}
