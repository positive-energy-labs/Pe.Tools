using Pe.Revit.Ducts;
using Pe.Revit.Operations;
using Pe.Shared.HostContracts.Run;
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
        RunHeal(doc, request with { Expect = new DuctWriteExpect([DuctWritePreflight.Read(doc, DuctHealer.TargetElementIds(request))]) }, preview);
    internal static DuctHealResult RunHeal(Document doc, DuctHealRequest request, bool preview) =>
        Run(doc, preview, () => DuctHealer.Heal(doc, request));

    internal static DuctAssignFanResult Assign(Document doc, DuctAssignFanRequest request, bool preview) =>
        Run(doc, preview, () => DuctFanAssigner.Assign(doc, request));

    private static T Run<T>(Document doc, bool preview, Func<T> write) {
        if (!preview) return write();
        var run = RunEnvelope.Execute(doc.Application, doc, new(RunMode.Preview), _ => write());
        if (run.Failure is { } failure) throw failure;
        Assert.That(run.Succeeded, Is.True, run.ViolationMessage);
        Assert.That(run.Diagnostics.PostRollbackRestored, Is.True);
        return run.Value!;
    }
}
