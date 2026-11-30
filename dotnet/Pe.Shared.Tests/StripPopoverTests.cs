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
}
