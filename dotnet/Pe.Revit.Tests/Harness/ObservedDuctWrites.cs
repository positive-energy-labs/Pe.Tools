using Pe.Revit.Global.Lib.Mep;
using Pe.Shared.RevitData.Ducts;

namespace Pe.Revit.Tests;

/// <summary>
///     The duct write doors, called by a test that decides and writes in one Revit turn (raze MAP R4). Such a test has no
///     earlier proposal read to send, so it reads now, natively, exactly what the door will depend on
///     (<see cref="DuctWritePreflight.Roots(Document, DuctApplyRequest)" />), and its write passes the preflight to reach
///     the check the test is about. It proves nothing about the guard: a test of the guard reads through
///     `ducts.snapshot` first, changes the model, then calls the door directly (`DuctWriteGuardProofTests`).
/// </summary>
internal static class ObservedDuctWrites {
    internal static DuctApplyRequest Observed(Document doc, DuctApplyRequest request) =>
        request with {
            Expect = new DuctWriteExpect([DuctWritePreflight.Read(doc, DuctWritePreflight.Roots(doc, request), null,
                (request.Slots ?? new DuctParameterSlotOverrides()).Resolve())])
        };

    internal static DuctApplyResult Apply(Document doc, DuctApplyRequest request, bool preview) =>
        DuctApplier.Apply(doc, Observed(doc, request), preview);

    internal static DuctHealResult Heal(Document doc, DuctHealRequest request, bool preview) =>
        DuctHealer.Heal(doc, request with { Expect = new DuctWriteExpect([DuctWritePreflight.Read(doc, DuctWritePreflight.Roots(request))]) }, preview);
}
