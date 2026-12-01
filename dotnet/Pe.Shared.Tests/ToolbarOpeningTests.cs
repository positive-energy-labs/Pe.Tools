using NUnit.Framework;
using Pe.App.Toolbar;

namespace Pe.Shared.Tests;

public sealed class ToolbarOpeningTests {
    [Test]
    public void NewOpeningCanMountAndActWhileRetiredOpeningAwaitsItsReceipt() {
        var a = new ToolbarOpening();
        Assert.That(a.TryBeginAction(), Is.True);
        a.Dispose();

        using var b = new ToolbarOpening();
        Assert.That(b.TryBeginRead(0), Is.True, "B can load while A still awaits its receipt");
        Assert.That(b.CanRender(b.Revision), Is.True, "B can mount its panels");
        b.CompleteRead(0);
        Assert.That(b.TryBeginAction(), Is.True);
        a.CompleteAction();
        Assert.That(a.CanRender(a.Revision), Is.False, "A's receipt cannot replace B's panels");
        Assert.That(b.TryBeginAction(), Is.False, "A's settlement cannot release B's own action");
        b.CompleteAction();
        Assert.That(b.TryBeginRead(0), Is.True);
    }
}
