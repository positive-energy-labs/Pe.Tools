using Pe.Revit.Global.Lib.Mep;
using Pe.Shared.RevitData.Ducts;

namespace Pe.Revit.Tests;

internal static class ObservedDuctWrites {
    internal static DuctApplyRequest Observed(Document doc, DuctApplyRequest request) =>
        request with {
            Expect = new DuctWriteExpect([DuctWritePreflight.Read(doc, request.Fittings.Select(w => w.Id).Concat(request.Components.Select(w => w.Id))
                .Concat(request.Terminals.Select(w => w.Id)).Concat(request.TerminalFlows.Select(w => w.Id))
                .Concat(request.Equipment.Select(w => w.Id)).Concat(request.EquipmentFlows.Select(w => w.Id)))])
        };

    internal static DuctApplyResult Apply(Document doc, DuctApplyRequest request, bool preview) =>
        DuctApplier.Apply(doc, Observed(doc, request), preview);

    internal static DuctHealResult Heal(Document doc, DuctHealRequest request, bool preview) =>
        DuctHealer.Heal(doc, request with { Expect = new DuctWriteExpect([DuctWritePreflight.Read(doc, DuctHealer.TargetElementIds(request))]) }, preview);
}
