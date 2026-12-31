using Autodesk.Revit.DB.Mechanical;
using Pe.Revit.Failures;
using Pe.Revit.Operations;
using PeSdk.Public.Db;
using Pe.Shared.RevitData.Ducts;
using Serilog;

namespace Pe.Revit.Ducts;

public static class DuctFanAssigner {
    private sealed class Refused(string message) : Exception(message);

    public static DuctAssignFanResult Assign(
        Document doc,
        DuctAssignFanRequest request,
        CancellationToken cancellationToken = default
    ) {
        cancellationToken.ThrowIfCancellationRequested();
        if (DuctWritePreflight.Refusal(doc, request) is { } guard) return RefusedResult(doc, request, guard);
        return AssignCore(doc, request);
    }

    private static DuctAssignFanResult RefusedResult(Document doc, DuctAssignFanRequest request, string reason) {
        var system = doc.GetElement(request.SystemId.ToElementId()) as MechanicalSystem;
        return new DuctAssignFanResult(false, request.SystemId, request.UnitId, "refused", reason, null, null,
            system is null ? null : DuctSnapshots.RevitSystem(system), null);
    }

    private static DuctAssignFanResult AssignCore(Document doc, DuctAssignFanRequest request) {
        var system = doc.GetElement(request.SystemId.ToElementId()) as MechanicalSystem;
        var before = system is null ? null : DuctSnapshots.RevitSystem(system);
        DuctAssignFanResult Refuse(string reason, int? connector = null) =>
            new(false, request.SystemId, request.UnitId, "refused", reason, connector, null, before, null);
        if (system is null) return Refuse($"element {request.SystemId} is not a duct system");
        var label = (request.Slots ?? new DuctParameterSlotOverrides()).Resolve().Label;
        Connector port;
        try {
            port = Port(doc, system, request.UnitId, label);
        } catch (Refused r) {
            return Refuse(r.Message);
        }

        try {
            string check;
            DuctSystem after;
            IReadOnlyList<string> warnings;
            using (var transaction = DocumentTx.Begin(doc, $"Pe Assign Fan ({system.Name})",
                       DocumentTx.RejectErrors, [system.Id, port.Owner.Id])) {
                check = Write(doc, system, port, label, out after);
                warnings = transaction.CommitOrThrow().Warnings();
            }
            return new DuctAssignFanResult(false, request.SystemId, request.UnitId, "assigned", null, port.Id, check, before, after,
                warnings.Count > 0 ? warnings : null);
        } catch (Refused r) {
            return Refuse(r.Message, port.Id);
        } catch (Exception ex) when (MepConnectors.IsRevitFailure(ex) || ex is ArgumentException) {
            Log.Error(ex, "ducts.assign-fan {System} <- {Unit} failed", request.SystemId, request.UnitId);
            return Refuse($"Revit refused and the write rolled back ({ex.Message})", port.Id);
        }
    }

    private static Connector Port(Document doc, MechanicalSystem system, long unitId, string label) {
        if (system.BaseEquipment is { } current)
            throw new Refused(current.Id.Value() == unitId
                ? $"{unitId} is already the base equipment of {system.Name}"
                : $"{system.Name} already has base equipment ({Label(current, label)}); a swap drops it from the system's members and Revit does not put it back, so changing it is a person's, in Revit (Duct Systems > Select Equipment)");
        var unit = doc.GetElement(unitId.ToElementId()) ?? throw new Refused($"element {unitId} is not in the document");
        if (unit is not FamilyInstance || unit.Category?.ToBuiltInCategory() != BuiltInCategory.OST_MechanicalEquipment)
            throw new Refused($"{Label(unit, label)} is {unit.Category?.Name ?? "no category"}, not mechanical equipment");
        var ports = DuctSnapshots.HvacConnectors(unit).Where(c => c.ConnectorType == ConnectorType.End).ToList();
        if (ports.Count == 0) throw new Refused($"{Label(unit, label)} has no duct connector");
        var sameClass = ports.Where(c => ClassOf(c) == system.SystemType).ToList();
        if (sameClass.Count == 0)
            throw new Refused($"{Label(unit, label)} has no {Word(system.SystemType)} port (its ports are {string.Join(", ", ports.Select(c => Word(c.DuctSystemType)).Distinct())}); {system.Name} is {Word(system.SystemType)}");
        var members = sameClass.Where(c => SystemOf(c) == system.Id.Value()).ToList();
        var joined = sameClass.Where(c => SystemOf(c) is null && Partners(c).Any(p => SystemOf(p) == system.Id.Value())).ToList();
        var found = members.Count > 0 ? members : joined;
        if (found.Count == 1) return found[0];
        if (found.Count > 1)
            throw new Refused($"{Label(unit, label)} has {found.Count} {Word(system.SystemType)} ports in {system.Name}; which one is the base is a person's, in Revit");
        var elsewhere = sameClass.Select(c => Try(() => c.MEPSystem?.Name)).OfType<string>().Distinct().ToList();
        throw new Refused(elsewhere.Count > 0
            ? $"{Label(unit, label)}'s {Word(system.SystemType)} port is in {string.Join(", ", elsewhere)}, not {system.Name}; it is not connected to {system.Name}'s ducts"
            : $"{Label(unit, label)} is not connected to {system.Name}'s ducts");
    }

    private static string Write(Document doc, MechanicalSystem system, Connector port, string label, out DuctSystem after) {
        var (id, name, type, kind) = (system.Id, system.Name, system.GetTypeId(), system.SystemType);
        var unit = port.Owner.Id;
        if (SystemOf(port) == id.Value()) {
            var set = new ConnectorSet();
            set.Insert(port);
            system.Remove(set);
        }
        system.BaseEquipmentConnector = port;
        doc.Regenerate();
        var read = doc.GetElement(id) as MechanicalSystem ?? throw new Refused($"read back: system {id.Value()} is gone");
        var problems = new List<string>();
        if (read.BaseEquipment?.Id != unit)
            problems.Add($"the base equipment reads {(read.BaseEquipment is { } b ? Label(b, label) : "none")}, not {unit.Value()}");
        if (read.BaseEquipmentConnector?.Id != port.Id) problems.Add("the base connector is not the unit's port");
        if (read.Name != name) problems.Add($"the name changed from {name} to {read.Name}");
        if (read.GetTypeId() != type) problems.Add("the system type changed");
        if (read.SystemType != kind) problems.Add($"the classification changed from {Word(kind)} to {Word(read.SystemType)}");
        if (problems.Count > 0) throw new Refused("read back failed: " + string.Join("; ", problems));
        after = DuctSnapshots.RevitSystem(read);
        return $"{read.Name}: base equipment {Label(read.BaseEquipment!, label)} (connector {port.Id}), name, type and {Word(kind)} unchanged, {after.CriticalPathLossInWg?.ToString("0.###") ?? "no"} in-wg critical path";
    }

    private static IEnumerable<Connector> Partners(Connector c) =>
        c.IsConnected ? c.AllRefs.Cast<Connector>().Where(r => r.Owner.Id != c.Owner.Id) : [];

    internal static long? SystemOf(Connector c) {
        try {
            return c.MEPSystem?.Id.Value();
        } catch (Exception ex) when (MepConnectors.IsRevitFailure(ex)) {
            throw new Refused($"Revit could not say which system connector {c.Owner.Id.Value()}:{c.Id} is in ({ex.Message}), so the port can be neither picked nor proven unrelated; read the model again or pick the base in Revit");
        }
    }

    private static DuctSystemType ClassOf(Connector c) {
        try {
            return c.DuctSystemType;
        } catch (Exception ex) when (MepConnectors.IsRevitFailure(ex)) {
            throw new Refused($"Revit could not give connector {c.Owner.Id.Value()}:{c.Id}'s air classification ({ex.Message}), so it cannot be proven unrelated; read the model again or pick the base in Revit");
        }
    }

    private static string Label(Element e, string parameter) {
        var tag = DuctSnapshots.Label(e, parameter) ?? e.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)?.AsString();
        return $"{(string.IsNullOrWhiteSpace(tag) ? e.Name : tag)} ({e.Id.Value()})";
    }

    private static string Word(DuctSystemType t) => System.Text.RegularExpressions.Regex.Replace(t.ToString(), "([a-z])([A-Z])", "$1 $2");

    private static T? Try<T>(Func<T?> read) {
        try {
            return read();
        } catch (Exception ex) when (MepConnectors.IsRevitFailure(ex)) {
            return default;
        }
    }
}
