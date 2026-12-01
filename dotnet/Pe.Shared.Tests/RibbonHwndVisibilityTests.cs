using NUnit.Framework;
using Pe.App.Toolbar;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;

namespace Pe.Shared.Tests;

[Apartment(ApartmentState.STA)]
public sealed class RibbonHwndVisibilityTests {
    // A ribbon panel scroller 400x94 DIP, 50 DIP into the window, drawn at 200% display scale (P054).
    private static (Border Strip, ScrollViewer Viewport, FrameworkElement Root) Layout(double stripLeft) {
        var strip = new Border { Width = 340, Height = 68 };
        Canvas.SetLeft(strip, stripLeft);
        Canvas.SetTop(strip, 13);
        var viewport = new ScrollViewer {
            Width = 400, Height = 94, Margin = new Thickness(50, 20, 0, 0),
            HorizontalScrollBarVisibility = ScrollBarVisibility.Hidden, VerticalScrollBarVisibility = ScrollBarVisibility.Disabled,
            HorizontalAlignment = HorizontalAlignment.Left, VerticalAlignment = VerticalAlignment.Top,
            Content = new Canvas { Width = 1000, Height = 94, Children = { strip } }
        };
        // The device scale sits above the scroller, as the window DPI does in Revit.
        var root = new Border { Child = new Grid { LayoutTransform = new ScaleTransform(2, 2), Children = { viewport } } };
        root.Measure(new Size(4000, 1000));
        root.Arrange(new Rect(0, 0, 4000, 1000));
        root.UpdateLayout();
        return (strip, viewport, root);
    }

    [Test]
    public void A_strip_inside_the_panel_scroller_is_inside_at_any_display_scale() {
        var (strip, viewport, root) = Layout(stripLeft: 40);
        Assert.That(RibbonHwndVisibility.IsInside(strip, viewport), Is.True);

        // Revit's own rule: a device origin with a DIP size. At 200% it calls this same strip outside.
        static Rect Mixed(FrameworkElement e, Visual root) =>
            new(e.TransformToAncestor(root).Transform(new Point()), new Size(e.ActualWidth, e.ActualHeight));
        Assert.That(Mixed(viewport, root).Contains(Mixed(strip, root)), Is.False);
    }

    [Test]
    public void A_strip_past_the_panel_scroller_edge_stays_outside() {
        var (strip, viewport, _) = Layout(stripLeft: 200);
        Assert.That(RibbonHwndVisibility.IsInside(strip, viewport), Is.False);
    }
}
