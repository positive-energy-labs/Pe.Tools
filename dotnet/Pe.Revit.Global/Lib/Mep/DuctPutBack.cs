using Pe.Revit.DocumentData.Parameters;
using Pe.Revit.Failures;
using Pe.Revit.Parameters;
using Pe.Revit.Tasks;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Ducts;
using Serilog;

namespace Pe.Revit.Global.Lib.Mep;

public static class DuctPutBack {
    public static DuctPutBackResult Run(Document doc, DuctPutBackRequest request) {
        var edits = request.Values.Select(value => new ParameterValueEdit(value.Wrote.ElementId, value.Wrote.ParameterId,
            Value: value.Was.RawValue, RawInternal: true,
            Expected: value.Wrote, UniqueId: value.Wrote.UniqueId)).ToList();
        using var group = new TransactionGroup(doc, "Pe Put Back Duct Values");
        _ = group.Start();
        IReadOnlyList<ParameterValueEditResult> written = [];
        string? lost = null;
        var warnings = new List<string>();
        try {
            written = ParameterValueApplier.Apply(doc, new ParameterValueApplyRequest(edits, TransactionName: "Pe Put Back Duct Values"), warnings).Results;
            var back = request.Values.Where((_, index) => written[index].Ok).ToList();
            if (back.Count > 0) {
                ForgetWrites(doc, back, warnings);
                if (group.Assimilate() is not TransactionStatus.Committed and var status) lost = $"Revit did not keep the change ({status}).";
            }
        } catch (Exception ex) when (DuctSnapshots.IsRevitFailure(ex)) {
            Log.Error(ex, "ducts.put-back failed");
            lost = $"Nothing was put back: {ex.Message}";
        }
        if (group.HasStarted() && !group.HasEnded()) _ = group.RollBack();
        var live = ParameterValueApplier.Apply(doc, new ParameterValueApplyRequest(edits, DryRun: true)).Results;
        return new DuctPutBackResult(edits.Select((_, index) => {
            var done = index < written.Count ? written[index] : null;
            var kept = lost is null && done is { Ok: true };
            return new DuctPutBackOutcome(kept, kept ? null : done is { Ok: false } ? done.Error : lost, 
                live[index].Current is { } now ? now with { ElementLabel = request.Values[index].Was.ElementLabel } : null);
        }).ToList(), lost is null && warnings.Count > 0 ? warnings : null);
    }

    private static void ForgetWrites(Document doc, IReadOnlyList<DuctPutBackValue> back, List<string> warnings) {
        if (back.All(value => value.Kind == "equipment")) return;
        var blob = OwnerBlobStore.Read(doc, DuctLossStore.Owner);
        var read = DuctLossStore.Read(blob);
        if (read.Refusal is { } refusal) throw new InvalidOperationException(refusal);
        if (read.Value is not { } stored) return;
        Dictionary<string, T> Without<T>(string kind, Dictionary<string, T> records) {
            var owners = back.Where(value => value.Kind == kind).Select(value => doc.GetElement(value.Wrote.UniqueId)).OfType<Element>().ToList();
            return DuctLossStore.Overlay(records, null, records.Keys.Where(key => owners.Any(owner =>
                owner.UniqueId == key || owner is ElementType && doc.GetElement(key)?.GetTypeId() == owner.Id)).ToList());
        }
        var next = stored with {
            Terminals = Without("terminal", stored.Terminals),
            TerminalFlows = Without("terminal-flow", stored.TerminalFlows),
            EquipmentFlows = Without("equipment-flow", stored.EquipmentFlows),
            WorkRevision = stored.WorkRevision + 1
        };
        if (next.Terminals.Count == stored.Terminals.Count && next.TerminalFlows.Count == stored.TerminalFlows.Count
            && next.EquipmentFlows.Count == stored.EquipmentFlows.Count) return;
        using var transaction = DocumentSandbox.BeginCommit(doc, "Pe Forget Put Back Duct Values", DocumentTx.RejectErrors, [doc.ProjectInformation.Id]);
        _ = OwnerBlobStore.Write(doc, DuctLossStore.Owner, next.ToData());
        warnings.AddRange(transaction.CommitOrThrow().Warnings());
    }
}
