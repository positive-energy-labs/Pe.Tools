using NUnit.Framework;
using Pe.App.Toolbar;
using System.Windows;

namespace Pe.Shared.Tests;

public sealed class StripOverlayTests {
    [TestCase(96u, 1)]
    [TestCase(192u, 2)]
    public void The_slot_maps_to_frame_client_pixels_at_the_current_dpi(uint dpi, int scale) {
        var frame = new StripOverlay.Int32Point(-1000, 50);
        var slot = new Int32Rect(-1000 + 12 * scale, 50 + 30 * scale, 340 * scale, 68 * scale);

        Assert.That(StripOverlay.FrameBounds(slot, frame, 24, dpi, 0),
            Is.EqualTo(new Int32Rect(36 * scale, 30 * scale, 316 * scale, 68 * scale)));
        Assert.That(StripOverlay.FrameBounds(slot, frame, 24, dpi, 252),
            Is.EqualTo(new Int32Rect(36 * scale, 30 * scale, 316 * scale, 252 * scale)));
    }

    [TestCase(true, true, true, false, true)]
    [TestCase(false, true, true, false, false)]  // Another tab or hidden panel.
    [TestCase(true, false, true, false, false)]  // A hidden slot or ancestor.
    [TestCase(true, true, false, false, false)]  // An overflow window outside the main frame.
    [TestCase(true, true, true, true, false)]    // Minimized frame.
    public void The_surface_requires_a_visible_slot_in_the_frame(
        bool ribbonVisible, bool slotVisible, bool inFrame, bool minimized, bool visible) =>
        Assert.That(StripOverlay.EffectiveState(ribbonVisible, slotVisible, inFrame, minimized, true, true),
            Is.EqualTo((visible, visible, slotVisible && !inFrame)));

    [TestCase(false, true)]
    [TestCase(true, false)]
    public void A_visible_slot_with_disabled_WPF_or_native_ancestors_disables_the_surface(
        bool anchorEnabled, bool nativeEnabled) =>
        Assert.That(StripOverlay.EffectiveState(true, true, true, false, anchorEnabled, nativeEnabled),
            Is.EqualTo((true, false, false)));

    [Test]
    public void A_visible_popup_slot_presents_the_native_pane_button_instead_of_the_overlay() =>
        Assert.That(StripOverlay.EffectiveState(true, true, false, false, true, true),
            Is.EqualTo((false, false, true)));

    [TestCase(false, false, 0x0014u)]
    [TestCase(false, true, 0x0010u)]
    [TestCase(true, true, 0x0014u)]
    [TestCase(true, false, 0x0010u)]
    public void Placement_changes_stacking_only_on_a_lift_or_drop(bool wasLifted, bool isLifted, uint flags) =>
        Assert.That(StripOverlay.PositionFlags(wasLifted, isLifted), Is.EqualTo(flags));

    [TestCase(-10, 68)]
    [TestCase(0, 68)]
    [TestCase(68, 68)]
    [TestCase(226.5, 226.5)]
    [TestCase(320, 320)]
    [TestCase(500, 320)]
    [TestCase(double.NaN, 68)]
    [TestCase(double.PositiveInfinity, 68)]
    public void Extent_stays_between_the_resting_height_and_the_cap(double extent, double height) =>
        Assert.That(StripOverlay.ClampExtent(extent), Is.EqualTo(height));

    [Test]
    public void Queue_applies_only_the_latest_extent_and_navigation_clears_it() {
        var queued = new Queue<Action>();
        var applied = new List<double>();
        var extent = new StripOverlay.LatestExtent(queued.Enqueue, applied.Add);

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
