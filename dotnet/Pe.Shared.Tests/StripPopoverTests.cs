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

    // design-popover rule 1 and 7: the lift is level-triggered. Each extent replaces the last and applies only while the
    // strip is on screen and the Page holds the keyboard (probed at apply time); otherwise the Page goes to its slot.
    [Test]
    public void The_lift_applies_only_the_latest_extent_and_only_while_the_Page_holds_the_keyboard() {
        var log = new List<string>();
        var focused = true;
        bool Apply(double height, bool onScreen = true) => StripPopover.Apply(height, onScreen, () => focused,
            reach => {
                log.Add($"place {reach}");
                return true;
            }, () => log.Add("drop"));

        Assert.That(Apply(240), Is.True);
        Assert.That(Apply(300), Is.True);
        Assert.That(Apply(0), Is.False);
        Assert.That(Apply(60), Is.False); // fits the strip
        Assert.That(Apply(240, onScreen: false), Is.False); // another ribbon tab
        focused = false;
        Assert.That(Apply(240), Is.False);
        Assert.That(log, Is.EqualTo(new[] { "place 240", "place 300", "drop", "drop", "drop", "drop" }));
    }

    // design-popover rule 7: a placement that lost the keyboard is refused (dropped), never repaired by taking focus.
    [Test]
    public void A_lift_that_loses_the_keyboard_is_refused() {
        var log = new List<string>();
        var focused = true;
        var lifted = StripPopover.Apply(240, true, () => focused, reach => {
            focused = false; // the move took the keyboard away
            log.Add($"place {reach}");
            return true;
        }, () => log.Add("drop"));

        Assert.That(lifted, Is.False);
        Assert.That(log, Is.EqualTo(new[] { "place 240", "drop" }));
    }

    // A placement Windows refused is not a lift.
    [Test]
    public void A_placement_Windows_refused_drops_back() {
        var log = new List<string>();
        Assert.That(StripPopover.Apply(240, true, () => true, _ => false, () => log.Add("drop")), Is.False);
        Assert.That(log, Is.EqualTo(new[] { "drop" }));
    }
}
