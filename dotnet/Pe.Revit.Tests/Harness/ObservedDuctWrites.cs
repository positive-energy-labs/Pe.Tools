using Pe.Revit.Global.Lib.Mep;
using Pe.Shared.RevitData.Ducts;

namespace Pe.Revit.Tests;

/// <summary>
///     The duct write doors, called with what the model holds at the moment of the call (raze MAP R4). A test that
///     decides and writes in one Revit turn has no earlier read to send, so its write passes the guard and reaches the
///     check the test is about. A test of the guard itself builds its expectation earlier and calls the door directly.
/// </summary>
internal static class ObservedDuctWrites {
    internal static DuctApplyResult Apply(Document doc, DuctApplyRequest request, bool preview) =>
        DuctApplier.Apply(doc, DuctWriteGuards.Observed(doc, request), preview);

    internal static DuctHealResult Heal(Document doc, DuctHealRequest request, bool preview) =>
        DuctHealer.Heal(doc, DuctWriteGuards.Observed(doc, request), preview);
}
