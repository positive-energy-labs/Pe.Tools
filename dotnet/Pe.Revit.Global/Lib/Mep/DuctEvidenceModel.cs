using System.Globalization;
using System.Text;
using Autodesk.Revit.DB.ExtensibleStorage;
using Autodesk.Revit.DB.ExternalService;
using Autodesk.Revit.DB.Mechanical;
using Pe.Revit.Loader.Documents;
using Pe.Shared.RevitData.Ducts;

namespace Pe.Revit.Global.Lib.Mep;

/// <summary>
///     The Revit half of the duct evidence: each element's state is a digest of the raw native state a hand edit
///     changes, in canonical text. A failed read is unreadable, never skipped. Connector flow is not read (the R2025
///     AccessViolation footgun in <see cref="DuctSnapshots" />), so a recalculated flow alone never refuses a write.
/// </summary>
internal static class DuctEvidenceModel {
    /// <summary>A loss server's entity schema; Failure says why it could not be looked up.</summary>
    private sealed record LossSchema(Guid Server, Schema? Schema, string? Failure);

    /// <summary>Each id's state now.</summary>
    internal static IReadOnlyDictionary<long, string> Measure(Document doc, IEnumerable<long> ids) {
        var schemas = LossSchemas();
        return ids.Distinct().ToDictionary(id => id, id => {
            var e = doc.GetElement(id.ToElementId());
            if (e is null) return DuctEvidence.Absent;
            try {
                return DuctEvidence.StateOf(e is MechanicalSystem m ? SystemText(m) : ElementText(doc, e, schemas));
            } catch (Exception ex) when (DuctSnapshots.IsRevitFailure(ex) || ex is InvalidOperationException or NullReferenceException) {
                return DuctEvidence.Unreadable;
            }
        });
    }

    /// <summary>
    ///     Place, type and level, flips, every loss server entity the element holds, every instance and type parameter
    ///     (`unset` when it has no value; 0 is a value) and each port's place, size, frame, system and connections.
    /// </summary>
    private static string ElementText(Document doc, Element e, IReadOnlyList<LossSchema> schemas) {
        var text = new StringBuilder();
        text.Append("cat=").Append(e.Category?.Id.Value()).Append(";type=").Append(e.GetTypeId().Value())
            .Append(";level=").Append(e.LevelId.Value()).Append(";unique=").Append(e.UniqueId);
        switch (e.Location) {
            case LocationPoint lp:
                text.Append(";at=").Append(Xyz(lp.Point)).Append(";rot=").Append(Raw(lp.Rotation));
                break;
            case LocationCurve when e is FlexDuct flex:
                text.Append(";points=").Append(string.Join("|", flex.Points.Select(Xyz)));
                break;
            case LocationCurve { Curve: { } curve }:
                text.Append(";ends=").Append(Xyz(curve.GetEndPoint(0))).Append('|').Append(Xyz(curve.GetEndPoint(1)));
                break;
        }
        if (e is FamilyInstance fi) text.Append(";flip=").Append(fi.HandFlipped).Append('/').Append(fi.FacingFlipped).Append('/').Append(fi.Mirrored);
        foreach (var (id, schema, failure) in schemas) {
            // A schema that failed or refuses read access could hide a designer's loss setting, so the element is unreadable.
            if (failure is not null) throw new InvalidOperationException($"loss server {id:D}: its entity schema could not be read ({failure})");
            if (schema is null) continue;
            if (!schema.ReadAccessGranted()) throw new InvalidOperationException($"loss server {id:D}: its entity schema refuses read access");
            var entity = e.GetEntity(schema);
            if (entity is null || !entity.IsValid()) continue;
            text.Append(";entity ").Append(id.ToString("D")).Append('{');
            foreach (var field in schema.ListFields().Where(f => f.ValueType == typeof(string)).OrderBy(f => f.FieldName, StringComparer.Ordinal))
                text.Append(field.FieldName).Append('=').Append(entity.Get<string>(field)).Append(';');
            text.Append('}');
        }
        text.Append(";values ").Append(Values(e));
        // A type-owned fan static or flow is the type's parameter: an edit to the type changes every instance's state.
        if (doc.GetElement(e.GetTypeId()) is ElementType type) text.Append(";type-values ").Append(Values(type));
        foreach (var c in DuctSnapshots.HvacConnectors(e).OrderBy(c => c.Id)) {
            text.Append(";port ").Append(c.Id).Append(' ').Append(c.ConnectorType).Append('@').Append(Xyz(c.Origin)).Append('/').Append(c.Shape).Append('/')
                .Append(c.Shape == ConnectorProfileType.Round ? Raw(c.Radius) : $"{Raw(c.Width)}x{Raw(c.Height)}").Append('/')
                .Append(Xyz(c.CoordinateSystem.BasisZ)).Append('>').Append(Xyz(c.CoordinateSystem.BasisX)).Append('/')
                .Append(c.DuctSystemType).Append('/').Append(c.Direction).Append("/sys=").Append(c.MEPSystem?.Id.Value())
                .Append("/to=").Append(string.Join("|", MepConnectors.Peers(c, Domain.DomainHvac).Select(o => $"{o.Owner.Id.Value()}:{o.Id}").OrderBy(k => k, StringComparer.Ordinal)));
            if (DuctSnapshots.CategoryOf(e) == BuiltInCategory.OST_DuctTerminal)
                text.Append("/assigned=").Append(c.AssignedDuctLossMethod).Append(':').Append(Raw(c.AssignedPressureDrop));
        }
        return text.ToString();
    }

    /// <summary>What a fan assignment decides from: the system's identity, classification, base equipment and members.</summary>
    private static string SystemText(MechanicalSystem m) {
        IEnumerable<long> Ids(ElementSet? set) => (set ?? new ElementSet()).Cast<Element>().Select(x => x.Id.Value()).OrderBy(x => x);
        return $"unique={m.UniqueId};type={m.GetTypeId().Value()};class={m.SystemType};base={m.BaseEquipment?.Id.Value()}:{m.BaseEquipmentConnector?.Id}"
               + $";network={string.Join(",", Ids(m.DuctNetwork))};elements={string.Join(",", Ids(m.Elements))}";
    }

    /// <summary>Every parameter by id, `unset` when it has no value: a parameter the element lacks is simply not listed.</summary>
    private static string Values(Element owner) {
        var values = new SortedDictionary<string, string>(StringComparer.Ordinal);
        foreach (Parameter p in owner.Parameters) {
            var key = p.Id.Value().ToString(CultureInfo.InvariantCulture);
            while (values.ContainsKey(key)) key += "'";
            values[key] = !p.HasValue ? "unset" : p.StorageType switch {
                StorageType.Double => "d" + Raw(p.AsDouble()),
                StorageType.Integer => "i" + p.AsInteger().ToString(CultureInfo.InvariantCulture),
                StorageType.String => "s" + (p.AsString() ?? ""),
                StorageType.ElementId => "e" + p.AsElementId().Value().ToString(CultureInfo.InvariantCulture),
                _ => "none"
            };
        }
        return string.Join(";", values.Select(kv => $"{kv.Key}={kv.Value}"));
    }

    /// <summary>The loss servers' entity schemas (the snapshot's own known servers); a server Revit does not register has none.</summary>
    private static IReadOnlyList<LossSchema> LossSchemas() {
        ExternalService? service;
        try {
            service = ExternalServiceRegistry.GetService(ExternalServices.BuiltInExternalServices.DuctFittingAndAccessoryPressureDropService);
        } catch (Exception ex) when (DuctSnapshots.IsRevitFailure(ex)) {
            service = null;
        }
        return DuctSnapshots.LossSchemas().Keys.OrderBy(id => id).Select(id => {
            if (service is null) return new LossSchema(id, null, "the pressure drop service could not be read");
            try {
                return new LossSchema(id, (service.GetServer(id) as IDuctFittingAndAccessoryPressureDropServer)?.GetDataSchema(), null);
            } catch (Exception ex) when (DuctSnapshots.IsRevitFailure(ex)) {
                return new LossSchema(id, null, ex.Message);
            }
        }).ToList();
    }

    private static string Xyz(XYZ p) => $"{Raw(p.X)},{Raw(p.Y)},{Raw(p.Z)}";

    private static string Raw(double v) => v.ToString("R", CultureInfo.InvariantCulture);
}

/// <summary>
///     The one native preflight every duct write door calls before it plans or opens a transaction: `ducts.apply` and
///     `ducts.apply.plan`, `ducts.heal` and `ducts.heal.preview`, `ducts.assign-fan` and `ducts.assign-fan.preview`.
///     Each door measures only the elements it writes. ADR 0038/0052 holds: no duct write saves or synchronizes.
/// </summary>
public static class DuctWritePreflight {
    /// <summary>A loss write touches every element a row names.</summary>
    public static string? Refusal(Document doc, DuctApplyRequest request) =>
        Judge(doc, request.Expect, (request.Fittings ?? []).Select(w => w.Id)
            .Concat((request.Components ?? []).Select(w => w.Id))
            .Concat((request.Terminals ?? []).Select(w => w.Id))
            .Concat((request.TerminalFlows ?? []).Select(w => w.Id))
            .Concat((request.Equipment ?? []).Select(w => w.Id))
            .Concat((request.EquipmentFlows ?? []).Select(w => w.Id)));

    /// <summary>A heal touches every element an item's ends name.</summary>
    public static string? Refusal(Document doc, DuctHealRequest request) => Judge(doc, request.Expect, DuctHealer.TargetElementIds(request));

    /// <summary>A fan assignment touches the system and the unit.</summary>
    public static string? Refusal(Document doc, DuctAssignFanRequest request) => Judge(doc, request.Expect, [request.SystemId, request.UnitId]);

    /// <summary>One read's evidence over <paramref name="ids" />; the snapshot reads attach it.</summary>
    public static DuctEvidence Read(Document doc, IEnumerable<long> ids) =>
        new(Opening(doc), DuctEvidenceModel.Measure(doc, ids).OrderBy(kv => kv.Key).Select(kv => new DuctEvidenceFact(kv.Key, kv.Value)).ToList());

    private static string? Judge(Document doc, DuctWriteExpect? expect, IEnumerable<long> targets) =>
        DuctEvidenceJudge.Refusal(expect, Opening(doc), DuctEvidenceModel.Measure(doc, targets));

    /// <summary>The live opening and revision, or null when the SDK cannot identify the document: the judge refuses that.</summary>
    private static DuctEvidenceOpening? Opening(Document doc) {
        try {
            var basis = PeDocumentIdentity.Observe(doc);
            var fence = basis.Fence;
            return new DuctEvidenceOpening(basis.Key.Value, basis.Source.Value,
                new DuctEvidenceFence(fence.IncarnationId, fence.OpenId, fence.KeyEpoch), basis.Revision);
        } catch (Exception) {
            // Fail closed: whatever the SDK throws for an unidentified document, the judge refuses a null opening.
            return null;
        }
    }
}
