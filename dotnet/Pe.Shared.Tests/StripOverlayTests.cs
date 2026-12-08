using Pe.Revit.WebView;
using NUnit.Framework;
using Pe.App.Toolbar;
using System.Windows;

namespace Pe.Shared.Tests;

public sealed class StripOverlayTests {
    [Test]
    public async Task A_pending_focus_request_cannot_complete_after_the_flyout_closes() {
        var page = new Uri("http://localhost/pages/example/");
        var focus = new ToolbarFocusRequest(page);
        focus.Observe(page, available: true, ready: false);
        Assert.That(focus.Ready.IsCompleted, Is.False);
        focus.Observe(page, available: true, ready: false, inFlyout: true);
        focus.Observe(page, available: true, ready: true);
        Assert.That(await focus.Ready, Is.False);

        var ready = new ToolbarFocusRequest(page);
        ready.Observe(page, available: true, ready: true);
        ready.Observe(page, available: true, ready: false, inFlyout: true);
        Assert.That(ready.IsCancelled, Is.True);
    }

    [TestCase(true, true, true, true)]
    [TestCase(false, true, true, false)]
    [TestCase(true, false, true, false)]
    [TestCase(true, true, false, false)]
    public void Input_requires_the_item_WPF_ancestors_and_native_windows_to_be_enabled(
        bool item, bool ancestors, bool native, bool enabled) =>
        Assert.That(FrameChild.EffectiveInputEnabled(item, ancestors, native), Is.EqualTo(enabled));

    [TestCase(96u, 1)]
    [TestCase(192u, 2)]
    public void The_slot_maps_to_frame_client_pixels_at_the_current_dpi(uint dpi, int scale) {
        var frame = new FrameChild.Int32Point(-1000, 50);
        var slot = new Int32Rect(-1000 + 12 * scale, 50 + 30 * scale, 340 * scale, 68 * scale);

        Assert.That(FrameChild.FrameBounds(slot, frame, 24, dpi, 0),
            Is.EqualTo(new Int32Rect(36 * scale, 30 * scale, 316 * scale, 68 * scale)));
        Assert.That(FrameChild.FrameBounds(slot, frame, 24, dpi, 252),
            Is.EqualTo(new Int32Rect(36 * scale, 30 * scale, 316 * scale, 252 * scale)));
    }

    [TestCase(true, true, true, false, true)]
    [TestCase(false, true, true, false, false)]  // Another tab or hidden panel.
    [TestCase(true, false, true, false, false)]  // A hidden slot or ancestor.
    [TestCase(true, true, false, false, false)]  // An overflow window outside the main frame.
    [TestCase(true, true, true, true, false)]    // Minimized frame.
    public void The_surface_requires_a_visible_slot_in_the_frame(
        bool ribbonVisible, bool slotVisible, bool inFrame, bool minimized, bool visible) =>
        Assert.That(FrameChild.EffectiveState(ribbonVisible, slotVisible, inFrame, minimized, true, true),
            Is.EqualTo((visible, visible)));

    [TestCase(false, true)]
    [TestCase(true, false)]
    public void A_visible_slot_with_disabled_WPF_or_native_ancestors_disables_the_surface(
        bool anchorEnabled, bool nativeEnabled) =>
        Assert.That(FrameChild.EffectiveState(true, true, true, false, anchorEnabled, nativeEnabled),
            Is.EqualTo((true, false)));

    [Test]
    public void Closing_a_flyout_selects_the_surviving_frame_slot_and_a_rebuild_selects_the_new_slot() {
        var slots = new List<(bool Visible, bool Popup)> { (true, false), (true, true) };
        int Current() => RibbonStripSlots.CurrentIndex(slots, 0, static (slot, _) => slot);

        Assert.That(Current(), Is.EqualTo(1));
        slots[1] = (false, true);
        Assert.That(Current(), Is.EqualTo(0));
        slots[0] = (false, false);
        Assert.That(Current(), Is.EqualTo(-1));
        slots.Add((true, false));
        Assert.That(Current(), Is.EqualTo(2));
    }

    [TestCase(false, false, 0x0014u)]
    [TestCase(false, true, 0x0010u)]
    [TestCase(true, true, 0x0014u)]
    [TestCase(true, false, 0x0010u)]
    public void Placement_changes_stacking_only_on_a_lift_or_drop(bool wasLifted, bool isLifted, uint flags) =>
        Assert.That(FrameChild.PositionFlags(wasLifted, isLifted), Is.EqualTo(flags));

    [TestCase(-10, 68)]
    [TestCase(0, 68)]
    [TestCase(68, 68)]
    [TestCase(226.5, 226.5)]
    [TestCase(320, 320)]
    [TestCase(500, 320)]
    [TestCase(double.NaN, 68)]
    [TestCase(double.PositiveInfinity, 68)]
    public void Extent_stays_between_the_resting_height_and_the_cap(double extent, double height) =>
        Assert.That(FrameChild.ClampExtent(extent), Is.EqualTo(height));

    [Test]
    public void Queue_applies_only_the_latest_extent_and_navigation_clears_it() {
        var queued = new Queue<Action>();
        var applied = new List<double>();
        var extent = new FrameChild.LatestExtent(queued.Enqueue, applied.Add);

        extent.Report(240);
        extent.Report(0);
        Assert.That(queued, Has.Count.EqualTo(1));
        queued.Dequeue()();
        Assert.That(applied, Is.EqualTo(new[] { 0d }));

        extent.Report(240);
        extent.Report(300);
        queued.Dequeue()();
        Assert.That(applied, Is.EqualTo(new[] { 0d, 300d }));

        extent.Report(240);
        extent.Clear();
        queued.Dequeue()();
        Assert.That(applied, Is.EqualTo(new[] { 0d, 300d, 0d }));
    }
}
