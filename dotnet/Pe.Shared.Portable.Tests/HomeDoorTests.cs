using Pe.Shared.Product;
using Pe.Shared.RevitData.Ducts;

namespace Pe.Shared.Portable.Tests;

[TestFixture]
public sealed class HomeDoorTests {
    private static void Write() => HomeDoor.Require("owner-blob", DuctLossStore.Owner.Guid);

    [Test]
    public void A_script_may_write_a_product_record() {
        using var running = HomeDoor.Enter("scripting.execute", []);
        Assert.That(Write, Throws.Nothing);
    }

    [Test]
    public void Any_other_operation_writes_only_the_homes_it_declares() {
        Assert.That(Write, Throws.InvalidOperationException.With.Message.Contains("No operation is running"));
        using (HomeDoor.Enter("ducts.apply", ["ductLosses"])) Assert.That(Write, Throws.Nothing);
        foreach (var operation in new[] { "rooms.draw", "scripting.workspace.bootstrap", "unknown" })
            using (HomeDoor.Enter(operation, ["regionRecord"]))
                Assert.That(Write, Throws.InvalidOperationException.With.Message.Contains($"'{operation}' does not declare"));
    }
}
