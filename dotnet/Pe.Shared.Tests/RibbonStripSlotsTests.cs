using NUnit.Framework;
using Pe.App.Toolbar;
using System.Windows.Interop;
using System.Windows.Threading;

namespace Pe.Shared.Tests;

[Apartment(ApartmentState.STA)]
public sealed class RibbonStripSlotsTests {
    [Test]
    public void Removing_either_host_disposes_only_its_slot_and_rebinds_to_the_survivor() {
        using var frame = OffscreenWindow("Frame");
        using var flyout = OffscreenWindow("Flyout");
        var table = new RibbonStripSlots(Dispatcher.CurrentDispatcher, () => { });
        var expanded = table.Build(frame.Handle, "Expanded", 340, (_, _) => { });
        var popup = table.Build(flyout.Handle, "Popup", 340, (_, _) => { });
        try {
            Assert.That(table.Current(frame.Handle), Is.SameAs(popup));

            table.Destroy(expanded.Handle);
            Assert.That(expanded.Window.IsDisposed, Is.True);
            Assert.That(table.All, Is.EqualTo(new[] { popup }));
            Assert.That(table.Current(frame.Handle), Is.SameAs(popup));

            var replacement = table.Build(frame.Handle, "Replacement", 340, (_, _) => { });
            Assert.That(table.Current(frame.Handle), Is.SameAs(popup));
            table.Destroy(popup.Handle);
            table.Destroy(popup.Handle); // A late host notification has no slot left to retire.
            Assert.That(popup.Window.IsDisposed, Is.True);
            Assert.That(table.All, Is.EqualTo(new[] { replacement }));
            Assert.That(table.Current(frame.Handle), Is.SameAs(replacement));
            Assert.That(replacement.Window.IsDisposed, Is.False);
        } finally {
            foreach (var slot in table.All.ToArray()) table.Destroy(slot.Handle);
        }
        Assert.That(table.Current(frame.Handle), Is.Null);
    }

    private static HwndSource OffscreenWindow(string name) => new(new HwndSourceParameters(name) {
        WindowStyle = unchecked((int)0x90000000), // WS_POPUP | WS_VISIBLE
        ExtendedWindowStyle = 0x08000000, // WS_EX_NOACTIVATE
        PositionX = -12000, PositionY = -12000, Width = 500, Height = 160
    });
}
