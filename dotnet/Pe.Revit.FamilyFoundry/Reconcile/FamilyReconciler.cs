using System.Security.Cryptography;
using System.Text;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.Revit.Extensions.FamManager;
using Pe.Revit.FamilyFoundry.OperationGroups;
using Pe.Revit.FamilyFoundry.Operations;
using Pe.Shared.RevitData.Families;

namespace Pe.Revit.FamilyFoundry.Reconcile;

public enum ChangeKind { Add, Update, Delete, Rename, Recreate, Unverifiable }

public sealed record FamilyCellKey(string Type, string Parameter);

/// <summary>One difference between desired and current. Section + Key is the address; Kind is the verb.</summary>
public sealed record FamilyChange(string Section, string Key, ChangeKind Kind, string? MappedFrom, object? Before, object? After,
    FamilyCellKey? Cell = null);

/// <summary>Diff, queue, refusals, run effects, hash. Refusals non-empty means the queue is empty.</summary>
public sealed record FamilyPlan(
    IReadOnlyList<FamilyChange> Changes,
    OperationQueue Queue,
    IReadOnlyList<FamilyModelDiagnostic> Refusals,
    IReadOnlyList<string> RunEffects,
    string PlanHash
) {
    /// <summary>Op type names in queue order; the deterministic tests assert this against the DAG.</summary>
    [JsonIgnore]
    public IReadOnlyList<string> OpOrder => this.Queue.Operations.Select(o => o.GetType().Name).ToList();

    /// <summary>
    ///     True when source migration only changed parameter identity: every <c>parameters.sources</c> target already existed and
    ///     named no present source (no <c>wasNamed</c> or built-in donor), and the parameter set is the same before and after.
    ///     Such a migration moves no value between parameters, so the pre-migration intent stays the residue baseline and a native
    ///     replacement that drops cells, formulas or associations is residue rather than the new normal. A migration that transfers,
    ///     creates or removes parameters re-derives its baseline from the migrated capture instead.
    /// </summary>
    public bool IsIdentityOnlyMigration(FamilyModel original, FamilyModel migrated) =>
        this.Changes.Where(change => change.Section == "parameters.sources")
            .All(change => change.Before is IReadOnlyDictionary<string, FamilyModelParameter> { Count: 1 } sources && sources.ContainsKey(change.Key)) &&
        migrated.Parameters.Keys.ToHashSet(StringComparer.Ordinal).SetEquals(original.Parameters.Keys);
}

public sealed record ChangeOutcome(FamilyChange Change, LogStatus Status, string? Message);

/// <summary>Residue is Diff(desired, capture-after-apply). Residue.Count == 0 is the definition of converged.</summary>
public sealed record FamilyReceipt(
    string Family,
    /// <summary>The hash the caller pinned when the plan was issued.</summary>
    string PlanHash,
    /// <summary>The hash of the plan that actually ran; differs from <see cref="PlanHash"/> when source migration forced a replan.</summary>
    string AppliedPlanHash,
    IReadOnlyList<ChangeOutcome> Outcomes,
    IReadOnlyList<string> RunEffects,
    IReadOnlyList<FamilyChange> Residue,
    IReadOnlyList<FamilyModelUnmodeledFact> Unmodeled,
    bool Converged,
    string? ObservedParametersDigest = null,
    IReadOnlyList<string>? ObservedResourceIds = null
);

/// <summary>
///     Desired (family.json, macros already expanded by <see cref="FamilyModelJson.Parse" />) against current
///     (captured). Pure: no Document. A patch is not a second mode: <see cref="FamilyPatch.Apply" /> merges the
///     fragment onto the captured document first (<see cref="Desired" />), so one Diff serves build, patch and
///     normalize. Identity: parameters, types, datums, planes, lines, tables by exact name; dimensions by
///     label + references; forms by sketch plane + locked planes + end; nested by family + type + host; arrays by
///     member + direction + label; connectors by (domain, on, sorted at); details by view + family + type + curves.
/// </summary>
public static class FamilyReconciler {
    private const double Tolerance = 1e-9;
    private static readonly JsonSerializer Serializer = JsonSerializer.Create(FamilyModelJson.Settings);

    public static FamilyPlan Reconcile(FamilyModel desired, FamilyModel current, UnitResolver units, PatchRun? run = null,
        Func<string, ExternalDefinition?>? sharedSource = null, JObject? authored = null, object? sharedDefinitions = null,
        ExecutionOptions? executionOptions = null) {
        executionOptions ??= new ExecutionOptions();
        var refusals = desired.Unmodeled
            .Select(f => new FamilyModelDiagnostic(FamilyModelDiagnosticCodes.UnmodeledState, f.Path, "A desired document may not carry unmodeled facts."))
            .ToList();
        // A uniform value is canonicalized into one cell per type; with no types it would silently write nothing.
        if (desired.Types.Count == 0)
            refusals.AddRange(desired.Parameters.Where(p => p.Value.Value is not null).Select(p =>
                new FamilyModelDiagnostic(FamilyModelDiagnosticCodes.ValueWithoutTypes, $"$.parameters.{p.Key}.value",
                    $"'{p.Key}' carries a value but the family has no types to write it into.")));
        if (desired.RoomCalculationPoint is { Enabled: true, Offset.Parameter: not null })
            refusals.Add(new FamilyModelDiagnostic(FamilyModelDiagnosticCodes.UnmodeledState, "$.roomCalculationPoint.offset",
                "Room calculation point offset requires an explicit length; parameter binding is not supported."));
        if (refusals.Count > 0) return new FamilyPlan([], new OperationQueue(), refusals, [], Hash([], executionOptions: executionOptions));
        var changes = Diff(desired, current, units);
        // A change apply cannot verify refuses here, with its reason, so the plan never admits an apply that must fail.
        var unverifiable = changes.Where(c => c.Kind == ChangeKind.Unverifiable)
            .Select(c => new FamilyModelDiagnostic(FamilyModelDiagnosticCodes.Unverifiable, $"$.{c.Section}.{c.Key}", WhyUnverifiable(c, current, desired)!)).ToList();
        if (unverifiable.Count > 0) return new FamilyPlan(changes, new OperationQueue(), unverifiable, [], Hash(changes, current, run, desired, authored, sharedDefinitions, executionOptions));
        var names = (authored?["parameters"] as JObject)?.Properties().Where(p => p.Value is JObject).Select(p => p.Name).ToList() ?? [];
        var mappings = desired.Parameters.Where(p => names.Contains(p.Key) && NeedsNormalization(p.Key, p.Value, current, names)).ToList();
        IEnumerable<string> routeTargets = run?.ElectricalConnectorParameters is { } connectorRule
            ? new[] { connectorRule.Voltage, connectorRule.NumberOfPoles, connectorRule.ApparentPower }
                .Where(name => names.Contains(name) && desired.Parameters.ContainsKey(name) && !current.Parameters.ContainsKey(name))
            : [];
        var normalization = mappings.Count == 0 ? null : new NormalizeParamSources(desired, names,
            sharedSource ?? (_ => throw new InvalidOperationException("No shared definition source.")),
            mappings.Select(p => p.Key).Concat(routeTargets).Distinct(StringComparer.Ordinal).ToList(),
            run?.ElectricalConnectorParameters, run?.BlanksBecome, run?.BacklinkBuiltIns ?? true);
        var (queue, effects) = Lower(changes, desired, current, run, sharedSource, normalization);
        if (mappings.Count > 0) {
            changes = changes.Concat(mappings.Select(p => new FamilyChange("parameters.sources", p.Key, ChangeKind.Update, null,
                current.Parameters.Where(c => c.Key == p.Key || p.Value.WasNamed?.Contains(c.Key) == true).ToDictionary(c => c.Key, c => c.Value), p.Value))).ToList();
        }
        var sourceEffects = mappings.Select(p => $"normalize.sources: {p.Key}; ranked candidates={JsonConvert.SerializeObject(p.Value.WasNamed ?? [])}; fill existing blanks={p.Value.FillBlanksFromSources == true}; strategy={p.Value.MappingStrategy ?? MappingStrategy.CoerceByStorageType}; native replacement or copy, transfer dependencies, remove user-defined sources even when values differ (built-ins cannot be removed); explicit writes follow");
        var definitionEffects = sharedDefinitions is null || mappings.Count == 0 ? [] : new[] { "shared.definitions (tooltip supplied to native creation, readback unobservable): " + JsonConvert.SerializeObject(sharedDefinitions) };
        return new FamilyPlan(changes, queue, [], effects.Concat(sourceEffects).Concat(definitionEffects).ToList(), Hash(changes, current, run, desired, authored, sharedDefinitions, executionOptions));
    }

    private static bool NeedsNormalization(string name, FamilyModelParameter desired, FamilyModel current, IReadOnlyCollection<string> authoredNames) {
        var sources = desired.WasNamed ?? [];
        if (!current.Parameters.TryGetValue(name, out var have)) return desired.Shared.HasValue || sources.Count > 0;
        if (desired.Shared == false && have.Shared == true || desired.Shared == true &&
            (have.Shared != true || desired.SharedGuid != have.SharedGuid || desired.SharedSpecId != have.SharedSpecId ||
             desired.SharedVisible != have.SharedVisible || desired.SharedUserModifiable != have.SharedUserModifiable)) return true;
        if (sources.Any(source => source != name && !authoredNames.Contains(source) && current.Parameters.ContainsKey(source))) return true;
        // A blank a source could have filled is only pending while that source is still there; otherwise the clause never reaches a fixed point.
        return desired.FillBlanksFromSources == true && sources.Any(source => source != name && current.Parameters.ContainsKey(source)) &&
               have.Formula is null && current.Types.Values.Any(row =>
            !row.TryGetValue(name, out var value) || string.IsNullOrWhiteSpace(value.Text));
    }

    /// <summary>Merge a patch fragment onto the captured current and parse it as the desired document.</summary>
    public static FamilyModelParseResult Desired(FamilyModel current, FamilyPatch patch) {
        var effective = patch.ResolveParameterRules(current);
        var captured = JObject.Parse(FamilyModelJson.Serialize(current));
        JObject merged;
        try { merged = FamilyPatch.Apply(captured, effective); }
        catch (JsonException exception) {
            return new FamilyModelParseResult(null, [new FamilyModelDiagnostic(FamilyModelDiagnosticCodes.InvalidJson, "$", exception.Message)]);
        }
        merged.Remove("coverage");
        merged.Remove("unmodeled");
        // RULING (main agent, 2026-11-23): the mandatory stub binds connectors the engine creates. A connector the captured
        // family already holds, which the patch leaves exactly as written, is not the engine's: it gets no stub, no planes
        // and no refusal, whatever plane it sits on. Any authored difference makes it a connector the engine recreates.
        // "As written" is what Diff calls the same: under the same key, lengths compared as lengths ("0.5ft" is "6in").
        // A new key is a new connector, so a rename by restating gets its stub (owed in the family ledger).
        bool Existing(string slug, FamilyModelConnector connector) =>
            current.Connectors.TryGetValue(slug, out var have) && StructuralSame(connector, have, UnitResolvers.Portable);
        var parsed = FamilyModelJson.Parse(merged.ToString(), Existing);
        if (parsed.Value is { } candidate) {
            var observed = StructuralEntries(current).ToList();
            var renamed = false;
            foreach (var (section, key, spec) in StructuralEntries(candidate)) {
                if (effective[section] is not JObject authored || authored[key] is not JObject || captured[section]?[key] is not null) continue;
                var matches = observed.Where(entry => entry.Section == section && authored[entry.Key] is null &&
                    StructuralIdentity(entry.Spec) == StructuralIdentity(spec)).ToList();
                if (matches.Count != 1) continue;
                var old = matches[0].Key;
                ((JObject)captured[section]!)[key] = captured[section]![old]!.DeepClone();
                ((JObject)captured[section]!).Remove(old);
                if (section == "nested")
                    foreach (var array in ((JObject?)captured["arrays"])?.Properties() ?? [])
                        if ((string?)array.Value["member"] == old) array.Value["member"] = key;
                renamed = true;
            }
            if (renamed) {
                merged = FamilyPatch.Apply(captured, effective);
                merged.Remove("coverage");
                merged.Remove("unmodeled");
                parsed = FamilyModelJson.Parse(merged.ToString(), Existing);
            }
        }
        var existingDiagnostics = FamilyModelValidator.Validate(current).Select(d => (d.Code, d.Path)).ToHashSet();
        var authoredSections = effective.Properties().Where(p => p.Value is not JObject o || o.HasValues)
            .SelectMany(p => p.Name == "parameters" && p.Value is JObject parameters
                ? parameters.Properties().Select(parameter => $"$.parameters.{parameter.Name}")
                : ["$." + p.Name]).ToList();
        var authoredFormulas = (effective["parameters"] as JObject)?.Properties()
            .Where(parameter => parameter.Value is JObject fields && fields.ContainsKey("formula"))
            .Select(parameter => $"$.parameters.{parameter.Name}.formula").ToHashSet(StringComparer.Ordinal) ?? [];
        return parsed with { Diagnostics = parsed.Diagnostics.Where(d => !existingDiagnostics.Contains((d.Code, d.Path)) ||
            (d.Code == FamilyModelDiagnosticCodes.FormulaUnknownName
                ? authoredFormulas.Contains(d.Path)
                : authoredSections.Any(section => d.Path == section || d.Path.StartsWith(section + ".", StringComparison.Ordinal)))).ToList() };
    }

    public static IReadOnlyList<FamilyChange> Diff(FamilyModel desired, FamilyModel current, UnitResolver units) {
        var changes = new List<FamilyChange>();
        var (dParams, dCells) = Canonical(desired);
        var (cParams, cCells) = Canonical(current);

        Keyed(changes, "parameters", dParams, cParams, units, p => desired.Parameters[p].WasNamed);
        foreach (var type in desired.Types.Keys.Where(t => !current.Types.ContainsKey(t)))
            changes.Add(new FamilyChange("types", type, ChangeKind.Add, null, null, desired.Types[type]));
        foreach (var type in current.Types.Keys.Where(t => !desired.Types.ContainsKey(t)))
            changes.Add(new FamilyChange("types", type, ChangeKind.Delete, null, current.Types[type], null));
        foreach (var (cell, want) in dCells) {
            var known = cCells.TryGetValue(cell, out var have);
            if (!known || !CellSame(want, have, units, cell.Parameter))
                changes.Add(new FamilyChange("types.cell", $"{cell.Type}/{cell.Parameter}", ChangeKind.Update, null, known ? have : null, want, cell));
        }

        Keyed(changes, "datums", desired.Datums, current.Datums, units);
        var drivenPlanes = desired.Dimensions.Values
            .Where(d => d.Label is not null || d.Locked is not null || d.Equality == true)
            .SelectMany(d => d.Between).ToHashSet(StringComparer.Ordinal);
        Keyed(changes, "refPlanes", desired.RefPlanes, current.RefPlanes, units, same: (name, want, have) => {
            var a = JObject.FromObject(want, Serializer);
            var b = JObject.FromObject(have, Serializer);
            if (drivenPlanes.Contains(name)) { a.Remove("at"); b.Remove("at"); }
            if (want.IsReference is null) { a.Remove("isReference"); b.Remove("isReference"); }
            return Same(a, b, units, null);
        });
        Keyed(changes, "refLines", desired.RefLines, current.RefLines, units);
        // Revit exports a size table as CRLF rows with six-decimal numbers; the same table authored any other way is not a change.
        Keyed(changes, "lookupTables", desired.LookupTables, current.LookupTables, units,
            same: (_, want, have) => FamilyLookupTableCsv.Same(want.Csv, have.Csv));
        Structural(changes, "dimensions", desired.Dimensions, current.Dimensions, units);
        Structural(changes, "forms", desired.Forms, current.Forms, units);
        Structural(changes, "nested", desired.Nested, current.Nested, units);
        Structural(changes, "arrays", desired.Arrays, current.Arrays, units);
        Structural(changes, "connectors", desired.Connectors, current.Connectors, units);
        Structural(changes, "details", desired.Details, current.Details, units);
        Singleton(changes, "settings", desired.Settings, current.Settings, units);
        if (desired.RoomCalculationPoint is { } roomPoint) {
            var actual = current.RoomCalculationPoint;
            var same = roomPoint.Enabled == (actual?.Enabled == true) && (!roomPoint.Enabled ||
                Same(roomPoint.Offset ?? PortableLength.FromFeet(1), actual?.Offset ?? PortableLength.FromFeet(1), units, null));
            if (!same) changes.Add(new FamilyChange("roomCalculationPoint", "roomCalculationPoint", ChangeKind.Update, null, actual, roomPoint));
        }

        Cascade(changes, desired);
        return changes.Select(c => WhyUnverifiable(c, current, desired) is null ? c : c with { Kind = ChangeKind.Unverifiable }).ToList();
    }

    public static string ConnectorKey(FamilyModelConnector c) =>
        $"{c.Domain}|{c.On}|{string.Join(",", c.At.OrderBy(a => a, StringComparer.Ordinal))}";

    internal static string StructuralIdentity(object entry) => entry switch {
        FamilyModelDim x => $"{x.Label}|{string.Join(",", x.Between)}",
        FamilyModelForm x => $"{x.SketchPlane}|{string.Join(",", OnPlanes(x).OrderBy(p => p, StringComparer.Ordinal))}|{x.Start ?? x.SketchPlane}|{x.End}",
        FamilyModelNested x => $"{x.Family}|{x.Type}|{x.Host}",
        FamilyModelArray x => $"{x.Member}|{x.Direction}|{x.Label}",
        FamilyModelConnector x => ConnectorKey(x),
        FamilyModelDetail x => $"{x.View}|{x.Family}|{x.Type}|{string.Join(",", (x.Curves?.SelectMany(l => l.Curves).Select(c => c.On ?? string.Join("+", (c.Center ?? []).OrderBy(p => p, StringComparer.Ordinal))) ?? []).OrderBy(p => p, StringComparer.Ordinal))}",
        _ => throw new ArgumentException($"No structural identity for {entry.GetType().Name}.", nameof(entry))
    };

    private static IEnumerable<(string Section, string Key, object Spec)> StructuralEntries(FamilyModel model) =>
        model.Dimensions.Select(p => ("dimensions", p.Key, (object)p.Value))
            .Concat(model.Forms.Select(p => ("forms", p.Key, (object)p.Value)))
            .Concat(model.Nested.Select(p => ("nested", p.Key, (object)p.Value)))
            .Concat(model.Arrays.Select(p => ("arrays", p.Key, (object)p.Value)))
            .Concat(model.Connectors.Select(p => ("connectors", p.Key, (object)p.Value)))
            .Concat(model.Details.Select(p => ("details", p.Key, (object)p.Value)));

    // ── canonical form (F7): the uniform value becomes a cell in every type; parameters diff without it ──

    private static (Dictionary<string, JObject> Params, Dictionary<FamilyCellKey, PortableValue> Cells) Canonical(FamilyModel m) {
        var cells = new Dictionary<FamilyCellKey, PortableValue>();
        foreach (var (type, row) in m.Types)
            foreach (var (param, value) in row) cells[new FamilyCellKey(type, param)] = value;
        foreach (var (name, p) in m.Parameters)
            if (p.Value is { } v)
                foreach (var type in m.Types.Keys) cells.TryAdd(new FamilyCellKey(type, name), v);
        var parameters = m.Parameters.ToDictionary(p => p.Key, p => {
            var o = JObject.FromObject(p.Value, Serializer);
            if (string.IsNullOrEmpty(p.Value.PropertiesGroup)) o.Remove("propertiesGroup");
            o.Remove("value");
            if (p.Value.Shared == false) o.Remove("shared");
            if (p.Value.Shared == true) o.Remove("tooltip");
            o.Remove("wasNamed");
            o.Remove("mappingStrategy");
            o.Remove("mappingUnit");
            o.Remove("fillBlanksFromSources");
            o.Remove("sourceValuesTreatedAsMissing");
            return o;
        }, StringComparer.Ordinal);
        return (parameters, cells);
    }

    // ── section rules ──

    private static void Keyed<T>(List<FamilyChange> changes, string section, IReadOnlyDictionary<string, T> desired,
        IReadOnlyDictionary<string, T> current, UnitResolver units, Func<string, List<string>?>? wasNamed = null,
        Func<string, T, T, bool>? same = null) where T : class {
        var renamedAway = new HashSet<string>(StringComparer.Ordinal);
        foreach (var (key, want) in desired) {
            if (current.TryGetValue(key, out var have)) {
                if (!(same?.Invoke(key, want, have) ?? Same(want, have, units, section == "parameters" ? key : null)))
                    changes.Add(new FamilyChange(section, key, IsGeometry(section) ? ChangeKind.Recreate : ChangeKind.Update, null, have, want));
                continue;
            }
            // One source can only be renamed once; a second target naming it has to add its own.
            var source = wasNamed?.Invoke(key)?.FirstOrDefault(candidate => current.ContainsKey(candidate) && !renamedAway.Contains(candidate));
            if (source is null) changes.Add(new FamilyChange(section, key, ChangeKind.Add, null, null, want));
            else {
                renamedAway.Add(source);
                changes.Add(new FamilyChange(section, key, ChangeKind.Rename, source, current[source], want));
            }
        }
        foreach (var (key, have) in current)
            if (!desired.ContainsKey(key) && !renamedAway.Contains(key))
                changes.Add(new FamilyChange(section, key, ChangeKind.Delete, null, have, null));
    }

    private static void Structural<T>(List<FamilyChange> changes, string section, IReadOnlyDictionary<string, T> desired,
        IReadOnlyDictionary<string, T> current, UnitResolver units) where T : class {
        var byIdentity = current.GroupBy(p => StructuralIdentity(p.Value), StringComparer.Ordinal)
            .ToDictionary(g => g.Key, g => new Queue<KeyValuePair<string, T>>(g), StringComparer.Ordinal);
        var matched = new HashSet<string>(StringComparer.Ordinal);
        foreach (var (slug, want) in desired) {
            if (byIdentity.TryGetValue(StructuralIdentity(want), out var hits) && hits.Count > 0) {
                var hit = hits.Dequeue();
                matched.Add(hit.Key);
                if (!StructuralSame(want, hit.Value, units))
                    changes.Add(new FamilyChange(section, slug, ChangeKind.Recreate, null, hit.Value, want));
                continue;
            }
            changes.Add(new FamilyChange(section, slug, ChangeKind.Add, null, null, want));
        }
        foreach (var (slug, have) in current)
            if (!matched.Contains(slug)) changes.Add(new FamilyChange(section, slug, ChangeKind.Delete, null, have, null));
    }

    private static bool StructuralSame(object want, object have, UnitResolver units) {
        var a = StructuralToken(want);
        var b = StructuralToken(have);
        // An omitted view or visibility field does not constrain native defaults.
        if (want is FamilyModelDim { View: null }) b.Remove("view");
        if (want is FamilyModelForm) {
            if (a["visibility"] is not JObject visibility) b.Remove("visibility");
            else if (b["visibility"] is JObject observed)
                foreach (var field in observed.Properties().Where(p => visibility[p.Name] is null).ToList()) field.Remove();
        }
        return TokenSame(a, b, units, null);
    }

    private static JObject StructuralToken(object value) {
        var token = JObject.FromObject(value, Serializer);
        if (value is FamilyModelConnector && token["at"] is JArray at)
            token["at"] = new JArray(at.OrderBy(x => (string?)x, StringComparer.Ordinal));
        var loopField = value is FamilyModelForm ? "profile" : "curves";
        if (value is FamilyModelForm or FamilyModelDetail && token[loopField] is JArray profile) {
            foreach (var loop in profile.OfType<JObject>()) {
                var curves = ((JArray)loop["curves"]!).ToList();
                foreach (var curve in curves.OfType<JObject>())
                    if (curve["center"] is JArray center)
                        curve["center"] = new JArray(center.OrderBy(x => (string?)x, StringComparer.Ordinal));
                // A closed loop has no distinguished first edge or traversal direction; adjacency still matters.
                if (curves.Count > 0)
                    loop["curves"] = new[] { curves, curves.AsEnumerable().Reverse().ToList() }
                        .SelectMany(order => Enumerable.Range(0, order.Count).Select(i => new JArray(order.Skip(i).Concat(order.Take(i)))))
                        .OrderBy(order => order.ToString(Formatting.None), StringComparer.Ordinal).First();
            }
            token[loopField] = new JArray(profile.OrderBy(loop => loop.ToString(Formatting.None), StringComparer.Ordinal));
        }
        return token;
    }

    private static void Singleton<T>(List<FamilyChange> changes, string section, T? want, T? have, UnitResolver units) where T : class {
        if (want is null) return; // omitted means leave what the template produced
        if (have is not null && Same(want, have, units, null)) return;
        changes.Add(new FamilyChange(section, section, ChangeKind.Update, null, have, want));
    }

    /// <summary>Verdict 4: a changed plane or line takes every desired entry that references it down with it.</summary>
    private static void Cascade(List<FamilyChange> changes, FamilyModel d) {
        var dying = changes
            .Where(c => c.Kind is ChangeKind.Recreate or ChangeKind.Delete && c.Section is "refPlanes" or "refLines" or "datums" or "nested")
            .Select(c => c.Section == "nested" ? "nested:" + c.Key : c.Key).ToHashSet(StringComparer.Ordinal);
        var recreated = changes.Where(c => c.Kind is ChangeKind.Recreate or ChangeKind.Add)
            .Select(c => $"{c.Section}:{c.Key}").ToHashSet(StringComparer.Ordinal);
        // A duct or pipe connector is hosted on its stub form's face, so a stub that is made (new, or made again) takes its
        // connector with it; otherwise the connector would stay on whatever it was hosted on before.
        dying.UnionWith(recreated.Where(key => key.StartsWith("forms:", StringComparison.Ordinal)).Select(key => "form:" + key[6..]));

        bool Dies(string? name) => name is not null && (dying.Contains(name) ||
            (name.StartsWith("line:", StringComparison.Ordinal) && name.LastIndexOf('.') > 5 && dying.Contains(name[5..name.LastIndexOf('.')])));

        foreach (var (section, slug, entry, refs) in References(d)) {
            if (recreated.Contains($"{section}:{slug}") || !refs.Any(Dies)) continue;
            var i = changes.FindIndex(c => c.Section == section && c.Key == slug);
            if (i >= 0) changes[i] = changes[i] with { Kind = ChangeKind.Recreate };
            else changes.Add(new FamilyChange(section, slug, ChangeKind.Recreate, null, entry, entry));
            recreated.Add($"{section}:{slug}");
            if (section is "refLines") dying.Add(slug);
            if (section is "nested") dying.Add("nested:" + slug);
            if (section is "forms") dying.Add("form:" + slug);
        }
    }

    /// <summary>Every desired entry that names a plane, line or nested instance, in the order a cascade must visit them (lines first).</summary>
    private static IEnumerable<(string Section, string Slug, object Entry, IEnumerable<string?> Refs)> References(FamilyModel d) {
        static IEnumerable<(string, string, object, IEnumerable<string?>)> Of<T>(string section, IReadOnlyDictionary<string, T> entries,
            Func<T, IEnumerable<string?>> refs) where T : class => entries.Select(e => (section, e.Key, (object)e.Value, refs(e.Value)));
        return Of("refLines", d.RefLines, l => new[] { l.On, l.AngleFrom }.Concat(l.From))
            .Concat(Of("dimensions", d.Dimensions, x => x.Between))
            .Concat(Of("forms", d.Forms, f => new[] { f.SketchPlane, f.Start, f.End }
                .Concat(f.Profile?.SelectMany(l => l.Curves).SelectMany(c => new[] { c.On }.Concat(c.Center ?? [])) ?? [])))
            .Concat(Of("nested", d.Nested, n => new[] { n.Host }.Concat(n.Align?.Select(a => a.To) ?? [])))
            .Concat(Of("arrays", d.Arrays, a => new[] { a.SpacingPlane, "nested:" + a.Member }))
            // A line-hosted connector's stub is capped on the two width planes the macro names after the line.
            .Concat(d.Connectors.Select(e => ("connectors", e.Key, (object)e.Value, new[] { e.Value.On }.Concat(e.Value.At.SelectMany(ConnectorAt.Planes))
                .Concat(e.Value.On.StartsWith("line:", StringComparison.Ordinal) && e.Value.On.LastIndexOf('.') > 5 ? new[] { ".w1", ".w2" }.Select(x => e.Value.On[5..e.Value.On.LastIndexOf('.')] + x) : [])
                .Append(e.Value.Domain is ConnectorDomain.Duct or ConnectorDomain.Pipe && FamilyModelMacros.StubOf(d, e.Key, e.Value) is { } stub ? "form:" + stub : null))))
            .Concat(Of("details", d.Details, x => (x.Align?.Select(a => a.To) ?? []).Concat(x.Curves?.SelectMany(l => l.Curves).Select(c => c.On) ?? [])));
    }

    /// <summary>
    ///     Why apply could not verify <paramref name="c" />, or null when it can. F6/F9: a change in a section capture did not
    ///     read is unverifiable by construction; in a Partial section only the keys an unmodeled fact names are (2026-09-06
    ///     ruling: key-level, never section-level). A change that places against a plane capture named by position
    ///     (`PlaneNotNamed`) is unverifiable too: apply finds planes by their Revit name, and that plane has none.
    /// </summary>
    private static string? WhyUnverifiable(FamilyChange c, FamilyModel current, FamilyModel desired) {
        if (current.Coverage.Count == 0) return null; // authored current: fully stated
        var section = c.Section == "types.cell" ? "types" : c.Section;
        var state = current.Coverage.TryGetValue(section, out var s) ? s : CoverageState.NotRead;
        if (state == CoverageState.NotRead) return $"Capture does not read {section}, so apply could not verify this change.";
        if (state == CoverageState.Partial) {
            // A cell's key is "<Type>/<Parameter>"; its path is the dotted one capture emits.
            var key = c.Cell is { } cell ? $"$.types.{cell.Type}.{cell.Parameter}" : $"$.{section}.{c.Key}";
            var fact = current.Unmodeled.FirstOrDefault(f => f.Path == $"$.{section}" || f.Path == key || f.Path.StartsWith(key + ".", StringComparison.Ordinal));
            if (fact is not null) return $"Capture reads this only in part ({fact.Reason}), so apply could not verify it.";
        }
        if (c.Kind == ChangeKind.Delete) return null;
        var positional = References(desired).Where(r => r.Section == c.Section && r.Slug == c.Key).SelectMany(r => r.Refs)
            .Where(name => current.Unmodeled.Any(f => f.Reason == UnmodeledReason.PlaneNotNamed && f.Path == $"$.refPlanes.{name}"))
            .Distinct().ToList();
        return positional.Count == 0 ? null
            : $"It places against {string.Join(", ", positional)}, a plane Revit leaves unnamed; name it in the family so apply can find it.";
    }

    // ── equality through units ──

    private static bool Same(object want, object have, UnitResolver units, string? parameter) =>
        TokenSame(JToken.FromObject(want, Serializer), JToken.FromObject(have, Serializer), units, parameter);

    private static bool TokenSame(JToken a, JToken b, UnitResolver units, string? parameter) {
        if (a is JObject oa && b is JObject ob) {
            var keys = oa.Properties().Select(p => p.Name).Union(ob.Properties().Select(p => p.Name)).ToList();
            return keys.All(k => oa[k] is { } x && ob[k] is { } y && TokenSame(x, y, units, parameter));
        }
        if (a is JArray xa && b is JArray xb)
            return xa.Count == xb.Count && xa.Zip(xb, (x, y) => TokenSame(x, y, units, parameter)).All(t => t);
        if (a.Type == JTokenType.String && b.Type == JTokenType.String)
            return ScalarSame((string)a!, (string)b!, units, parameter);
        return JToken.DeepEquals(a, b);
    }

    private static bool CellSame(PortableValue a, PortableValue b, UnitResolver units, string parameter) =>
        a.Kind != PortableValueKind.Measured && b.Kind != PortableValueKind.Measured
            ? ScalarSame(a.Text, b.Text, units, parameter)
            : units(parameter, a, out var ua) && units(parameter, b, out var ub) ? Math.Abs(ua - ub) < Tolerance : a == b;

    private static bool ScalarSame(string a, string b, UnitResolver units, string? parameter) {
        if (PortableScalar.TryParse(a, out var x) && PortableScalar.TryParse(b, out var y)) {
            if (x.Kind != y.Kind) return false;
            var (va, vb) = x.Kind == PortableScalarKind.Length ? (x.Feet, y.Feet) : (x.Value, y.Value);
            return Math.Abs(va - vb) < Tolerance;
        }
        if (parameter is not null && units(parameter, new PortableValue(PortableValueKind.Text, a, null), out var ua)
            && units(parameter, new PortableValue(PortableValueKind.Text, b, null), out var ub)) return Math.Abs(ua - ub) < Tolerance;
        return string.Equals(a.Trim(), b.Trim(), StringComparison.Ordinal);
    }

    private static bool IsGeometry(string section) => section is "refPlanes" or "refLines" or "datums";

    private static IEnumerable<string> OnPlanes(FamilyModelForm form) =>
        form.Profile?.SelectMany(l => l.Curves).Select(c => c.On ?? string.Join("+", (c.Center ?? []).OrderBy(p => p, StringComparer.Ordinal))) ?? [];

    private static string Hash(IReadOnlyList<FamilyChange> changes, FamilyModel? current = null, PatchRun? run = null, FamilyModel? desired = null, JObject? authored = null, object? sharedDefinitions = null, ExecutionOptions? executionOptions = null) {
        var executionBehavior = executionOptions is null ? null : new {
            executionOptions.OptimizeTypeOperations,
            executionOptions.SuppressWarnings
        };
        var payload = new {
            Changes = changes.OrderBy(change => change.Section, StringComparer.Ordinal)
                .ThenBy(change => change.Key, StringComparer.Ordinal)
                .ThenBy(change => change.Kind)
                .ThenBy(change => change.MappedFrom, StringComparer.Ordinal),
            Current = current,
            Run = run,
            Desired = desired,
            Authored = authored,
            SharedDefinitions = sharedDefinitions,
            ExecutionBehavior = executionBehavior
        };
        var token = JToken.FromObject(payload, Serializer);
        // Unmodeled diagnostics contain transient EditFamily reference GUIDs; reasons and paths remain guarded.
        foreach (var facts in token.SelectTokens("$.*.unmodeled[*].facts").ToList()) facts.Parent!.Remove();
        var json = CanonicalHashToken(token).ToString(Formatting.None);
        using var sha = SHA256.Create();
        return BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(json))).Replace("-", "")[..16];
    }

    private static JToken CanonicalHashToken(JToken token) => token switch {
        JObject value => new JObject(value.Properties().OrderBy(property => property.Name, StringComparer.Ordinal)
            .Select(property => new JProperty(property.Name, CanonicalHashToken(property.Value)))),
        JArray value => new JArray(value.Select(CanonicalHashToken)),
        _ => token.DeepClone()
    };

    // ── lowering: the ordering DAG (r2-reconcile §4) ──

    private static (OperationQueue, IReadOnlyList<string>) Lower(IReadOnlyList<FamilyChange> changes, FamilyModel d, FamilyModel c, PatchRun? run, Func<string, ExternalDefinition?>? sharedSource, NormalizeParamSources? normalization = null) {
        var q = new OperationQueue();
        if (normalization is not null) q.Add(normalization);
        var effects = new List<string>();
        FamilyChange[] Of(string section, params ChangeKind[] kinds) => changes.Where(x => x.Section == section && kinds.Contains(x.Kind)).ToArray();
        (string Slug, T Spec)[] After<T>(string section) => Of(section, ChangeKind.Add, ChangeKind.Recreate).Select(x => (x.Key, (T)x.After!)).ToArray();
        var gone = new[] { ChangeKind.Delete, ChangeKind.Recreate };

        // 1 geometry deletes, dependents first (a labeled dim blocks DeleteParams: gotcha 21)
        foreach (var section in new[] { "details", "connectors", "arrays", "nested", "forms", "dimensions", "refLines", "refPlanes" })
            if (Of(section, gone) is { Length: > 0 } dead)
                q.Add(new DeleteByName(section, dead.Select(x => section is "refPlanes" or "refLines" ? x.Key : x.Before!).ToArray()));
        // 2 renames before adds (gotcha 26), 3 param deletes, formula length descending
        if (normalization is null && Of("parameters", ChangeKind.Rename) is { Length: > 0 } renames)
            q.Add(new RenameParams(renames.Select(x => (x.MappedFrom!, x.Key)).ToArray()));
        if (Of("parameters", ChangeKind.Delete) is { Length: > 0 } dels)
            q.Add(new DeleteParams(new DeleteParamsSettings {
                Names = dels.OrderByDescending(x => FormulaLength(x.Before)).Select(x => x.Key).ToList()
            }));
        // 4 types, 5 params + metadata (instance/type before formulas: gotcha 4)
        if (Of("types", ChangeKind.Add) is { Length: > 0 } types) q.Add(new CreateFamilyTypes(types.Select(x => x.Key).ToArray()));
        var paramAdds = Of("parameters", ChangeKind.Add).Select(x => (x.Key, d.Parameters[x.Key])).ToArray();
        if (paramAdds.Length > 0) q.Add(new AddParams(paramAdds, sharedSource));
        var metadata = Of("parameters", ChangeKind.Add, ChangeKind.Update, ChangeKind.Rename).Select(x => (x.Key, d.Parameters[x.Key])).ToArray();
        if (metadata.Length > 0) q.Add(new SetParamMetadata(metadata));
        // 6 clear formulas that become values
        var clear = d.Parameters
            .Where(p => p.Value.Formula is null && c.Parameters.TryGetValue(p.Key, out var have) && have.Formula is not null)
            .Select(p => p.Key).ToArray();
        if (clear.Length > 0) q.Add(new ClearFormulas(clear));
        // 7 lookup tables (size_lookup formulas name the table)
        if (Of("lookupTables", ChangeKind.Add, ChangeKind.Update) is { Length: > 0 } tables)
            q.Add(SetLookupTables.FromCsv(tables.Select(x => (x.Key, ((FamilyModelLookupTable)x.After!).Csv))));
        // 8 values (per-type cells)
        var cells = Of("types.cell", ChangeKind.Update);
        if (cells.Length > 0) q.Add(new SetKnownParams(Values(cells)));
        // 9-11 planes, lines, dims
        if (After<FamilyModelRefPlane>("refPlanes") is { Length: > 0 } planes) q.Add(new MakeRefPlanes(planes));
        if (After<FamilyModelRefLine>("refLines") is { Length: > 0 } lines) q.Add(new MakeRefLines(lines, d));
        if (After<FamilyModelDim>("dimensions") is { Length: > 0 } dims) q.Add(new MakeDims(dims, d));
        // 12 formulas, after dims (a labeled dim on a formula-driven param regenerates against the formula)
        var formulas = d.Parameters
            .Where(p => p.Value.Formula is not null && (!c.Parameters.TryGetValue(p.Key, out var have) || have.Formula != p.Value.Formula))
            .ToArray();
        if (formulas.Length > 0)
            q.Add(new SetKnownParams(new SetKnownParamsSettings {
                GlobalAssignments = formulas.Select(p => new GlobalParamAssignment { Parameter = p.Key, Kind = ParamAssignmentKind.Formula, Value = p.Value.Formula! }).ToList()
            }));
        // 13-17 forms, nested, arrays, connectors, details
        if (After<FamilyModelForm>("forms") is { Length: > 0 } forms) q.Add(new MakeForms(forms, d));
        var arrays = After<FamilyModelArray>("arrays");
        var arrayMembers = d.Arrays.Values.Select(a => a.Member).ToHashSet(StringComparer.Ordinal);
        var standaloneNested = After<FamilyModelNested>("nested").Where(n => !arrayMembers.Contains(n.Slug)).ToArray();
        if (standaloneNested.Length > 0) q.Add(new PlaceNested(standaloneNested, d));
        if (arrays.Length > 0) q.Add(new MakeArrays(arrays, d));
        if (After<FamilyModelConnector>("connectors") is { Length: > 0 } connectors) q.Add(new MakeConnectors(connectors, d));
        if (run?.ElectricalConnectorParameters is { } electricalConnectorParameters) {
            q.Add(new EnsureElectricalConnectorParameters(electricalConnectorParameters));
            effects.Add($"run.electricalConnectorParameters: voltage={electricalConnectorParameters.Voltage}; numberOfPoles={electricalConnectorParameters.NumberOfPoles}; apparentPower={electricalConnectorParameters.ApparentPower}; minimumCircuitAmpacity={electricalConnectorParameters.MinimumCircuitAmpacity} (declaration only)");
        }
        if (After<FamilyModelDetail>("details") is { Length: > 0 } details) q.Add(new PlaceDetails(details, d));
        // 18 visibility: the element and the Yes/No parameter both exist now
        var visible = After<FamilyModelForm>("forms").Where(f => f.Spec.Visible is not null).Select(f => (f.Slug, "forms", f.Spec.Visible!))
            .Concat(After<FamilyModelDetail>("details").Where(x => x.Spec.Visible is not null).Select(x => (x.Slug, "details", x.Spec.Visible!)))
            .ToArray();
        if (visible.Length > 0) q.Add(new SetVisibility(visible, d));
        // 19 family-level
        if (Of("settings", ChangeKind.Update).Length > 0 && d.Settings is { } settings) q.Add(new SetFamilySettings(settings));
        if (Of("roomCalculationPoint", ChangeKind.Update).Length > 0 && d.RoomCalculationPoint is { } rcp)
            q.Add(new AddRoomDingler(new AddRoomDinglerSettings { Enabled = true }, rcp));
        // 20 run: after every add; clean never deletes a desired parameter
        if (run?.Clean is { Enabled: true } clean) {
            q.Add(new CleanFamilyDocument(clean, d.Parameters.Keys));
            effects.Add("run.clean");
        }
        // run.blanksBecome after clean: purge-empty must still see the blanks it deletes, and the sentinel must never be purged.
        if (run?.BlanksBecome is { Count: > 0 } rules) {
            q.Add(new SetBlankValues(rules));
            effects.Add($"run.blanksBecome: {rules.Count} rules");
        }
        if (run?.Sort is { Enabled: true } sort) {
            q.Add(new SortParams(sort));
            effects.Add("run.sort");
        }
        // 21 type deletes, last; never the last type (gotcha 11)
        if (Of("types", ChangeKind.Delete) is { Length: > 0 } deadTypes) q.Add(new DeleteFamilyTypes(deadTypes.Select(x => x.Key).ToArray()));
        return (q, effects);
    }

    private static int FormulaLength(object? before) =>
        before is JObject o ? o.Value<string>("formula")?.Length ?? 0 : (before as FamilyModelParameter)?.Formula?.Length ?? 0;

    private static SetKnownParamsSettings Values(FamilyChange[] cells) {
        var rows = new Dictionary<string, PerTypeAssignmentRow>(StringComparer.Ordinal);
        foreach (var cell in cells) {
            var (type, param) = cell.Cell ?? throw new InvalidOperationException("A type-cell change requires typed identity.");
            if (!rows.TryGetValue(param, out var row)) rows[param] = row = new PerTypeAssignmentRow { Parameter = param };
            var value = (PortableValue)cell.After!;
            row.ValuesByType[type] = value.Kind == PortableValueKind.Measured ? new JObject { ["value"] = value.Text, ["unit"] = value.Unit } : value.Text;
        }
        return new SetKnownParamsSettings { PerTypeAssignmentsTable = rows.Values.ToList() };
    }
}
