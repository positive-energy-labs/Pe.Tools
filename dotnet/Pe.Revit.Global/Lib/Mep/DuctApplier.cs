using Newtonsoft.Json;
using Autodesk.Revit.DB.ExtensibleStorage;
using Autodesk.Revit.DB.ExternalService;
using Autodesk.Revit.DB.Mechanical;
using Pe.Revit.Failures;
using Pe.Revit.Parameters;
using Pe.Revit.Tasks;
using Pe.Shared.Product;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Ducts;
using Pe.Shared.RevitData.Serialization;
using Serilog;
using System.Globalization;
using static Pe.Revit.Global.Lib.Mep.DuctLossEntities;

namespace Pe.Revit.Global.Lib.Mep;

internal static class DuctLossEntities {
    [NativeHome("specificCoefficient", "entity")]
    private const string SpecificCoefficientId = "5a598293-1504-46cc-a9c0-de55c82848b9";
    [NativeHome("specificLoss", "entity")]
    private const string SpecificLossId = "46245996-eebb-4536-ac17-9c1cd917d8cf";

    internal static readonly Guid SpecificCoefficient = new(SpecificCoefficientId);
    internal static readonly Guid SpecificLoss = new(SpecificLossId);
}

/// <summary>
///     The Revit half of `ducts.apply`. Plans every write first (preview stops there, no transaction), then follows
///     the campaign recipe (pressure-drop ledger): every targeted fitting and accessory to Not Defined and committed,
///     then each one's server entity and its server, terminal connector drops, fan static and Pe's store, committed.
///     Fittings go to the Pe loss server (live) or Specific Coefficient (the frozen export); Revit's own table route
///     is never written, it keeps a stale per-leg slot across method switches (Decided 2026-10-08, 2026-10-12). The
///     commits sit in one TransactionGroup: a failed stage rolls the whole apply back and names itself, a clean
///     apply is one undo step.
/// </summary>
public static class DuctApplier {
    private static readonly Guid NotDefined = new("76eff5da-2e71-45f7-b940-cc5716328ba0");
    private static readonly Guid AshraeTable = new("8baf7d75-8b9b-46d0-b8ce-3ad1c19e6b19");

    // The entity fields of Revit's servers (campaign s6_schemas, V2 e1_elbowpd). PressureLoss is internal units.
    private const string CoefficientField = "Coefficient";
    private const string PressureLossField = "PressureLoss";
    private const string TableField = "ASHRAETableName";

    private static readonly ForgeTypeId InWg = UnitTypeId.InchesOfWater60DegreesFahrenheit;
    private static readonly ForgeTypeId Cfm = UnitTypeId.CubicFeetPerMinute;

    public static (DuctLossStore? Store, string? Error) ReadStore(Document doc) {
        var (_, read, _) = ReadStoreState(doc);
        return (read.Value, read.Refusal);
    }

    internal static (OwnerBlobRead Blob, OwnerValue<DuctLossStore> Read, OwnerBlobReplacement? Replacement) ReadStoreState(Document doc, bool reportReplacement = true) {
        var blob = OwnerBlobStore.Read(doc, DuctLossStore.Owner);
        var read = DuctLossStore.Read(blob);
        var replacement = reportReplacement ? blob.Replacement : null;
        return (blob, read, replacement);
    }

    /// <summary>One planned target. Write runs inside the stage's transaction and returns the After text.</summary>
    private sealed record Item(long? Id, string Kind, string? Before) {
        /// <summary>A store entry's key: the slot name, or the verdict's issue or finding id.</summary>
        public string? Key { get; init; }
        public string? ElementLabel { get; init; }
        public string? UniqueId { get; init; }
        public string? Parameter { get; init; }
        public string? Scope { get; init; }
        public IReadOnlyList<DuctParameterChange>? Changes { get; init; }
        public double? ReportedPressureDropInWg { get; init; }
        public string Outcome { get; set; } = "planned";
        public string? Reason { get; set; }
        public string? After { get; set; }
        public Func<string>? Write { get; set; }
        public Element? Element { get; init; }
        /// <summary>Fan parameters: the element that owns the written parameter (the instance, or its shared type).</summary>
        public ElementId? Owner { get; init; }
        /// <summary>Fittings and accessories: the server to set after the Not Defined commit, and its entity fields.</summary>
        public (Guid Server, Schema Schema, IReadOnlyList<(string Field, string Value)> Fields)? Loss { get; init; }

        public Item Refuse(string reason) {
            this.Outcome = "refused";
            this.Reason = reason;
            return this;
        }

        public Item Unchanged(string after) {
            this.Outcome = "unchanged";
            this.After = after;
            return this;
        }
    }

    /// <summary>
    ///     What a loss write decides from: the whole `from` walk of every element it writes (<see cref="DuctSnapshots.WalkCoverage" />).
    ///     A store-only write (rulings, slots) writes no element and needs none.
    /// </summary>
    internal static DuctWriteCoverage Coverage(Document doc, DuctApplyRequest request) =>
        DuctSnapshots.WalkCoverage(doc, Targets(request).SelectMany(t => t.Ids));

    /// <summary>Every element the request writes, by write kind.</summary>
    internal static (string Kind, IEnumerable<long> Ids)[] Targets(DuctApplyRequest request) => [
        ("fitting", (request.Fittings ?? []).Select(w => w.Id)), ("component", (request.Components ?? []).Select(w => w.Id)),
        ("terminal", (request.Terminals ?? []).Select(w => w.Id)), ("equipment", (request.Equipment ?? []).Select(w => w.Id)),
        ("terminal-flow", (request.TerminalFlows ?? []).Select(w => w.Id)), ("equipment-flow", (request.EquipmentFlows ?? []).Select(w => w.Id))
    ];

    public static DuctApplyResult Apply(Document doc, DuctApplyRequest request, bool preview) {
        // Request slot overrides win over C# defaults; stored slots are write receipts only.
        var (blob, read, replacement) = ReadStoreState(doc, reportReplacement: preview);
        var stored = read.Value;
        // The guard first, plan and apply alike: any difference from what the proposal read refuses every write and
        // the store before anything is planned. The checks below (store revision and bytes, shared types) still run.
        var targets = Targets(request);
        if (DuctWriteGuards.Refusal(doc, request.Expect, Coverage(doc, request)) is { } guard) {
            var refused = targets.SelectMany(t => t.Ids.Select(id => new Item(id, t.Kind, null).Refuse(guard))).ToList();
            refused.Add(new Item(null, "store", stored is null ? "absent" : $"revision {stored.WorkRevision}").Refuse(guard));
            return Result(preview, refused, null, stored?.WorkRevision ?? 0);
        }
        var slots = (request.Slots ?? new DuctParameterSlotOverrides()).Resolve();
        var schemas = new Dictionary<Guid, Schema?> {
            [SpecificCoefficient] = Schema(SpecificCoefficient),
            [SpecificLoss] = Schema(SpecificLoss),
            [AshraeTable] = Schema(AshraeTable),
            [PeLossServer.Id] = Try(PeLossServer.Schema)
        };
        var items = new List<Item>();
        var seen = new HashSet<(string, long)>();
        Item? Duplicate(string kind, long id) => seen.Add((kind, id)) ? null : new Item(id, kind, null).Refuse("the request names this id twice");
        // A Revit refusal while reading one target is that target's refusal, never the whole call's.
        Item Plan(string kind, long id, Func<Item> plan) {
            try {
                var item = plan();
                var element = item.Element ?? doc.GetElement(id.ToElementId());
                return element is null ? item : item with {
                    ElementLabel = ReviewLabel(element), UniqueId = element.UniqueId,
                    Parameter = item.Parameter ?? kind, Scope = item.Scope ?? "instance"
                };
            } catch (Exception ex) when (DuctSnapshots.IsRevitFailure(ex) || ex is ArgumentException) {
                return new Item(id, kind, null).Refuse($"Revit refused the read: {ex.Message}");
            }
        }

        foreach (var w in request.Fittings ?? [])
            items.Add(Duplicate("fitting", w.Id) ?? Plan("fitting", w.Id, () => Fitting(doc, w, slots, schemas)));
        // TODO: Chadds DS-1 14577394 / SH-1 14577396 are Mechanical Equipment; prove a
        // parameter-backed component-drop write/readback before extending the accessory-only writer.
        foreach (var w in request.Components ?? [])
            items.Add(Duplicate("component", w.Id) ?? Plan("component", w.Id, () => Lossy(doc, w.Id, "component", BuiltInCategory.OST_DuctAccessory, SpecificLoss, schemas,
                [(PressureLossField, Finite(w.InWg) ? UnitUtils.ConvertToInternalUnits(w.InWg, InWg).ToString("R", CultureInfo.InvariantCulture) : "")], w.InWg, $"specific-loss {w.InWg:0.####} in-wg")));
        foreach (var w in request.Terminals ?? []) items.Add(Duplicate("terminal", w.Id) ?? Plan("terminal", w.Id, () => Terminal(doc, w, slots)));
        foreach (var w in slots.RequiredEsp is null ? [] : request.Equipment ?? []) items.Add(Duplicate("equipment", w.Id) ?? Plan("equipment", w.Id, () => Equipment(doc, w, slots)));
        foreach (var w in request.TerminalFlows ?? []) items.Add(Duplicate("terminal-flow", w.Id) ?? Plan("terminal-flow", w.Id, () => TerminalFlow(doc, w)));
        foreach (var w in request.EquipmentFlows ?? []) items.Add(Duplicate("equipment-flow", w.Id) ?? Plan("equipment-flow", w.Id, () => EquipmentFlow(doc, w, slots)));
        var unscoped = SharedTypes(doc, items, "equipment", (request.Equipment ?? []).Select(w => (w.Id, w.ExternalStaticInWg)), "fan statics")
            | SharedTypes(doc, items, "equipment-flow", (request.EquipmentFlows ?? []).Select(w => (w.Id, w.Cfm)), "fan flows");

        var storeRevision = stored?.WorkRevision ?? 0;
        var now = DateTimeOffset.UtcNow;
        var next = Compose(request, stored, items, now, slots, storeRevision + 1);
        // The store entries this write changes against the model's store, one line each, from the same merged next
        // store the write lands, so plan and apply review one truth (they land with the store).
        items.AddRange(StoreEntries(doc, stored, next));
        var store = new Item(null, "store", stored is null ? read.Refusal is null ? "absent" : "unreadable" : $"revision {storeRevision}") {
            After = $"revision {storeRevision + 1}"
        };
        // The plan asks the one gate, so preview and apply refuse what a write would: a newer record, an unreadable
        // one with no preview evidence, and evidence that no longer matches the stored bytes.
        string? gate = null;
        try { _ = OwnerBlob.Replace(blob, next.ToData(), (_, _) => { }, preview ? replacement : request.Replacement); }
        catch (InvalidOperationException ex) { gate = ex.Message; }
        if (gate is not null) store.Refuse(gate);
        else if (UnbackedProvenance(request, stored, items) is { } unbacked) store.Refuse(unbacked);
        else if (request.Store.WorkRevision < storeRevision)
            store.Refuse($"stale: the model holds store revision {storeRevision}, the request carries {request.Store.WorkRevision}; re-read ducts.snapshot");
        items.Add(store);
        // A type write the request cannot scope refuses the whole apply, store included, before any transaction:
        // nothing lands beside a refusal that would otherwise move units the request does not name.
        if (unscoped)
            foreach (var i in items.Where(i => i.Outcome == "planned"))
                i.Refuse("not written: a shared type parameter in this apply would move units it does not name (see the refused equipment)");

        if (store.Outcome == "planned" && request.Replacement is null && SameStoreContent(stored, next))
            store.Unchanged($"revision {storeRevision}");

        if (preview)
            return Result(true, items, null, storeRevision) with { Worksharing = Borrows(doc, items), Replacement = replacement };
        if (items.All(i => i.Outcome != "planned"))
            return Result(false, items, null, storeRevision);
        if (store.Outcome == "refused") {
            foreach (var i in items.Where(i => i.Outcome == "planned")) i.Refuse($"not written: the store was refused ({store.Reason})");
            return Result(false, items, null, storeRevision);
        }

        // Other writes can change which provenance lands. Recheck against their actual outcomes.
        store.Outcome = "planned";
        store.Write = () => {
            // Composed at write time: terminals and equipment ran first in this stage, so a refused write is not recorded.
            next = Compose(request, stored, items, now, slots, storeRevision + 1);
            if (request.Replacement is null && SameStoreContent(stored, next)) {
                store.Outcome = "unchanged";
                return $"revision {storeRevision}";
            }
            if (request.Replacement is { } replacing) {
                _ = OwnerBlobStore.Write(doc, DuctLossStore.Owner, next.ToData(), replacing);
            } else {
                if (!string.Equals(OwnerBlobStore.Read(doc, DuctLossStore.Owner).Raw, blob.Raw, StringComparison.Ordinal))
                    throw new InvalidOperationException("The duct loss store changed after planning; re-read ducts.snapshot.");
                _ = OwnerBlobStore.Write(doc, DuctLossStore.Owner, next.ToData());
            }
            return $"revision {next.WorkRevision}";
        };

        var failed = Execute(doc, items);
        if (failed is not null) {
            foreach (var i in items.Where(i => i.Outcome == "planned"))
                i.Refuse($"not written: stage {failed} failed and the whole apply rolled back");
            return Result(false, items, null, storeRevision);
        }

        foreach (var i in items.Where(i => i.Outcome == "written" && i.Element is { IsValidObject: true } && i.Loss is not null))
            if (Pressure(i.Element!.get_Parameter(BuiltInParameter.RBS_DUCT_PRESSURE_DROP)) is { } effective)
                i.After += $"; reported effective pressure {effective:0.#####} in-wg";
        var systems = items.Where(i => i.Outcome == "written" && i.Element is { IsValidObject: true })
            .SelectMany(i => DuctSnapshots.HvacConnectors(i.Element!))
            .Select(c => Try(() => c.MEPSystem as MechanicalSystem))
            .OfType<MechanicalSystem>()
            .GroupBy(m => m.Id.Value()).Select(g => g.First())
            .OrderBy(m => m.Name, StringComparer.Ordinal)
            .Select(DuctSnapshots.RevitSystem)
            .ToList();
        return Result(false, items, systems, store.Outcome == "written" ? next.WorkRevision : storeRevision);
    }

    /// <summary>
    ///     The slots and rulings this write changes against the model's store: a slot whose name moves, a verdict or a
    ///     role added, changed or taken back. Each writes nothing itself; the store item carries them.
    /// </summary>
    private static IEnumerable<Item> StoreEntries(Document doc, DuctLossStore? stored, DuctLossStore next) {
        Item Entry(long? id, string kind, string? key, string before, string after) =>
            new(id, kind, before) { Key = key, After = after, Write = () => after };
        // A model with no record held no slot: "none", never the C# defaults (Manual D #5 defect 8 read
        // PE_M_Fan_AirFlowDesign there while the resolver used PE_M_Fan_AirFlow).
        var had = stored?.Slots?.Resolve();
        var will = next.Slots!.Resolve();
        var names = new[] {
            ("requiredEsp", had?.RequiredEsp, will.RequiredEsp),
            ("ratedEsp", had?.RatedEsp, will.RatedEsp),
            ("fanFlow", had?.FanFlow, will.FanFlow),
            ("componentDrop", had?.ComponentDrop, will.ComponentDrop),
            ("terminalDrop", had?.TerminalDrop, will.TerminalDrop),
            ("fittingCoefficient", had?.FittingCoefficient, will.FittingCoefficient),
            ("terminalFlow", had?.TerminalFlow, will.TerminalFlow)
        };
        foreach (var (name, before, after) in names)
            if (!string.Equals(before, after, StringComparison.Ordinal))
                yield return Entry(null, "slot", name, before ?? "none", after ?? "none");
        // Every map, per key, against the merged next store: an entry is removed only by an explicit delete, never
        // by omission. Values are shown without their timestamps, so a plan and its apply disclose the same change.
        foreach (var e in Changes("verdict", stored?.Verdicts, next.Verdicts, v => v.Verdict, FirstId)) yield return e;
        foreach (var e in Changes("role", stored?.Roles, next.Roles, v => v.Role)) yield return e;
        foreach (var e in Changes("store-rule", stored?.Rules, next.Rules, v => v.Table ?? "none")) yield return e;
        foreach (var e in Changes("store-instance", stored?.Instances, next.Instances, v => $"{v.Table ?? "no table"} c={v.Coefficient:0.#####}")) yield return e;
        foreach (var e in Changes("store-drop", stored?.Terminals, next.Terminals, v => $"{v.InWg:0.#####} in-wg ({v.Source ?? "no source"})")) yield return e;
        foreach (var e in Changes("store-terminal-flow", stored?.TerminalFlows, next.TerminalFlows, FlowReceipt)) yield return e;
        foreach (var e in Changes("store-equipment-flow", stored?.EquipmentFlows, next.EquipmentFlows, FlowReceipt)) yield return e;

        static string FlowReceipt(DuctFlowRecord v) => $"{v.Cfm:0.###} cfm to {v.Parameter ?? "unknown parameter"} ({v.Source ?? "no source"})";

        IEnumerable<Item> Changes<TValue>(string kind, IReadOnlyDictionary<string, TValue>? had, IReadOnlyDictionary<string, TValue> will,
            Func<TValue, string> show, Func<string, long?>? semanticId = null) {
            had ??= new Dictionary<string, TValue>();
            foreach (var key in had.Keys.Union(will.Keys).OrderBy(key => key, StringComparer.Ordinal)) {
                var before = had.TryGetValue(key, out var b) ? show(b) : "none";
                var after = will.TryGetValue(key, out var a) ? show(a) : "none";
                if (before == after) continue;
                if (kind is "verdict" or "store-rule") {
                    yield return Entry(semanticId?.Invoke(key), kind, key, before, after);
                    continue;
                }

                Element? target;
                try { target = doc.GetElement(key); }
                catch (Exception ex) when (DuctSnapshots.IsRevitFailure(ex) || ex is ArgumentException) { target = null; }
                yield return Entry(target?.Id.Value(), kind, null, before, after) with { UniqueId = target?.UniqueId ?? key };
            }
        }
    }

    /// <summary>
    ///     Provenance records only writes that land (Compose). A request entry that changes stored provenance with no
    ///     write of its id in this request would be silently dropped, so it is named and the store refuses instead.
    /// </summary>
    private static string? UnbackedProvenance(DuctApplyRequest request, DuctLossStore? stored, List<Item> items) {
        var asked = request.Store;
        IEnumerable<string?> Targets(params string[] kinds) => items.Where(i => kinds.Contains(i.Kind)).Select(i => i.UniqueId);
        IEnumerable<string> Unbacked<TValue>(string map, IReadOnlyDictionary<string, TValue>? had, IReadOnlyDictionary<string, TValue>? want,
            IEnumerable<string?> written, Func<TValue, string> show) =>
            (want ?? new Dictionary<string, TValue>())
            .Where(kv => !written.Contains(kv.Key) && (had is null || !had.TryGetValue(kv.Key, out var h) || show(h) != show(kv.Value)))
            .Select(kv => $"{map} {kv.Key}");
        var unbacked = Unbacked("instances", stored?.Instances, asked.Instances, Targets("fitting"), v => $"{v.Table}|{v.Inputs}|{v.Coefficient:R}")
            .Concat(Unbacked("terminals", stored?.Terminals, asked.Terminals, Targets("terminal", "component"), v => $"{v.InWg:R}|{v.Source}"))
            .Concat(Unbacked("terminalFlows", stored?.TerminalFlows, asked.TerminalFlows, Targets("terminal-flow"), v => $"{v.Cfm:R}|{v.Source}|{v.Parameter}"))
            .Concat(Unbacked("equipmentFlows", stored?.EquipmentFlows, asked.EquipmentFlows, Targets("equipment-flow"), v => $"{v.Cfm:R}|{v.Source}|{v.Parameter}"))
            .ToList();
        return unbacked.Count == 0 ? null
            : $"the request authors provenance with no write of its own ({string.Join(", ", unbacked)}); provenance records only writes that land, so stage the write or delete the entry";
    }

    /// <summary>The first element id an issue or finding id names: `open-end:123:1` is 123, `proximity:12:0|34:1` is 12.</summary>
    private static long? FirstId(string key) =>
        key.Split(':', '|').Skip(1).FirstOrDefault(part => part.Length > 0 && part.All(char.IsDigit)) is { } id
        && long.TryParse(id, NumberStyles.Integer, CultureInfo.InvariantCulture, out var value)
            ? value
            : null;

    /// <summary>
    ///     The write door for one apply. Revit's own loss servers are homes by server id, and the Pe server's home is
    ///     its results schema.
    /// </summary>
    internal static void RequireHomes(IEnumerable<Guid> servers, bool store) {
        foreach (var server in servers)
            HomeDoor.Require("entity", server == PeLossServer.Id ? DuctLossResult.Owner.Guid : server);
        if (store) HomeDoor.Require("owner-blob", DuctLossStore.Owner.Guid);
    }

    /// <summary>Runs the stages in one group; returns the failed stage's name, or null when all committed.</summary>
    private static string? Execute(Document doc, List<Item> items) {
        var planned = items.Where(i => i.Outcome == "planned").ToList();
        var lossy = planned.Where(i => i.Loss is not null).ToList();
        // Before the first effect. A door refusal is not caught by a stage below, so the group rolls the model back.
        // Refused later, a store replacement would already have kept its recovery file and posted its notice, which no rollback undoes.
        RequireHomes(lossy.Select(i => i.Loss!.Value.Server).Distinct(), planned.Any(i => i.Kind == "store"));
        var stages = new List<(string Name, Action Run)>();
        if (lossy.Count > 0)
            stages.Add(("not-defined", () => {
                foreach (var i in lossy)
                    if (!i.Element!.get_Parameter(BuiltInParameter.RBS_DUCT_FITTING_LOSS_METHOD_SERVER_PARAM).Set(NotDefined.ToString()))
                        throw new InvalidOperationException($"Element {i.Id}: Revit refused to reset the loss method");
            }));
        stages.Add(("losses", () => {
            // Terminals, equipment and the store first: a terminal's SubTransaction rollback after the server change
            // discards Revit's recalculation and the fittings commit with a 0 drop (W3, Project A).
            foreach (var i in planned.Where(i => i.Loss is null)) Write(i);
            foreach (var i in lossy) {
                var (server, schema, fields) = i.Loss!.Value;
                var entity = new Entity(schema);
                foreach (var (field, value) in fields) entity.Set(field, value);
                i.Element!.SetEntity(entity);
                var method = i.Element.get_Parameter(BuiltInParameter.RBS_DUCT_FITTING_LOSS_METHOD_SERVER_PARAM);
                if (!method.Set(server.ToString()) || !Guid.TryParse(method.AsString(), out var actual) || actual != server)
                    throw new InvalidOperationException($"Element {i.Id}: Revit refused loss method {Name(server.ToString())}");
                var written = i.Element.GetEntity(schema);
                if (!written.IsValid() || fields.Any(f => written.Get<string>(schema.GetField(f.Field)) != f.Value))
                    throw new InvalidOperationException($"Element {i.Id}: the loss value did not read back under {Name(server.ToString())}");
                i.Outcome = "written";
            }
        }));

        using var group = new TransactionGroup(doc, "Pe Apply Duct Losses");
        _ = group.Start();
        foreach (var (name, run) in stages) {
            var diagnostics = new List<(bool IsError, string Message)>();
            try {
                using var sandbox = DocumentSandbox.BeginCommit(doc, $"Pe Duct Losses ({name})");
                var options = sandbox.Transaction.GetFailureHandlingOptions();
                _ = options.SetFailuresPreprocessor(new DelegatingFailuresPreprocessor(a => PeToolsFailureHandling.RejectErrors(a, diagnostics)));
                _ = options.SetClearAfterRollback(true);
                _ = options.SetForcedModalHandling(false);
                sandbox.Transaction.SetFailureHandlingOptions(options);
                run();
                sandbox.Complete();
            } catch (Exception ex) when (DuctSnapshots.IsRevitFailure(ex) || ex is ArgumentException) {
                Log.Error(ex, "ducts.apply stage {Stage} failed", name);
                try {
                    _ = group.RollBack();
                } catch (Exception rollback) {
                    // Dispose of an unassimilated group rolls back too; the stage failure is the answer.
                    Log.Error(rollback, "ducts.apply group rollback after stage {Stage}", name);
                }
                foreach (var i in items.Where(i => i.Outcome == "written")) i.Outcome = "planned";
                var detail = string.Join("; ", diagnostics.Where(d => d.IsError).Select(d => d.Message));
                return detail.Length > 0 ? $"{name} ({ex.Message}: {detail})" : $"{name} ({ex.Message})";
            }
        }
        if (group.Assimilate() == TransactionStatus.Committed) return null;
        foreach (var i in items.Where(i => i.Outcome == "written")) i.Outcome = "planned";
        return "assimilate";
    }

    private static void Write(Item i) {
        try {
            i.After = i.Write!();
            if (i.Outcome == "planned") i.Outcome = "written";
        } catch (Exception ex) when (DuctSnapshots.IsRevitFailure(ex) || ex is ArgumentException) {
            if (i.Kind == "store") throw;
            i.Refuse($"Revit refused: {ex.Message}");
        }
    }

    /// <summary>Native code validates and persists host results. Tables are provenance, never a native pricing fallback.</summary>
    private static Item Fitting(Document doc, DuctFittingWrite w, DuctParameterSlots slots, Dictionary<Guid, Schema?> schemas) {
        const string kind = "fitting";
        switch (w.Method) {
            case DuctFittingMethod.PeServer: {
                var e = doc.GetElement(w.Id.ToElementId());
                if (!PeLossServer.IsRegistered) return new Item(w.Id, kind, null) { Element = e }.Refuse("the Pe loss server is not registered");
                if (w.Results is not { Count: > 0 } || w.Results.Any(r => !PeLossServer.Valid(r)))
                    return new Item(w.Id, kind, null) { Element = e }.Refuse("host-priced leg results with finite coefficients and velocity-pressure bases are required");
                return Lossy(doc, w.Id, kind, BuiltInCategory.OST_DuctFitting, PeLossServer.Id, schemas,
                    [(PeLossServer.ResultsField, DuctLossResult.Encode(w.Results))], 0, $"pe-server host results ({w.Results.Count} legs)");
            }
            case DuctFittingMethod.SpecificCoefficient:
                return Lossy(doc, w.Id, kind, BuiltInCategory.OST_DuctFitting, SpecificCoefficient, schemas,
                    [(CoefficientField, Finite(w.Coefficient) ? w.Coefficient.ToString("R", CultureInfo.InvariantCulture) : "")], w.Coefficient, $"specific-coefficient {w.Coefficient:0.####}");
            default:
                return new Item(w.Id, kind, null).Refuse($"unknown method {w.Method}");
        }
    }

    private static string ReviewLabel(Element e) {
        string? Text(Parameter? p) => p is { HasValue: true, StorageType: StorageType.String } ? p.AsString() : null;
        var mark = Text(e.LookupParameter("PE_G___TagInstance"));
        if (string.IsNullOrWhiteSpace(mark)) mark = Text(e.get_Parameter(BuiltInParameter.ALL_MODEL_MARK));
        if (string.IsNullOrWhiteSpace(mark) && e is FamilyInstance fi)
            mark = Text(fi.Symbol.get_Parameter(BuiltInParameter.ALL_MODEL_TYPE_MARK));
        return !string.IsNullOrWhiteSpace(mark) ? mark! : e is FamilyInstance family
            ? $"{family.Symbol.FamilyName} {family.Symbol.Name}"
            : $"{e.Category?.Name ?? "Element"} {e.Name}";
    }

    private static Item Lossy(Document doc, long id, string kind, BuiltInCategory category, Guid server,
        Dictionary<Guid, Schema?> schemas, IReadOnlyList<(string Field, string Value)> fields, double number, string after) {
        var e = doc.GetElement(id.ToElementId());
        if (e is null) return new Item(id, kind, null).Refuse($"element {id} is not in the document");
        var method = e.get_Parameter(BuiltInParameter.RBS_DUCT_FITTING_LOSS_METHOD_SERVER_PARAM);
        var current = method?.AsString();
        // The element's own server's entity, read through that schema's own string fields (they may differ from the target's).
        var existing = Guid.TryParse(current, out var g) && schemas.TryGetValue(g, out var s) && s is not null
                       && e.GetEntity(s) is { } en && en.IsValid()
            ? s.ListFields().Where(f => f.ValueType == typeof(string)).Select(f => en.Get<string>(f) ?? "").Where(v => v.Length > 0).ToList()
            : null;
        string? shown = existing is null ? null : string.Join(" ", existing);
        if (g == SpecificLoss && schemas[SpecificLoss] is { } lossSchema
            && e.GetEntity(lossSchema) is { } lossEntity && lossEntity.IsValid()) {
            var field = lossSchema.GetField(PressureLossField);
            if (field is null) return new Item(id, kind, null) { Element = e, Parameter = "Specific Loss" }
                .Refuse("the native Specific Loss schema has no readable PressureLoss field");
            var text = lossEntity.Get<string>(field);
            if (string.IsNullOrEmpty(text)) shown = null;
            else if (double.TryParse(text, NumberStyles.Float, CultureInfo.InvariantCulture, out var raw) && Finite(raw))
                shown = $"{UnitUtils.ConvertFromInternalUnits(raw, InWg):0.####} in-wg";
            else return new Item(id, kind, null) { Element = e, Parameter = "Specific Loss" }
                .Refuse("the native Specific Loss PressureLoss setting cannot be read as a finite pressure");
        }
        if (method is null) return new Item(id, kind, null) { Element = e, Parameter = "Loss Method" }
            .Refuse("the element has no readable loss method server parameter");
        var parameter = server == SpecificLoss ? "Specific Loss" : server == SpecificCoefficient ? "Loss Coefficient" : "Pe loss server results";
        // Stored setting and effective pressure are different facts. An inactive or absent setting is unset, never zero.
        var before = g == server ? shown ?? "unset" : "unset";
        var settingAfter = server == SpecificLoss ? $"{number:0.####} in-wg"
            : server == SpecificCoefficient ? $"{number:0.####}" : after;
        var reported = e.get_Parameter(BuiltInParameter.RBS_DUCT_PRESSURE_DROP);
        var item = new Item(id, kind, before) {
            Element = e, Parameter = parameter, Scope = "instance",
            ReportedPressureDropInWg = Pressure(reported),
            Changes = [new("Loss Method", Name(current), Name(server.ToString())), new(parameter, before, settingAfter)]
        };
        if (e.Category.ToBuiltInCategory() != category)
            return item.Refuse($"not a {(category == BuiltInCategory.OST_DuctFitting ? "duct fitting" : "duct accessory")} ({e.Category?.Name ?? "no category"})");
        if (method is null || method.IsReadOnly) return item.Refuse("the element has no writable loss method server parameter");
        if (fields.Count == 0 || fields[0].Value.Length == 0 || number < 0) return item.Refuse("the value must be a finite number of 0 or more");
        if (schemas[server] is not { } schema) return item.Refuse($"Revit's {Name(server.ToString())} server has no data schema");
        foreach (var (field, _) in fields)
            if (schema.GetField(field) is null)
                return item.Refuse($"the {Name(server.ToString())} schema has no field {field} (fields: {string.Join(", ", schema.ListFields().Select(f => f.FieldName))})");
        // Unchanged: the same server, and the same fields (a number compares as a number).
        var want = fields.Select(f => f.Value).Where(v => v.Length > 0).ToList();
        if (g == server && existing is not null && existing.Count == want.Count && existing.Zip(want, (first, second) => (First: first, Second: second)).All(pair =>
                double.TryParse(pair.First, NumberStyles.Float, CultureInfo.InvariantCulture, out var had) && double.TryParse(pair.Second, NumberStyles.Float, CultureInfo.InvariantCulture, out var w)
                    ? Math.Abs(had - w) <= 1e-9 * Math.Max(1, Math.Abs(had))
                    : string.Equals(pair.First, pair.Second, StringComparison.Ordinal)))
            return item.Unchanged(settingAfter);
        return item with { Loss = (server, schema, fields), After = settingAfter };
    }

    /// <summary>
    ///     Two routes, both proven on Project A (pressure-drop ledger, W3): the connector setter, which Revit refuses on
    ///     every family connector it does not own, and the instance parameter the family binds to its connector drop
    ///     (the campaign recipe), named by the TerminalDrop slot. The slot route runs in a SubTransaction and keeps the
    ///     write only when the connector reads the new drop after regeneration.
    /// </summary>
    private static Item Terminal(Document doc, DuctDropWrite w, DuctParameterSlots slots) {
        var e = doc.GetElement(w.Id.ToElementId());
        if (e is null) return new Item(w.Id, "terminal", null).Refuse($"element {w.Id} is not in the document");
        var c = DuctSnapshots.HvacConnectors(e).FirstOrDefault();
        var method = c is null ? null : Try(() => (DuctLossMethodType?)c.AssignedDuctLossMethod);
        // Re-fetched on every read: a Regenerate invalidates the Connector wrapper (W3, InvalidObjectExceptionProxy).
        double? Read() => Try(() => DuctSnapshots.HvacConnectors(e).FirstOrDefault() is { } live
            ? (double?)UnitUtils.ConvertFromInternalUnits(live.AssignedPressureDrop, InWg)
            : null);
        var had = Read();
        var item = new Item(w.Id, "terminal", c is null ? null : $"{method} {had:0.#####} in-wg") { Element = e, Parameter = slots.TerminalDrop ?? "Connector pressure drop", Scope = "instance" };
        if (e.Category.ToBuiltInCategory() != BuiltInCategory.OST_DuctTerminal) return item.Refuse($"not an air terminal ({e.Category?.Name ?? "no category"})");
        if (c is null) return item.Refuse("the terminal has no HVAC connector");
        if (method != DuctLossMethodType.SpecificLoss)
            return item.Refuse($"the connector's loss method is {method}; Revit takes a drop only when the family connector is Specific Loss");
        if (!Finite(w.InWg) || w.InWg < 0) return item.Refuse("the drop must be a finite number of 0 or more");
        if (had is { } h && Math.Abs(h - w.InWg) < 1e-6) return item.Unchanged($"{w.InWg:0.#####} in-wg");
        // TODO: Chadds louver 14088043 has no writable default TerminalDrop parameter;
        // establish its actual connector-bound parameter before claiming this loss writes successfully.
        var bound = slots.TerminalDrop is { } name ? e.LookupParameter(name) : null;
        if (slots.TerminalDrop is { } named && (bound is null || bound.IsReadOnly || bound.StorageType != StorageType.Double))
            return item.Refuse($"the instance has no writable number parameter '{named}' (the TerminalDrop slot)");
        var value = UnitUtils.ConvertToInternalUnits(w.InWg, InWg);
        return item with {
            // What a preview shows; the write replaces it with what the connector reads after.
            After = bound is null ? $"connector {w.InWg:0.#####} in-wg" : $"'{bound.Definition.Name}' {w.InWg:0.#####} in-wg",
            Write = () => {
                if (bound is null) {
                    try {
                        c.AssignedPressureDrop = value;
                    } catch (Exception ex) when (DuctSnapshots.IsRevitFailure(ex)) {
                        throw new InvalidOperationException(
                            "Revit refused the connector drop: the family binds it to a parameter; name that instance parameter as the TerminalDrop slot");
                    }
                    return $"connector {Read():0.#####} in-wg";
                }
                using var sub = new SubTransaction(doc);
                _ = sub.Start();
                _ = bound.Set(value);
                doc.Regenerate();
                if (Read() is { } read && Math.Abs(read - w.InWg) < 1e-6) {
                    _ = sub.Commit();
                    return $"'{bound.Definition.Name}' {read:0.#####} in-wg; connector reads it";
                }
                _ = sub.RollBack();
                throw new InvalidOperationException($"'{bound.Definition.Name}' is not bound to the connector drop (the connector still reads {Read():0.#####} in-wg); nothing kept");
            }
        };
    }

    /// <summary>
    ///     A parameter owned by a shared type moves every instance of that type. Its write is allowed only when the
    ///     request names every instance of the type with one value (a cohort the Work expresses); otherwise each
    ///     requested unit of the type is refused, naming the type and its peers: units the request does not name, or
    ///     named units asking different values. Membership is read here, on the Revit thread, at plan and at apply.
    ///     Returns whether any unit was refused for scope.
    /// </summary>
    private static bool SharedTypes(Document doc, List<Item> items, string kind, IEnumerable<(long Id, double Value)> asked, string what) {
        var value = asked.GroupBy(w => w.Id).ToDictionary(g => g.Key, g => g.First().Value);
        var refused = false;
        var shared = items
            .Where(i => i.Kind == kind && i is { Outcome: not "refused", Id: { } } && i.Owner is { } owner && owner != i.Element!.Id)
            .GroupBy(i => i.Owner!.Value());
        foreach (var set in shared) {
            // An unchanged type writes nothing; any planned write in the set moves every unit of the type.
            if (set.All(i => i.Outcome != "planned")) continue;
            var owner = doc.GetElement(set.First().Owner!);
            string? reason = null;
            if (owner is not FamilySymbol type)
                reason = $"'{owner?.Name ?? set.Key.ToString(CultureInfo.InvariantCulture)}' owns the parameter and is not a family type; a write there moves elements this Work does not name";
            else {
                var members = new FilteredElementCollector(doc).WherePasses(new FamilyInstanceFilter(doc, type.Id)).ToElements();
                var unnamed = members.Where(m => !value.ContainsKey(m.Id.Value())).ToList();
                if (unnamed.Count > 0)
                    reason = $"type '{type.FamilyName}: {type.Name}' holds this parameter for {members.Count} units; the request names {set.Count()} and would also move {string.Join(", ", unnamed.Select(Unit))}. Stage every unit of the type with one value, or give the family an instance parameter";
                else if (members.Select(m => value[m.Id.Value()]).Distinct().Count() > 1)
                    reason = $"units of one type ({type.Name}) ask for different {what} ({string.Join(", ", members.Select(m => $"{m.Id.Value()} asks {value[m.Id.Value()]:0.####}"))}); a type holds one value, so give the family an instance parameter or stage one value";
            }
            if (reason is null) continue;
            refused = true;
            foreach (var i in set) i.Refuse(reason);
        }
        return refused;
    }

    private static string Unit(Element e) =>
        e.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)?.AsString() is { Length: > 0 } mark ? $"{mark} ({e.Id.Value()})" : $"{e.Id.Value()}";

    /// <summary>The same instance-first native ownership as apply, with every document instance of a type.</summary>
    public static DuctFanParameterCohort? ParameterCohort(Document doc, long elementId, string name, string basis) {
        var e = doc.GetElement(elementId.ToElementId());
        if (e is null) return null;
        var p = ResolveFanParameter(e, name);
        if (p is null) return null;
        var owner = p.Element;
        var instance = owner.Id == e.Id;
        var members = instance ? new List<Element> { e }
            : owner is FamilySymbol type
                ? new FilteredElementCollector(doc).WherePasses(new FamilyInstanceFilter(doc, type.Id)).ToElements().ToList()
                : new List<Element>();
        return new DuctFanParameterCohort(p.Definition.Name,
            new DuctParameterOwner(instance ? DuctParameterOwnerKind.Instance : DuctParameterOwnerKind.Type, owner.Id.Value()),
            members.OrderBy(m => m.Id.Value()).Select(m => new DuctParameterMember(m.Id.Value(), m.UniqueId)).ToList(),
            basis, members.Count > 0 && members.Any(m => m.Id == e.Id));
    }

    private static Item Equipment(Document doc, DuctEquipmentWrite w, DuctParameterSlots slots) =>
        FanParameter(doc, "equipment", w.Id, w.ExternalStaticInWg, slots.RequiredEsp!, nameof(DuctParameterSlots.RequiredEsp), SpecTypeId.HvacPressure, InWg, "in-wg", "static");

    private static Parameter? ResolveFanParameter(Element e, string name) =>
        e.LookupParameter(name) ?? (e as FamilyInstance)?.Symbol?.LookupParameter(name);

    /// <summary>The unit's design flow, written to the FanFlow slot: instance first, then type, the rules of the fan static.</summary>
    private static Item EquipmentFlow(Document doc, DuctFlowWrite w, DuctParameterSlots slots) =>
        FanParameter(doc, "equipment-flow", w.Id, w.Cfm, slots.FanFlow, nameof(DuctParameterSlots.FanFlow), SpecTypeId.AirFlow, Cfm, "cfm", "flow");

    private static Item FanParameter(Document doc, string kind, long id, double value, string name, string slot, ForgeTypeId spec, ForgeTypeId unit, string unitText, string noun) {
        var e = doc.GetElement(id.ToElementId());
        if (e is null) return new Item(id, kind, null).Refuse($"element {id} is not in the document");
        var p = ResolveFanParameter(e, name);
        // The owner is the parameter's element, never the wrapper it was looked up through.
        var where = p is null || p.Element.Id == e.Id ? "instance" : "type";
        var item = new Item(id, kind, p is { HasValue: true, StorageType: StorageType.Double } ? $"{Shown(p, unit):0.####} {unitText}" : p is null ? null : "unset") { Element = e, Owner = p?.Element.Id, Parameter = p?.Definition.Name ?? name, Scope = where };
        if (e.Category.ToBuiltInCategory() != BuiltInCategory.OST_MechanicalEquipment) return item.Refuse($"not mechanical equipment ({e.Category?.Name ?? "no category"})");
        if (p is null) return item.Refuse($"neither the instance nor its type has '{name}'");
        if (p.StorageType != StorageType.Double || p.Definition.GetDataType() != spec)
            return item.Refuse($"'{name}' on the {where} is not {(spec == SpecTypeId.AirFlow ? "an air flow" : "an HVAC pressure")} parameter");
        if (p.IsReadOnly) return item.Refuse($"'{name}' on the {where} is read-only (a formula, a reporting parameter or a built-in drives it)");
        if (!Finite(value) || value < 0) return item.Refuse($"the {noun} must be a finite number of 0 or more");
        var after = $"{where} '{name}' {value:0.####} {unitText}";
        if (p.HasValue && Math.Abs(Shown(p, unit) - value) < 1e-6 * Math.Max(1, Math.Abs(value))) return item.Unchanged(after);
        // A preview names the instance-or-type target too: a type write moves every unit of that type.
        return item with {
            After = after,
            // Re-resolved: a Regenerate earlier in the stage can invalidate the planned Parameter wrapper.
            Write = () => doc.GetElement(item.Owner!)?.LookupParameter(name)
                ?.Set(UnitUtils.ConvertToInternalUnits(value, unit)) == true
                ? after
                : throw new InvalidOperationException($"Revit rejected '{name}' ({slot} slot) on the {where}")
        };
    }

    /// <summary>The terminal's design flow, written to its previewed slot on the instance (a terminal carries no type fallback).</summary>
    // TODO: Prove per-element Flow writes and readback in controlled u2-r2; deterministic slot checks do not prove Revit writability.
    private static Item TerminalFlow(Document doc, DuctFlowWrite w) {
        const string kind = "terminal-flow";
        var slot = w.Slot;
        if (string.IsNullOrWhiteSpace(slot)) return new Item(w.Id, kind, null).Refuse("no per-element airflow slot was previewed");
        IReadOnlyList<Parameter> Parameters(Element element) => slot == "revit:Flow"
            ? element.get_Parameter(BuiltInParameter.RBS_DUCT_FLOW_PARAM) is { } flow ? [flow] : []
            : element.GetParameters(slot).ToList();
        var e = doc.GetElement(w.Id.ToElementId());
        if (e is null) return new Item(w.Id, kind, null).Refuse($"element {w.Id} is not in the document");
        // A family parameter can share the built-in `Flow`'s name: write the writable air flow one.
        var named = Parameters(e);
        var p = named.FirstOrDefault(x => !x.IsReadOnly && IsAirFlow(x)) ?? named.FirstOrDefault();
        var item = new Item(w.Id, kind, p is { HasValue: true, StorageType: StorageType.Double } ? $"{Shown(p, Cfm):0.####} cfm" : p is null ? null : "unset") { Element = e, Parameter = p?.Definition.Name ?? slot, Scope = "instance" };
        if (e.Category.ToBuiltInCategory() != BuiltInCategory.OST_DuctTerminal) return item.Refuse($"not an air terminal ({e.Category?.Name ?? "no category"})");
        if (p is null) return item.Refuse($"the instance has no '{slot}' (the TerminalFlow slot)");
        if (p.StorageType != StorageType.Double || p.Definition.GetDataType() != SpecTypeId.AirFlow)
            return item.Refuse($"'{slot}' is not an air flow parameter");
        if (p.IsReadOnly) return item.Refuse($"'{slot}' is read-only (a formula, a reporting parameter or a built-in drives it)");
        if (!Finite(w.Cfm) || w.Cfm < 0) return item.Refuse("the flow must be a finite number of 0 or more");
        var after = $"'{slot}' {w.Cfm:0.####} cfm";
        if (p.HasValue && Math.Abs(Shown(p, Cfm) - w.Cfm) < 1e-6 * Math.Max(1, Math.Abs(w.Cfm))) return item.Unchanged(after);
        return item with {
            After = after,
            Write = () => Parameters(e).FirstOrDefault(x => !x.IsReadOnly && IsAirFlow(x))
                ?.Set(UnitUtils.ConvertToInternalUnits(w.Cfm, Cfm)) == true
                ? after
                : throw new InvalidOperationException($"Revit rejected '{slot}'")
        };
    }

    private static bool IsAirFlow(Parameter p) =>
        p.StorageType == StorageType.Double && Try(() => p.Definition.GetDataType()) is { } spec && spec == SpecTypeId.AirFlow;

    /// <summary>
    ///     The next store: the model's store overlaid per key (K3). Rulings (rules, verdicts, roles) take the request's
    ///     entries; provenance (instances, drops, flows) takes only writes that land, so a refused or rolled-back write
    ///     never records. A stored key the request omits survives; only an explicit delete removes one.
    /// </summary>
    private static DuctLossStore Compose(DuctApplyRequest request, DuctLossStore? stored, List<Item> items, DateTimeOffset now,
        DuctParameterSlots slots, int revision) {
        var asked = request.Store;
        var deletes = request.StoreDeletes ?? new DuctStoreDeletes();
        var landed = items.Where(i => WritingKinds.Contains(i.Kind) && i.Id is not null && i.UniqueId is not null
            && i.Outcome is "planned" or "unchanged" or "written")
            .ToDictionary(i => (i.Kind, i.Id!.Value), i => i.UniqueId!);
        var rules = DuctLossStore.Overlay(stored?.Rules, asked.Rules, deletes.Rules, StringComparer.Ordinal);
        var instances = DuctLossStore.Overlay(stored?.Instances, null, deletes.Instances);
        foreach (var w in request.Fittings ?? [])
            if (landed.TryGetValue(("fitting", w.Id), out var key)) instances[key] = new DuctInstanceRecord(w.Table, w.Inputs, w.Coefficient, now);
        var drops = DuctLossStore.Overlay(stored?.Terminals, null, deletes.Terminals);
        foreach (var w in request.Terminals ?? [])
            if (landed.TryGetValue(("terminal", w.Id), out var key)) drops[key] = new DuctDropRecord(w.InWg, w.Source, now);
        foreach (var w in request.Components ?? [])
            if (landed.TryGetValue(("component", w.Id), out var key)) drops[key] = new DuctDropRecord(w.InWg, w.Source, now);
        var terminalFlows = DuctLossStore.Overlay(stored?.TerminalFlows, null, deletes.TerminalFlows);
        foreach (var w in request.TerminalFlows ?? [])
            if (landed.TryGetValue(("terminal-flow", w.Id), out var key)) terminalFlows[key] = new DuctFlowRecord(w.Cfm, w.Source, now, w.Slot);
        var equipmentFlows = DuctLossStore.Overlay(stored?.EquipmentFlows, null, deletes.EquipmentFlows);
        foreach (var w in request.EquipmentFlows ?? [])
            if (landed.TryGetValue(("equipment-flow", w.Id), out var key)) equipmentFlows[key] = new DuctFlowRecord(w.Cfm, w.Source, now, slots.FanFlow);
        var unknown = new Dictionary<string, Newtonsoft.Json.Linq.JToken>(stored?.Unknown ?? new Dictionary<string, Newtonsoft.Json.Linq.JToken>());
        foreach (var kv in asked.Unknown ?? new Dictionary<string, Newtonsoft.Json.Linq.JToken>()) unknown[kv.Key] = kv.Value;
        return new DuctLossStore {
            Version = DuctLossStore.CurrentVersion, Rules = rules, Instances = instances, Terminals = drops, TerminalFlows = terminalFlows, EquipmentFlows = equipmentFlows,
            Verdicts = DuctLossStore.Overlay(stored?.Verdicts, asked.Verdicts, deletes.Verdicts, StringComparer.Ordinal),
            Roles = DuctLossStore.Overlay(stored?.Roles, asked.Roles, deletes.Roles),
            Slots = new DuctParameterSlotOverrides(slots.RequiredEsp ?? "", slots.RatedEsp, slots.FanFlow, slots.ComponentDrop,
                slots.TerminalDrop, slots.FittingCoefficient, slots.TerminalFlow), WorkRevision = revision, AppliedAt = now, Unknown = unknown
        };
    }

    private static bool SameStoreContent(DuctLossStore? stored, DuctLossStore next) =>
        stored is not null && Content(stored) == Content(next);

    private static string Content(DuctLossStore s) => (s with {
        WorkRevision = 0,
        AppliedAt = null,
        Instances = s.Instances.ToDictionary(kv => kv.Key, kv => kv.Value with { AppliedAt = default }),
        Terminals = s.Terminals.ToDictionary(kv => kv.Key, kv => kv.Value with { AppliedAt = default }),
        TerminalFlows = s.TerminalFlows.ToDictionary(kv => kv.Key, kv => kv.Value with { AppliedAt = default }),
        EquipmentFlows = s.EquipmentFlows.ToDictionary(kv => kv.Key, kv => kv.Value with { AppliedAt = default }),
        Verdicts = s.Verdicts.ToDictionary(kv => kv.Key, kv => kv.Value with { RuledAt = default }, StringComparer.Ordinal),
        Roles = s.Roles.ToDictionary(kv => kv.Key, kv => kv.Value with { RuledAt = default })
    }).ToJson();

    /// <summary>The elements a commit changes (the store's line is Project Information) and the parameter it may bind.</summary>
    private static WorksharingDisclosure? Borrows(Document doc, List<Item> items) {
        var planned = items.Where(i => i.Outcome == "planned").ToList();
        var store = planned.Any(i => i.Kind == "store");
        var ids = planned.Where(i => i.Id is not null && WritingKinds.Contains(i.Kind)).Select(i => i.Id!.Value);
        if (store && doc.ProjectInformation is { } info) ids = ids.Append(info.Id.Value());
        var binds = store && doc.ProjectInformation?.get_Parameter(DuctLossStore.Owner.Guid) is null;
        return WorksharingDisclosures.Disclose(doc, ids, binds ? [$"{DuctLossStore.Owner.Name} project parameter"] : []);
    }

    private static readonly HashSet<string> WritingKinds = ["fitting", "terminal", "component", "equipment", "terminal-flow", "equipment-flow"];

    private static DuctApplyResult Result(bool preview, List<Item> items, IReadOnlyList<DuctSystem>? systems, int revision) => new(
        preview,
        items.Select(i => new DuctWrite(i.Id, i.Kind, i.Outcome, i.Reason, i.Before, i.Outcome == "refused" ? null : i.After, i.Key,
            i.ElementLabel, i.UniqueId, i.Parameter, i.Scope, i.Changes, i.ReportedPressureDropInWg)).ToList(),
        new DuctApplyCounts(
            items.Count(i => i.Outcome == "planned"),
            items.Count(i => i.Outcome == "written"),
            items.Count(i => i.Outcome == "refused"),
            items.Count(i => i.Outcome == "unchanged")),
        systems,
        revision);

    private static Schema? Schema(Guid server) => Try(() =>
        (ExternalServiceRegistry.GetService(ExternalServices.BuiltInExternalServices.DuctFittingAndAccessoryPressureDropService)
            ?.GetServer(server) as IDuctFittingAndAccessoryPressureDropServer)?.GetDataSchema());

    private static string Name(string? server) => Guid.TryParse(server, out var g)
        ? g == NotDefined ? "not-defined"
        : g == SpecificCoefficient ? "specific-coefficient"
        : g == SpecificLoss ? "specific-loss"
        : g == AshraeTable ? "ashrae-table"
        : g == PeLossServer.Id ? "pe-server"
        : server!
        : "no server";

    private static double Shown(Parameter p, ForgeTypeId unit) => Math.Round(UnitUtils.ConvertFromInternalUnits(p.AsDouble(), unit), 6) + 0.0;

    // + 0.0 turns -0 into 0 for display.
    private static double? Pressure(Parameter? p) => p is { HasValue: true, StorageType: StorageType.Double } ? Shown(p, InWg) : null;
    private static bool Finite(double v) => !double.IsNaN(v) && !double.IsInfinity(v);

    private static T? Try<T>(Func<T?> read) {
        try {
            return read();
        } catch (Exception ex) when (DuctSnapshots.IsRevitFailure(ex)) {
            return default;
        }
    }
}
