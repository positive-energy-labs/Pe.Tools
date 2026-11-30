using NUnit.Framework;
using Pe.App.Toolbar;
using System.Windows;
using System.Windows.Controls;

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

    // review-popover-2/3: keeping the Page's keyboard after a lift or drop must never take the foreground from the app
    // the owner is typing in. SetFocus activates the window's top-level parent, so it may only run while that Revit
    // window is already the foreground app. The Win32 calls are passed in: a real window in a test process can
    // become the foreground itself.
    [Test]
    public void Keeping_focus_never_takes_the_foreground() {
        const nint revit = 10, page = 11, other = 20;
        var focused = new List<nint>();
        nint Give(nint window) {
            focused.Add(window);
            return 0;
        }

        Assert.That(StripPopover.KeepFocus(page, _ => revit, () => other, Give), Is.False);
        Assert.That(StripPopover.KeepFocus(page, _ => 0, () => 0, Give), Is.False);
        Assert.That(focused, Is.Empty);

        Assert.That(StripPopover.KeepFocus(page, _ => revit, () => revit, Give), Is.True);
        Assert.That(focused, Is.EqualTo(new[] { page }));
    }
}
