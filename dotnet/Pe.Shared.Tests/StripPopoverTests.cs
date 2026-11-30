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

    // design-popover rule 1 (review-popover-6 #3): the height applied is the latest the Page reported, read when the
    // queued apply runs, never the one carried by the message that queued it. A Page that reported 240 and then closed
    // (0) before the dispatcher got to either is not lifted, and many reports in one turn apply once.
    [Test]
    public void Extents_reported_before_the_apply_runs_apply_once_at_the_latest_height() {
        var queued = new List<Action>();
        var log = new List<string>();
        var extent = new StripPopover.LatestExtent(queued.Add, height => StripPopover.Apply(height, true, () => true,
            reach => {
                log.Add($"place {reach}");
                return true;
            }, () => true, () => log.Add("drop")));

        extent.Report(240);
        extent.Report(0);
        Assert.That(queued, Has.Count.EqualTo(1));
        queued[0]();
        Assert.That(log, Is.EqualTo(new[] { "drop" }), "no lift for a Page already closed");

        queued.Clear();
        log.Clear();
        extent.Report(240);
        extent.Report(300);
        queued.Single()();
        Assert.That(log, Is.EqualTo(new[] { "place 300" }));

        // A navigation forgets the old document's height before an apply queued for it runs.
        queued.Clear();
        log.Clear();
        extent.Report(240);
        extent.Clear();
        queued.Single()();
        Assert.That(log, Is.EqualTo(new[] { "drop" }));
    }

    // design-popover rule 1 and 7: the lift is level-triggered. Each extent applies only while the strip is on screen
    // and the Page holds the keyboard (probed at apply time); otherwise the Page goes to its slot, and the outcome
    // names the check that sent it there.
    [Test]
    public void The_lift_applies_only_the_latest_extent_and_only_while_the_Page_holds_the_keyboard() {
        var log = new List<string>();
        var focused = true;
        StripPopover.Outcome Apply(double height, bool onScreen = true) => StripPopover.Apply(height, onScreen,
            () => focused, reach => {
                log.Add($"place {reach}");
                return true;
            }, () => throw new AssertionException("the keyboard never left"), () => log.Add("drop"));

        Assert.That(Apply(240), Is.EqualTo(StripPopover.Outcome.Lifted));
        Assert.That(Apply(0), Is.EqualTo(StripPopover.Outcome.Fits));
        Assert.That(Apply(60), Is.EqualTo(StripPopover.Outcome.Fits)); // fits the strip
        Assert.That(Apply(240, onScreen: false), Is.EqualTo(StripPopover.Outcome.StripHidden)); // another ribbon tab
        focused = false;
        Assert.That(Apply(240), Is.EqualTo(StripPopover.Outcome.NoKeyboard));
        Assert.That(log, Is.EqualTo(new[] { "place 240", "drop", "drop", "drop", "drop" }));
    }

    // design-popover rule 7 (amended after the review-5 live run): moving the WebView takes its keyboard. While Revit
    // is the foreground app the lift gives it back and stands; while another app is, no focus call is made and the lift
    // is refused, so the Page stays in its slot.
    [Test]
    public void A_lift_that_loses_the_keyboard_gets_it_back_only_while_Revit_is_the_foreground_app() {
        const nint page = 11, revit = 22, other = 33;
        var log = new List<string>();
        var focused = true;
        StripPopover.Outcome Lift(nint foreground) {
            focused = true;
            log.Clear();
            return StripPopover.Apply(240, true, () => focused, reach => {
                focused = false; // the move took the keyboard away, as it does live
                log.Add($"place {reach}");
                return true;
            }, () => StripPopover.KeepFocus(page, _ => revit, () => foreground, window => {
                log.Add($"focus {window}");
                focused = true;
                return 0;
            }), () => log.Add("drop"));
        }

        Assert.That(Lift(other), Is.EqualTo(StripPopover.Outcome.KeyboardLost));
        Assert.That(log, Is.EqualTo(new[] { "place 240", "drop" }));

        Assert.That(Lift(revit), Is.EqualTo(StripPopover.Outcome.Lifted));
        Assert.That(log, Is.EqualTo(new[] { "place 240", "focus 11" }));
    }

    // Focus is never given while another app is in front, or when the WebView has no top-level window.
    [Test]
    public void KeepFocus_gives_the_keyboard_only_inside_the_foreground_Revit_window() {
        var focused = new List<nint>();
        nint Give(nint window) {
            focused.Add(window);
            return 0;
        }

        Assert.That(StripPopover.KeepFocus(11, _ => 22, () => 33, Give), Is.False);
        Assert.That(StripPopover.KeepFocus(11, _ => 0, () => 0, Give), Is.False);
        Assert.That(focused, Is.Empty);
        Assert.That(StripPopover.KeepFocus(11, _ => 22, () => 22, Give), Is.True);
        Assert.That(focused, Is.EqualTo(new nint[] { 11 }));
    }

    // A placement Windows refused is not a lift.
    [Test]
    public void A_placement_Windows_refused_drops_back() {
        var log = new List<string>();
        Assert.That(StripPopover.Apply(240, true, () => true, _ => false, () => true, () => log.Add("drop")),
            Is.EqualTo(StripPopover.Outcome.PlacementRefused));
        Assert.That(log, Is.EqualTo(new[] { "drop" }));
    }

    // review-popover-5 #2: a slot hide is handled on the dispatcher after the ribbon's window message. If the slot is
    // shown again and the Page sends a newer extent before then, the stale hide leaves the current lift alone; a hide
    // still in force drops it, and a hide that outlived its lift drops nothing.
    [Test]
    public void A_deferred_slot_hide_drops_only_the_lift_it_saw_while_its_slot_is_still_hidden() {
        // An off-screen frame that never activates, with the strip slot as its child window, as in Revit's ribbon.
        using var frame = new HwndSource(new HwndSourceParameters("Pe.Tests.Frame") {
            WindowStyle = unchecked((int)0x80000000), // WS_POPUP
            ExtendedWindowStyle = 0x08000080, // WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW
            PositionX = -20000, PositionY = -20000, Width = 400, Height = 400
        });
        Assert.That(SetWindowPos(frame.Handle, 0, -20000, -20000, 400, 400, NoActivate | ShowWindow), Is.True);
        using var strip = new HwndSource(new HwndSourceParameters("Pe.Tests.Strip") {
            ParentWindow = frame.Handle, WindowStyle = 0x50000000, Width = 340, Height = StripPopover.StripHeight
        });
        var page = new Border();
        var slot = new DockPanel { Children = { page } };
        var log = new List<string>();
        var lifted = StripPopover.Lift(strip.Handle, 0, slot, page, null, 240);
        StripPopover? current = lifted;
        try {
            StripPopover? Current() => current; // the host's current lift
            void Drop() => log.Add("drop");
            Assert.That(lifted.SlotMoved(Current, Drop), Is.Null, "a shown slot is followed at once");

            SetWindowPos(strip.Handle, 0, 0, 0, 0, 0, NoActivate | NoMove | NoSize | HideWindow);
            var stale = lifted.SlotMoved(Current, Drop);
            Assert.That(stale, Is.Not.Null);
            Assert.That(StripPopover.SlotShown(strip.Handle), Is.False);
            Assert.That(StripPopover.Apply(300, StripPopover.SlotShown(strip.Handle), () => true, lifted.Show, () => true,
                Drop), Is.EqualTo(StripPopover.Outcome.StripHidden), "a hidden slot accepts no extent");
            log.Clear();

            // Shown again and a newer extent, all before the queued hide runs.
            SetWindowPos(strip.Handle, 0, 0, 0, 0, 0, NoActivate | NoMove | NoSize | ShowWindow);
            Assert.That(StripPopover.Apply(300, StripPopover.SlotShown(strip.Handle), () => true, lifted.Show, () => true,
                Drop), Is.EqualTo(StripPopover.Outcome.Lifted));
            stale!();
            Assert.That(log, Is.Empty);

            SetWindowPos(strip.Handle, 0, 0, 0, 0, 0, NoActivate | NoMove | NoSize | HideWindow);
            var hidden = lifted.SlotMoved(Current, Drop)!;
            hidden();
            Assert.That(log, Is.EqualTo(new[] { "drop" }));

            // A hide queued for a lift that has since been replaced drops nothing.
            log.Clear();
            var seen = lifted.SlotMoved(Current, Drop)!;
            current = null;
            seen();
            Assert.That(log, Is.Empty);
        } finally {
            lifted.Drop(slot);
        }
        Assert.That(page.Parent, Is.SameAs(slot));
    }

    private const uint NoSize = 0x0001, NoMove = 0x0002, NoActivate = 0x0010, ShowWindow = 0x0040, HideWindow = 0x0080;

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetWindowPos(nint window, nint after, int x, int y, int width, int height, uint flags);
}
