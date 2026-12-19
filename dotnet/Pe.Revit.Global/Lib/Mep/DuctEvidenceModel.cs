using System.Globalization;
using System.Text;
using Autodesk.Revit.DB.ExtensibleStorage;
using Autodesk.Revit.DB.Mechanical;
using Newtonsoft.Json;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Parameters;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Ducts;

namespace Pe.Revit.Global.Lib.Mep;

/// <summary>
///     The Revit half of the duct evidence (<see cref="DuctEvidenceScope" />): each reading is the raw native state a duct
///     decision can depend on, in canonical text. A failed read is reported as unreadable, never skipped. Connector flow
///     is never read under network-based calculations (the R2025 AccessViolation footgun in <see cref="DuctSnapshots" />);
///     it is reported as withheld instead, so no decision can rest on it.
/// </summary>
internal sealed class DuctEvidenceModel(Document doc) : IDuctEvidenceModel {
    private const int NearCap = 256;
    private readonly bool network = DuctSnapshots.NetworkCalculations(doc);
    private readonly Dictionary<Guid, Schema?> schemas = DuctSnapshots.LossSchemas();
    private List<DuctNode>? floating;

    public DuctEvidenceElement? Element(long id) {
        var e = doc.GetElement(id.ToElementId());
        if (e is null) return null;
        var ports = DuctSnapshots.HvacConnectors(e).OrderBy(c => c.Id).ToList();
        var type = e.GetTypeId();
        var cohort = e is FamilyInstance fi && DuctSnapshots.CategoryOf(e) == BuiltInCategory.OST_MechanicalEquipment ? fi.Symbol?.Id.Value() : null;
        return new DuctEvidenceElement(id, DuctSnapshots.Walkable(e) && DuctSnapshots.PassesThrough(e, ports),
            type == ElementId.InvalidElementId ? null : type.Value(), cohort, Read(() => ElementText(e)),
            ports.Select(Port).ToList());
    }

    public IReadOnlyDictionary<DuctEnd, DuctEvidenceNear> Near(IReadOnlyCollection<DuctEnd> ends, double envelopeIn) {
        var result = new Dictionary<DuctEnd, DuctEvidenceNear>();
        var origins = new Dictionary<DuctEnd, XYZ>();
        foreach (var end in ends) {
            try {
                var port = DuctSnapshots.HvacConnectors(doc.GetElement(end.Element.ToElementId())).First(c => c.Id == end.Connector);
                origins[end] = port.Origin;
            } catch (Exception ex) when (DuctSnapshots.IsRevitFailure(ex) || ex is InvalidOperationException or NullReferenceException) {
                result[end] = new DuctEvidenceNear([], [], $"the end's origin could not be read ({ex.Message})");
            }
        }
        if (origins.Count == 0) return result;
        // One OR'd collector pass for every end, as the health read does (one query per end cost ~147 ms on cloud Chadds).
        // The extra foot finds a duct body whose centerline is inside the envelope plus half its side.
        var half = envelopeIn / 12 + 1;
        var reach = envelopeIn / 12;
        var boxes = origins.Values.Select(o => (ElementFilter)new BoundingBoxIntersectsFilter(new Outline(o - new XYZ(half, half, half), o + new XYZ(half, half, half)))).ToList();
        List<(long Id, BoundingBoxXYZ Box, List<XYZ> Vacant)> hits;
        try {
            hits = new FilteredElementCollector(doc)
                .WherePasses(new ElementMulticategoryFilter(DuctSnapshots.WalkCategories))
                .WhereElementIsNotElementType()
                .WhereElementIsViewIndependent()
                .WherePasses(boxes.Count == 1 ? boxes[0] : new LogicalOrFilter(boxes))
                .ToElements()
                .Select(h => (h.Id.Value(), h.get_BoundingBox(null), DuctSnapshots.HvacConnectors(h)
                    .Where(c => c.ConnectorType == ConnectorType.End && !DuctSnapshots.Peers(c).Any())
                    .Select(c => c.Origin).ToList()))
                .ToList();
        } catch (Exception ex) when (DuctSnapshots.IsRevitFailure(ex)) {
            foreach (var end in origins.Keys) result[end] = new DuctEvidenceNear([], [], $"the envelope search failed ({ex.Message})");
            return result;
        }
        foreach (var (end, o) in origins) {
            var inside = hits.Where(h => h.Box is { } b
                                         && b.Min.X <= o.X + half && b.Max.X >= o.X - half
                                         && b.Min.Y <= o.Y + half && b.Max.Y >= o.Y - half
                                         && b.Min.Z <= o.Z + half && b.Max.Z >= o.Z - half).ToList();
            if (inside.Count > NearCap) {
                result[end] = new DuctEvidenceNear([], [], $"more than {NearCap} elements meet this end's {envelopeIn} in envelope");
                continue;
            }
            result[end] = new DuctEvidenceNear(inside.Select(h => h.Id).ToList(),
                inside.Where(h => h.Vacant.Any(v => v.DistanceTo(o) <= reach)).Select(h => h.Id).ToList());
        }
        return result;
    }

    public IReadOnlyList<long> Inline(IReadOnlyCollection<long> walked) =>
        DuctSnapshots.FloatingInlineIds(doc, walked, ref this.floating);

    public DuctReading? System(long id) =>
        doc.GetElement(id.ToElementId()) is MechanicalSystem m ? Read(() => SystemText(m)) : null;

    public DuctReading? Type(long id) =>
        doc.GetElement(id.ToElementId()) is ElementType t ? Read(() => TypeText(t)) : null;

    public IReadOnlyList<long>? Cohort(long typeId) {
        try {
            return new FilteredElementCollector(doc).WherePasses(new FamilyInstanceFilter(doc, typeId.ToElementId()))
                .ToElementIds().Select(i => i.Value()).OrderBy(i => i).ToList();
        } catch (Exception ex) when (DuctSnapshots.IsRevitFailure(ex)) {
            return null;
        }
    }

    private DuctEvidencePort Port(Connector c) {
        IReadOnlyList<long>? peers;
        try {
            peers = DuctSnapshots.Peers(c).Select(p => p.Owner).Where(DuctSnapshots.Walkable).Select(o => o.Id.Value()).Distinct().OrderBy(i => i).ToList();
        } catch (Exception ex) when (DuctSnapshots.IsRevitFailure(ex)) {
            peers = null;
        }
        long? system;
        try {
            system = c.MEPSystem?.Id.Value();
        } catch (Exception ex) when (DuctSnapshots.IsRevitFailure(ex)) {
            system = null;
        }
        var flow = this.network
            ? DuctReading.Withhold("network-based calculations: Revit's connector flow is not read")
            : Read(() => Raw(c.Flow));
        return new DuctEvidencePort(c.Id, Read(() => PortText(c)), flow, peers, system);
    }

    private static string PortText(Connector c) {
        var text = new StringBuilder();
        text.Append(c.ConnectorType).Append('@').Append(Xyz(c.Origin)).Append('/').Append(c.Shape).Append('/')
            .Append(c.Shape == ConnectorProfileType.Round ? Raw(c.Radius) : $"{Raw(c.Width)}x{Raw(c.Height)}").Append('/');
        var frame = c.CoordinateSystem;
        text.Append(Xyz(frame.BasisZ)).Append('>').Append(Xyz(frame.BasisX)).Append('/')
            .Append(c.DuctSystemType).Append('/').Append(c.Direction).Append("/sys=").Append(c.MEPSystem?.Id.Value())
            .Append("/to=").Append(string.Join("|", DuctSnapshots.Peers(c).Select(o => $"{o.Owner.Id.Value()}:{o.Id}").OrderBy(k => k, StringComparer.Ordinal)));
        // A unit's port that is in no system is picked by the system of each connector joined to it (DuctFanAssigner.Port).
        // Peer ids and the system's member set cannot say which connector of a multiport partner is in the system, so
        // each partner connector (the assigner's own Partners) is read here with its own system. A partner in no system
        // reads as an empty system; a system Revit fails to report throws, so the whole port reading is unreadable (Read)
        // and refuses wherever a door needs it, never matching "none" (decision.md §2). The assigner refuses the same
        // failure itself (DuctFanAssigner.SystemOf).
        if (DuctSnapshots.CategoryOf(c.Owner) == BuiltInCategory.OST_MechanicalEquipment)
            text.Append("/partners=").Append(string.Join("|", DuctFanAssigner.Partners(c)
                .Select(p => $"{p.Owner.Id.Value()}:{p.Id}@{p.MEPSystem?.Id.Value()}").OrderBy(k => k, StringComparer.Ordinal)));
        if (DuctSnapshots.CategoryOf(c.Owner) == BuiltInCategory.OST_DuctTerminal)
            text.Append("/assigned=").Append(c.AssignedDuctLossMethod).Append(':').Append(Raw(c.AssignedPressureDrop));
        return text.ToString();
    }

    /// <summary>
    ///     Place, type and level, flips, every loss server entity the element holds (active or not), and every instance
    ///     parameter: `unset` when it has no value, its raw storage value otherwise (0 is a value).
    /// </summary>
    private string ElementText(Element e) {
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
            default:
                if (e.get_BoundingBox(null) is { } box) text.Append(";box=").Append(Xyz(box.Min)).Append('|').Append(Xyz(box.Max));
                break;
        }
        if (e is FamilyInstance fi) text.Append(";flip=").Append(fi.HandFlipped).Append('/').Append(fi.FacingFlipped).Append('/').Append(fi.Mirrored);
        if (e.get_Parameter(BuiltInParameter.RBS_DUCT_FITTING_LOSS_METHOD_SERVER_PARAM) is { } server)
            text.Append(";server=").Append(server.AsString());
        foreach (var (id, schema) in this.schemas.OrderBy(kv => kv.Key)) {
            if (schema is null || !schema.ReadAccessGranted()) continue;
            var entity = e.GetEntity(schema);
            if (entity is null || !entity.IsValid()) continue;
            text.Append(";entity ").Append(id.ToString("D")).Append('{');
            foreach (var field in schema.ListFields().Where(f => f.ValueType == typeof(string)).OrderBy(f => f.FieldName, StringComparer.Ordinal))
                text.Append(field.FieldName).Append('=').Append(entity.Get<string>(field)).Append(';');
            text.Append('}');
        }
        text.Append(";values ").Append(Values(e));
        return text.ToString();
    }

    private static string TypeText(ElementType t) {
        var text = new StringBuilder("values ").Append(Values(t));
        if (t is MEPCurveType curveType && curveType.RoutingPreferenceManager is { } routing)
            foreach (RoutingPreferenceRuleGroupType group in Enum.GetValues(typeof(RoutingPreferenceRuleGroupType))) {
                int count;
                try { count = routing.GetNumberOfRules(group); }
                catch (Autodesk.Revit.Exceptions.ArgumentException) { continue; } // a group this curve type has no rules list for
                text.Append(";routing ").Append(group).Append('=');
                for (var k = 0; k < count; k++) {
                    var rule = routing.GetRule(group, k);
                    text.Append(rule.MEPPartId.Value()).Append('[');
                    for (var n = 0; n < rule.NumberOfCriteria; n++)
                        if (rule.GetCriterion(n) is PrimarySizeCriterion size)
                            text.Append(Raw(size.MinimumSize)).Append('-').Append(Raw(size.MaximumSize)).Append(',');
                    text.Append(']');
                }
            }
        return text.ToString();
    }

    /// <summary>The system's identity, connectivity, base equipment, critical path and sections, and its members.</summary>
    private static string SystemText(MechanicalSystem m) {
        var count = m.SectionsCount;
        var revit = DuctSnapshots.RevitSystem(m);
        if (revit.Sections.Count < count)
            throw new InvalidOperationException($"Revit reports {count} sections and {revit.Sections.Count} could be read");
        var text = new StringBuilder();
        text.Append("unique=").Append(m.UniqueId).Append(";type=").Append(m.GetTypeId().Value()).Append(";class=").Append(m.SystemType)
            .Append(";well=").Append(m.IsWellConnected).Append(";base=").Append(m.BaseEquipment?.Id.Value()).Append(':').Append(m.BaseEquipmentConnector?.Id)
            .Append(";critical=").Append(string.Join(",", m.GetCriticalPathSectionNumbers() ?? []))
            .Append(";revit=").Append(JsonConvert.SerializeObject(revit));
        IEnumerable<long> Ids(ElementSet? set) => (set ?? new ElementSet()).Cast<Element>().Select(x => x.Id.Value()).OrderBy(x => x);
        text.Append(";network=").Append(string.Join(",", Ids(m.DuctNetwork))).Append(";elements=").Append(string.Join(",", Ids(m.Elements)));
        return text.ToString();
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

    private static DuctReading Read(Func<string> read) {
        try {
            return DuctReading.Value(read());
        } catch (Exception ex) when (DuctSnapshots.IsRevitFailure(ex) || ex is InvalidOperationException or NullReferenceException) {
            return DuctReading.Failed(ex.Message);
        }
    }

    private static string Xyz(XYZ p) => $"{Raw(p.X)},{Raw(p.Y)},{Raw(p.Z)}";

    private static string Raw(double v) => v.ToString("R", CultureInfo.InvariantCulture);
}

/// <summary>
///     The one native preflight every duct write door calls before it plans or opens a transaction (raze MAP R4):
///     `ducts.apply` and `ducts.apply.plan`, `ducts.heal` and `ducts.heal.preview`, `ducts.assign-fan` and
///     `ducts.assign-fan.preview`. Each door's scope is derived here from its own request and the live model, never
///     from a caller's list. It adds to the existing checks (the dispatcher's exact opening, revision and source, the
///     store's revision and bytes, the shared-type scope, the held acts) and relaxes none. ADR 0038/0052 holds: no
///     duct write saves or synchronizes, and Revit refuses both while a write's transaction is open.
/// </summary>
public static class DuctWritePreflight {
    /// <summary>
    ///     A loss write: every written element walks by the walk's rule; a fan static (equipment row) is priced over
    ///     every port of its unit, and over every unit of a family type that owns the static, so those are origins.
    ///     A type-owned fan static or fan flow also depends on who shares the type. Every open end's possible
    ///     continuations inside the envelope are followed: the near fan's static can rest on a far side no write names.
    /// </summary>
    public static DuctEvidenceRoots Roots(Document doc, DuctApplyRequest request) {
        var slots = (request.Slots ?? new DuctParameterSlotOverrides()).Resolve();
        var origins = new SortedSet<long>();
        var seeds = new SortedSet<long>();
        var cohorts = new SortedSet<long>();
        long? SharedType(long id, string? slot) =>
            slot is not null && doc.GetElement(id.ToElementId()) is { } e && DuctApplier.ResolveFanParameter(e, slot) is { } p
            && p.Element is FamilySymbol type && type.Id != e.Id ? type.Id.Value() : null;
        foreach (var w in request.Equipment ?? []) {
            origins.Add(w.Id);
            if (SharedType(w.Id, slots.RequiredEsp) is not { } type) continue;
            cohorts.Add(type);
            foreach (var peer in new DuctEvidenceModel(doc).Cohort(type) ?? []) origins.Add(peer);
        }
        foreach (var w in request.EquipmentFlows ?? []) {
            seeds.Add(w.Id);
            if (SharedType(w.Id, slots.FanFlow) is { } type) cohorts.Add(type);
        }
        foreach (var id in (request.Fittings ?? []).Select(w => w.Id)
                     .Concat((request.Components ?? []).Select(w => w.Id))
                     .Concat((request.Terminals ?? []).Select(w => w.Id))
                     .Concat((request.TerminalFlows ?? []).Select(w => w.Id)))
            seeds.Add(id);
        seeds.ExceptWith(origins);
        return origins.Count + seeds.Count == 0
            ? DuctEvidenceRoots.None
            : new DuctEvidenceRoots(origins.ToList(), seeds.ToList(), [], cohorts.ToList(), Walk: true, Continue: true);
    }

    /// <summary>
    ///     A heal: every element an item names, walked by the walk's rule (its connectivity decides which ends pair),
    ///     each open end's neighbourhood within the envelope (the facing and nearest ends, the dangling search), and
    ///     the systems they sit in. A cap rests on its end's measured flow; withheld flow cannot support one.
    /// </summary>
    public static DuctEvidenceRoots Roots(DuctHealRequest request) =>
        new([], DuctHealer.TargetElementIds(request), [], [], Walk: true, Continue: false);

    public static string? Refusal(Document doc, DuctApplyRequest request) =>
        Judge(doc, request.Expect, Capture(doc, Roots(doc, request)), []);

    public static string? Refusal(Document doc, DuctHealRequest request) =>
        Judge(doc, request.Expect, Capture(doc, Roots(request)),
            request.Groups.SelectMany(g => g.Items).Where(i => i.Kind == DuctHealKind.Cap).Select(i => $"flow:{i.End}"));

    /// <summary>
    ///     A fan assignment decides from the system (its classification, members and base equipment) and the unit's end
    ///     ports of the system's classification (their system and partners pick the port). A port of another
    ///     classification is cleanly unrelated once its classification reads; an unreadable one cannot be proven
    ///     unrelated and refuses.
    /// </summary>
    public static string? Refusal(Document doc, DuctAssignFanRequest request) {
        var subjects = new List<string> { $"system:{request.SystemId}" };
        var omissions = new List<string>();
        var kind = (doc.GetElement(request.SystemId.ToElementId()) as MechanicalSystem)?.SystemType;
        if (doc.GetElement(request.UnitId.ToElementId()) is not { } unit) subjects.Add($"element:{request.UnitId}");
        else
            foreach (var port in DuctSnapshots.HvacConnectors(unit).Where(c => c.ConnectorType == ConnectorType.End)) {
                DuctSystemType classification;
                try { classification = port.DuctSystemType; }
                catch (Exception ex) when (DuctSnapshots.IsRevitFailure(ex)) {
                    omissions.Add($"port:{request.UnitId}:{port.Id}: its classification could not be read, so it cannot be proven unrelated");
                    continue;
                }
                if (kind is null || classification == kind) subjects.Add($"port:{request.UnitId}:{port.Id}");
            }
        var live = DuctEvidenceScope.Subjects(new DuctEvidenceModel(doc), subjects);
        return Judge(doc, request.Expect, live with { Omissions = [.. live.Omissions, .. omissions] }, []);
    }

    /// <summary>One read's evidence over <paramref name="roots" />, sealed; the snapshot reads attach it.</summary>
    public static DuctEvidence Read(Document doc, DuctEvidenceRoots roots, IEnumerable<string>? omissions = null) {
        var capture = Capture(doc, roots);
        return DuctEvidence.Seal(Opening(doc), Store(doc), DuctEvidence.Authoritative, roots, capture.Facts,
            capture.Omissions.Concat(omissions ?? []));
    }

    private static DuctEvidenceCapture Capture(Document doc, DuctEvidenceRoots roots) =>
        DuctEvidenceScope.Capture(new DuctEvidenceModel(doc), roots, DuctEvidence.Authoritative);

    private static string? Judge(Document doc, DuctWriteExpect? expect, DuctEvidenceCapture live, IEnumerable<string> measuredOnly) =>
        DuctEvidenceJudge.Refusal(DuctEvidenceJudge.Judge(expect, Opening(doc), Store(doc), live, measuredOnly));

    private static string Store(Document doc) => DuctEvidence.StoreOf(OwnerBlobStore.Read(doc, DuctLossStore.Owner).Raw);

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
