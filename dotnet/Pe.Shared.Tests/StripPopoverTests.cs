using NUnit.Framework;
using Pe.App.Toolbar;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Interop;

namespace Pe.Shared.Tests;

[Apartment(ApartmentState.STA)]
public sealed class StripPopoverTests {
    // review-popover D4: a lift that fails after the page left its ribbon slot must put it back, so the strip never
    // ends up empty with its Page detached.
    [Test]
    public void A_lift_that_fails_part_way_leaves_the_page_in_its_slot() {
        var gear = new Button();
        var page = new Border();
        var slot = new DockPanel { LastChildFill = true, Children = { gear, page } };

        // No strip window means no Revit frame to parent the popover window to, so creating it fails.
        Assert.That(() => StripPopover.Lift(0, 0, slot, page, null, 200), Throws.Exception);

        Assert.That(slot.Children.Cast<UIElement>(), Is.EqualTo(new UIElement[] { gear, page }));
        Assert.That(page.Parent, Is.SameAs(slot));
    }

    // review-popover-2: keeping the Page's keyboard after a lift or drop must never take the foreground from the app
    // the owner is typing in. This test process's window is never the foreground app, like Revit behind another app.
    [Test]
    public void Keeping_focus_does_nothing_while_another_app_is_in_front() {
        using var window = new HwndSource(new HwndSourceParameters("Pe.Tools.Tests.Background") {
            WindowStyle = 0x10000000, Width = 40, Height = 40 // WS_VISIBLE, shown without activation
        });
        _ = SetFocus(0); // creating a visible window focuses it on this thread
        var front = GetForegroundWindow();
        Assume.That(front, Is.Not.EqualTo(window.Handle));

        Assert.That(StripPopover.KeepFocus(window.Handle), Is.False);
        Assert.That(GetFocus(), Is.Not.EqualTo(window.Handle));
        Assert.That(GetForegroundWindow(), Is.EqualTo(front));
    }

    [DllImport("user32.dll")]
    private static extern nint GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern nint GetFocus();

    [DllImport("user32.dll")]
    private static extern nint SetFocus(nint window);
}
