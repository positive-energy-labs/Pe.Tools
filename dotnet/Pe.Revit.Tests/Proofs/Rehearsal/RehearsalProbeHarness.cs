using Autodesk.Revit.DB.Mechanical;
using Autodesk.Revit.DB.Structure;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Extensions.FamDocument;
using Pe.Shared.RevitData.Ducts;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Security.Cryptography;
using System.Text;

namespace Pe.Revit.Tests.Rehearsal;

/// <summary>
///     J1 rehearsal probe (crusade living-project-20261217, wave1-rehearse-prep.md §6.2). One <see cref="Probe" /> per
///     arm records what Revit reported as structured JSON: every native read goes through <see cref="Probe.Read{T}" />,
///     which keeps a thrown exception as data (type + message) and counts it. Nothing here swallows: the DuctSnapshots
///     reader (<c>RevitSystem</c>) wraps every read in <c>Try(...)</c> and turns a throw into null/0, which is the exact
///     ambiguity this probe exists to remove. The artifact layout is judged by <c>tools/rehearse_probe.py check</c>,
///     never by the NUnit or process exit code.
/// </summary>
internal sealed class Probe {
    /// <summary>Output folder: this env var, else the path in the pointer file the orchestrator writes
    /// (<c>tools/rehearse_probe.py nunit</c>) in case <c>pe-revit test</c> does not pass the env to Revit.</summary>
    internal const string OutVariable = "PE_REHEARSE_PROBE_OUT";
    internal static string Pointer => Path.Combine(Path.GetTempPath(), "pe-rehearse-probe.out");

    internal readonly string Arm;
    internal readonly JObject Body = new();
    private readonly Stopwatch _wall = Stopwatch.StartNew();
    private readonly Dictionary<string, double> _phases = new(StringComparer.Ordinal);
    private readonly JArray _exceptions = [];
    private readonly SortedDictionary<string, int> _exceptionCounts = new(StringComparer.Ordinal);
    private readonly DateTime _started = DateTime.UtcNow;
    private readonly (long Private, long Managed) _memoryBefore = Memory();
    private long _peakPrivate;

    internal Probe(string arm) {
        Arm = arm;
        _peakPrivate = _memoryBefore.Private;
    }

    /// <summary>Runs one arm: on any throw (assertion included) the artifact is still written, with status error.</summary>
    internal static void Run(string arm, Action<Probe> body) {
        var probe = new Probe(arm);
        try {
            body(probe);
            probe.Write("measured", null);
        } catch (Exception ex) {
            probe.Write("error", $"{ex.GetType().FullName}: {ex.Message}");
            throw;
        }
    }

    /// <summary>A native read whose failure is evidence: the value, or {"exception": "Type: message"}.</summary>
    internal JToken Read<T>(string field, Func<T> read) {
        try {
            var value = read();
            return value is null ? JValue.CreateNull() : JToken.FromObject(value);
        } catch (Exception ex) {
            var text = $"{ex.GetType().FullName}: {ex.Message}";
            var key = $"{field} | {ex.GetType().FullName}";
            _exceptionCounts[key] = (_exceptionCounts.TryGetValue(key, out var n) ? n : 0) + 1;
            // Every throw is counted by field and type; the first ones are kept whole (a full-model digest can throw thousands).
            if (_exceptions.Count < 200)
                _exceptions.Add(new JObject { ["field"] = field, ["type"] = ex.GetType().FullName, ["message"] = ex.Message });
            return new JObject { ["exception"] = text };
        }
    }

    internal static bool IsException(JToken? token) => token is JObject o && o.Count == 1 && o["exception"] is not null;

    internal T Phase<T>(string name, Func<T> work) {
        var watch = Stopwatch.StartNew();
        try {
            return work();
        } finally {
            _phases[name] = (_phases.TryGetValue(name, out var ms) ? ms : 0) + watch.Elapsed.TotalMilliseconds;
            _peakPrivate = Math.Max(_peakPrivate, Memory().Private);
        }
    }

    internal void Phase(string name, Action work) => Phase(name, () => { work(); return 0; });

    internal double Ms(string name) => _phases.TryGetValue(name, out var ms) ? ms : 0;

    /// <summary>Private bytes (refreshed) and the managed heap after a full collection.</summary>
    internal static (long Private, long Managed) Memory() {
        using var process = Process.GetCurrentProcess();
        process.Refresh();
        return (process.PrivateMemorySize64, GC.GetTotalMemory(true));
    }

    internal void Write(string status, string? error) {
        var after = Memory();
        Body["arm"] = Arm;
        Body["status"] = status;
        Body["error"] = error;
        Body["exceptions_captured"] = _exceptions;
        Body["exception_counts"] = JObject.FromObject(_exceptionCounts);
        // By construction: every read is kept as data. The checker still refuses a nonzero count or a detected swallow.
        Body["swallowed_exceptions"] = 0;
        Body["try_swallow_detected"] = false;
        using var self = Process.GetCurrentProcess();
        var timings = new JObject {
            // dispatch_ms and startup_ms belong to the launcher; tools/rehearse_probe.py nunit fills them from these stamps.
            ["dispatch_ms"] = null,
            ["startup_ms"] = null,
            ["revit_process_start_utc"] = self.StartTime.ToUniversalTime().ToString("o", CultureInfo.InvariantCulture),
            ["arm_started_utc"] = _started.ToString("o", CultureInfo.InvariantCulture),
            ["model_open_ms"] = Ms("model_open"),
            ["actual_work_ms"] = Ms("work"),
            ["wall_ms"] = _wall.Elapsed.TotalMilliseconds
        };
        foreach (var phase in _phases.Where(p => p.Key is not "model_open" and not "work"))
            timings[phase.Key + "_ms"] = phase.Value;
        Body["timings"] = timings;
        Body["memory"] = new JObject {
            ["private_bytes_before"] = _memoryBefore.Private,
            ["private_bytes_after"] = after.Private,
            ["private_bytes_peak"] = Math.Max(_peakPrivate, after.Private),
            ["managed_bytes_before"] = _memoryBefore.Managed,
            ["managed_bytes_after"] = after.Managed
        };
        var json = Body.ToString(Formatting.Indented);
        var directory = OutDirectory();
        if (directory is not null) {
            Directory.CreateDirectory(directory);
            File.WriteAllText(Path.Combine(directory, $"arm-{Arm}.json"), json);
            TestContext.Out.WriteLine($"[rehearse-probe] {Arm} {status} -> {Path.Combine(directory, $"arm-{Arm}.json")}");
        } else {
            TestContext.Out.WriteLine($"[rehearse-probe] {Arm} {status}: no {OutVariable} and no pointer file; artifact inline");
        }
        TestContext.Out.WriteLine(json.Length > 6000 ? json.Substring(0, 6000) + "\n…(truncated; full artifact on disk)" : json);
    }

    private static string? OutDirectory() {
        if (Environment.GetEnvironmentVariable(OutVariable) is { Length: > 0 } fromEnv) return fromEnv;
        return File.Exists(Pointer) && File.ReadAllText(Pointer).Trim() is { Length: > 0 } fromPointer ? fromPointer : null;
    }
}

/// <summary>Native readbacks shared by the arms. Each returns JSON; failed reads are exception objects.</summary>
internal static class Rehearse {
    internal const double OriginTolFt = 1e-4;

    // ── Mechanical system: un-swallowed (contrast DuctSnapshots.RevitSystem) ─────────────────────────────────────

    internal static JObject System(Probe p, MechanicalSystem m) {
        var count = p.Read("sections_count", () => m.SectionsCount);
        var sections = new JArray();
        if (count.Type == JTokenType.Integer)
            for (var i = 0; i < count.Value<int>(); i++) {
                var index = i;
                var section = default(MEPSection);
                var got = p.Read($"section[{index}]", () => (section = m.GetSectionByIndex(index)) is null ? "null" : "ok");
                if (section is null) {
                    sections.Add(new JObject { ["index"] = index, ["section"] = got });
                    continue;
                }
                var s = section;
                sections.Add(new JObject {
                    ["index"] = index,
                    ["number"] = p.Read($"section[{index}].number", () => s.Number),
                    ["flow_cfm"] = p.Read($"section[{index}].flow", () => Round(UnitUtils.ConvertFromInternalUnits(s.Flow, UnitTypeId.CubicFeetPerMinute), 1)),
                    ["total_pressure_loss_inwg"] = p.Read($"section[{index}].loss", () =>
                        Round(UnitUtils.ConvertFromInternalUnits(s.TotalPressureLoss, UnitTypeId.InchesOfWater60DegreesFahrenheit), 5)),
                    ["element_ids"] = p.Read($"section[{index}].ids", () => s.GetElementIds().Select(id => id.Value()).OrderBy(x => x).ToList())
                });
            }
        return new JObject {
            ["id"] = m.Id.Value(),
            ["name"] = p.Read("name", () => m.Name),
            ["classification"] = p.Read("classification", () => m.SystemType.ToString()),
            ["is_well_connected"] = p.Read("is_well_connected", () => m.IsWellConnected),
            ["flow_cfm"] = p.Read("flow", () => Round(UnitUtils.ConvertFromInternalUnits(m.GetFlow(), UnitTypeId.CubicFeetPerMinute), 1)),
            ["sections_count"] = count,
            ["critical_path"] = p.Read("critical_path", () => m.GetCriticalPathSectionNumbers().ToList()),
            ["pressure_loss_critical_path_inwg"] = p.Read("critical_loss", () =>
                Round(UnitUtils.ConvertFromInternalUnits(m.PressureLossOfCriticalPath, UnitTypeId.InchesOfWater60DegreesFahrenheit), 5)),
            ["base_equipment_id"] = p.Read("base_equipment", () => m.BaseEquipment?.Id.Value()),
            ["sections"] = sections
        };
    }

    /// <summary>The DuctSystemHarm input built from a probe dump: an exception becomes null here, and the dump says so.</summary>
    internal static DuctSystem ToDuctSystem(JObject dump) {
        T? Get<T>(JToken? t) where T : struct => t is null || t.Type == JTokenType.Null || Probe.IsException(t) ? null : t.Value<T>();
        var sections = (dump["sections"] as JArray ?? [])
            .OfType<JObject>().Where(s => s["number"] is { Type: JTokenType.Integer })
            .Select(s => new DuctSection(s["number"]!.Value<int>(), Get<double>(s["flow_cfm"]), Get<double>(s["total_pressure_loss_inwg"]),
                s["element_ids"] is JArray ids ? ids.Select(x => x.Value<long>()).ToList() : []))
            .ToList();
        return new DuctSystem(dump["id"]!.Value<long>(), dump["name"]?.Type == JTokenType.String ? dump["name"]!.Value<string>()! : "?",
            dump["classification"]?.Type == JTokenType.String ? dump["classification"]!.Value<string>()! : "?",
            Get<bool>(dump["is_well_connected"]), Get<long>(dump["base_equipment_id"]), null,
            Get<double>(dump["pressure_loss_critical_path_inwg"]),
            dump["critical_path"] is JArray path ? path.Select(x => x.Value<int>()).ToList() : [], sections);
    }

    /// <summary>DuctSystemHarm.Of at one stage, with whether its inputs were whole (no exception in a harm field).</summary>
    internal static JObject Harm(JObject before, JObject after) {
        bool Whole(JObject d) => !Probe.IsException(d["is_well_connected"]) && !Probe.IsException(d["sections_count"])
                                 && (d["sections"] as JArray ?? []).All(s => !Probe.IsException(s["flow_cfm"]) && !Probe.IsException(s["section"]));
        var reason = DuctSystemHarm.Of(ToDuctSystem(before), ToDuctSystem(after));
        return new JObject { ["fired"] = reason is not null, ["reason"] = reason, ["inputs_complete"] = Whole(before) && Whole(after) };
    }

    // ── Connector topology, keyed by geometry so copies compare without relying on id allocation ────────────────

    internal static IEnumerable<Connector> Hvac(Element e) {
        var manager = e switch {
            MEPCurve curve => curve.ConnectorManager,
            FamilyInstance fi => fi.MEPModel?.ConnectorManager,
            _ => null
        };
        return manager is null ? [] : manager.Connectors.Cast<Connector>().Where(c => c.Domain == Domain.DomainHvac
            && c.ConnectorType is ConnectorType.End or ConnectorType.Curve);
    }

    internal static string At(XYZ p) => string.Format(CultureInfo.InvariantCulture, "{0:0.0000},{1:0.0000},{2:0.0000}", p.X, p.Y, p.Z);

    internal static JArray Topology(Probe p, Document doc) {
#if REVIT2023
        const bool networkBased = false;
#else
        var networkBased = DuctSettings.GetDuctSettings(doc).NetworkBasedCalculations;
#endif
        var rows = new List<JObject>();
        foreach (var e in Mep(doc)) {
            var isPlaceholder = e is Duct { IsPlaceholder: true };
            foreach (var c in Hvac(e)) {
                var connector = c;
                // Revit 2025's native Connector.getFlowAPI(Connector*) raises an uncatchable SEH
                // AccessViolationException on placeholder duct connectors and under network-based
                // calculations (see DuctPorts.cs:14, DuctSnapshots.cs:72). Withhold explicitly
                // rather than crashing the host process; real ducts under legacy calculations read Flow.
                JToken flow = isPlaceholder
                    ? "withheld: placeholder duct connector"
                    : networkBased
                        ? "withheld: NetworkBasedCalculations"
                        : p.Read("connector.flow", () => Round(UnitUtils.ConvertFromInternalUnits(connector.Flow, UnitTypeId.CubicFeetPerMinute), 1));
                JToken pressureDrop = isPlaceholder
                    ? "withheld: placeholder duct connector"
                    : networkBased
                        ? "withheld: NetworkBasedCalculations"
                        : p.Read("connector.pressure_drop", () =>
                            Round(UnitUtils.ConvertFromInternalUnits(connector.PressureDrop, UnitTypeId.InchesOfWater60DegreesFahrenheit), 5));
                rows.Add(new JObject {
                    ["key"] = $"{e.Category?.Name}|{At(connector.Origin)}",
                    ["owner_id"] = e.Id.Value(),
                    ["connector_id"] = connector.Id,
                    ["origin"] = new JArray(connector.Origin.X, connector.Origin.Y, connector.Origin.Z),
                    ["is_connected"] = p.Read("connector.is_connected", () => connector.IsConnected),
                    ["partners"] = p.Read("connector.partners", () => connector.AllRefs.Cast<Connector>()
                        .Where(r => r.Owner.Id != connector.Owner.Id && r.ConnectorType is ConnectorType.End or ConnectorType.Curve)
                        .Select(r => $"{r.Owner.Category?.Name}|{At(r.Origin)}").OrderBy(x => x, StringComparer.Ordinal).ToList()),
                    ["flow_cfm"] = flow,
                    ["pressure_drop_inwg"] = pressureDrop,
                    ["system_id"] = p.Read("connector.system", () => connector.MEPSystem?.Id.Value())
                });
            }
        }
        return new JArray(rows.OrderBy(r => r["key"]!.Value<string>(), StringComparer.Ordinal).ThenBy(r => r["connector_id"]!.Value<int>()));
    }

    internal static IEnumerable<Element> Mep(Document doc) => new FilteredElementCollector(doc).WhereElementIsNotElementType()
        .WherePasses(new ElementMulticategoryFilter(new List<BuiltInCategory> {
            BuiltInCategory.OST_DuctCurves, BuiltInCategory.OST_PlaceHolderDucts, BuiltInCategory.OST_DuctFitting,
            BuiltInCategory.OST_DuctTerminal, BuiltInCategory.OST_MechanicalEquipment, BuiltInCategory.OST_DuctAccessory
        }));

    /// <summary>Counts, types and bounds of every duct-domain element (the "elements/ducts/fittings/connectors" counters).</summary>
    internal static JObject Inventory(Probe p, Document doc) {
        var elements = Mep(doc).ToList();
        string Cat(Element e) => e.Category?.Name ?? "?";
        return new JObject {
            ["counters"] = new JObject {
                ["elements"] = elements.Count,
                ["ducts"] = elements.Count(e => e is Duct { IsPlaceholder: false }),
                ["placeholders"] = elements.Count(e => e is Duct { IsPlaceholder: true }),
                ["fittings"] = elements.Count(e => e.Category?.ToBuiltInCategory() == BuiltInCategory.OST_DuctFitting),
                ["connectors"] = elements.Sum(e => Hvac(e).Count())
            },
            ["elements"] = new JArray(elements.Select(e => new JObject {
                    ["key"] = $"{Cat(e)}|{(e.get_BoundingBox(null) is { } b ? At(b.Min) + "|" + At(b.Max) : "no-box")}",
                    ["type"] = p.Read("element.type", () => doc.GetElement(e.GetTypeId())?.Name),
                    ["bounds"] = p.Read("element.bounds", () => e.get_BoundingBox(null) is { } b
                        ? new[] { b.Min.X, b.Min.Y, b.Min.Z, b.Max.X, b.Max.Y, b.Max.Z }.Select(v => Round(v, 4)).ToArray() : null)
                })
                .OrderBy(o => o["key"]!.Value<string>(), StringComparer.Ordinal))
        };
    }

    // ── Schedule body ──────────────────────────────────────────────────────────────────────────────────────────

    internal static JToken Schedule(Probe p, ViewSchedule schedule) => p.Read("schedule.body", () => {
        var body = schedule.GetTableData().GetSectionData(SectionType.Body);
        return Enumerable.Range(0, body.NumberOfRows).Select(r => Enumerable.Range(0, body.NumberOfColumns)
            .Select(c => schedule.GetCellText(SectionType.Body, r, c)).ToArray()).ToArray();
    });

    /// <summary>A duct schedule with the fields a stage can change: family and type, size, length, flow, system.</summary>
    internal static ViewSchedule DuctSchedule(Document doc, string name) {
        var schedule = ViewSchedule.CreateSchedule(doc, Category.GetCategory(doc, BuiltInCategory.OST_DuctCurves).Id);
        schedule.Name = name;
        var wanted = new[] { "Family and Type", "Size", "Length", "Flow", "System Name", "Comments" };
        var definition = schedule.Definition;
        foreach (var field in wanted.Select(w => definition.GetSchedulableFields().FirstOrDefault(f => f.GetName(doc) == w)).OfType<SchedulableField>())
            definition.AddField(field);
        definition.IsItemized = true;
        return schedule;
    }

    // ── Independent element digest (Arm 3) ─────────────────────────────────────────────────────────────────────

    /// <summary>Bounding box plus a SHA-256 over every solid face triangulation, mesh and curve tessellation vertex
    /// (rounded to 1e-6 ft) of the element's fine geometry, instances expanded. Null geometry hashes as "none".</summary>
    internal static string Geometry(Element e) {
        var text = new StringBuilder();
        if (e.get_BoundingBox(null) is { } box) text.Append("box ").Append(At(box.Min)).Append(' ').Append(At(box.Max)).Append('\n');
        var geometry = e.get_Geometry(new Options { DetailLevel = ViewDetailLevel.Fine, ComputeReferences = false });
        if (geometry is null) text.Append("none");
        else Walk(geometry, text);
        using var sha = SHA256.Create();
        return BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(text.ToString()))).Replace("-", "");

        static void Walk(GeometryElement g, StringBuilder text) {
            foreach (var o in g)
                switch (o) {
                    case GeometryInstance gi: Walk(gi.GetInstanceGeometry(), text); break;
                    case Solid s when s.Volume > 0:
                        foreach (Face f in s.Faces)
                            foreach (var v in f.Triangulate().Vertices) text.Append(Six(v)).Append(';');
                        text.Append('\n');
                        break;
                    case Mesh m:
                        foreach (var v in m.Vertices) text.Append(Six(v)).Append(';');
                        text.Append('\n');
                        break;
                    case Curve c:
                        foreach (var v in c.Tessellate()) text.Append(Six(v)).Append(';');
                        text.Append('\n');
                        break;
                }
        }

        static string Six(XYZ v) => string.Format(CultureInfo.InvariantCulture, "{0:0.000000},{1:0.000000},{2:0.000000}", v.X, v.Y, v.Z);
    }

    /// <summary>Every read-only (calculated or reported) parameter value, keyed by parameter id.</summary>
    internal static SortedDictionary<long, string> Calculated(Element e) {
        var values = new SortedDictionary<long, string>();
        foreach (Parameter parameter in e.Parameters) {
            if (!parameter.IsReadOnly || !parameter.HasValue) continue;
            values[parameter.Id.Value()] = parameter.StorageType switch {
                StorageType.Double => parameter.AsDouble().ToString("G12", CultureInfo.InvariantCulture),
                StorageType.Integer => parameter.AsInteger().ToString(CultureInfo.InvariantCulture),
                StorageType.String => parameter.AsString() ?? "",
                StorageType.ElementId => parameter.AsElementId().Value().ToString(CultureInfo.InvariantCulture),
                _ => ""
            };
        }
        return values;
    }

    /// <summary>One fingerprint per element (instances and types): geometry digest + calculated parameter values.
    /// A failed read is recorded in the fingerprint as its exception, so a throw reads as a change, never as equal.</summary>
    internal static Dictionary<long, string> Fingerprints(Probe p, Document doc) {
        var all = new FilteredElementCollector(doc).WhereElementIsNotElementType().Cast<Element>()
            .Concat(new FilteredElementCollector(doc).WhereElementIsElementType().Cast<Element>());
        var result = new Dictionary<long, string>();
        foreach (var e in all) {
            var element = e;
            var geometry = element is ElementType ? "type" : p.Read("digest.geometry", () => Geometry(element)).ToString(Formatting.None);
            var calculated = p.Read("digest.calculated", () => Calculated(element)).ToString(Formatting.None);
            result[element.Id.Value()] = geometry + "|" + calculated;
        }
        return result;
    }

    // ── Ownership census (Arm 2) ───────────────────────────────────────────────────────────────────────────────

    internal static (JObject Json, HashSet<long> Owned, HashSet<int> Worksets) Census(Document doc) {
        var watch = Stopwatch.StartNew();
        var census = Ownership.Take(doc);
        var elapsed = watch.Elapsed.TotalMilliseconds;
        var owned = census.Owned.Select(id => id.Value()).ToHashSet();
        var worksets = census.Worksets.Where(w => string.Equals(w.Owner, doc.Application.Username, StringComparison.OrdinalIgnoreCase))
            .Select(w => w.Id.IntegerValue).ToHashSet();
        var json = new JObject {
            ["owned_count"] = census.Owned.Count,
            ["owned"] = new JArray(census.Owned.Select(id => doc.GetElement(id) is { } e
                ? new JObject { ["id"] = id.Value(), ["category"] = e.Category?.Name, ["class"] = e.GetType().Name }
                : new JObject { ["id"] = id.Value(), ["category"] = null, ["class"] = "<gone>" })),
            ["owned_by_others"] = census.OwnedByOthers,
            ["scanned"] = census.Scanned,
            ["worksets"] = new JArray(census.Worksets.Select(w => new JObject {
                ["id"] = w.Id.IntegerValue, ["name"] = w.Name, ["owner"] = w.Owner, ["editable"] = w.IsEditable
            })),
            ["worksets_owned_count"] = worksets.Count,
            ["elapsed_ms"] = elapsed,
            ["is_modified"] = doc.IsModified
        };
        return (json, owned, worksets);
    }

    // ── Parity: A and B judged against C, field by field ───────────────────────────────────────────────────────

    /// <summary>Flattens each stage's evidence to leaf paths and calls every path match, mismatch or exception
    /// against stage C (the real build). Every non-match is listed; nothing is averaged away.</summary>
    internal static JObject Parity(JToken a, JToken b, JToken c) {
        var fa = Flatten(a);
        var fb = Flatten(b);
        var fc = Flatten(c);
        var rows = new JArray();
        var counts = new Dictionary<string, int>(StringComparer.Ordinal);
        foreach (var path in fa.Keys.Union(fb.Keys).Union(fc.Keys).OrderBy(x => x, StringComparer.Ordinal)) {
            fa.TryGetValue(path, out var va);
            fb.TryGetValue(path, out var vb);
            fc.TryGetValue(path, out var vc);
            var av = Verdict(va, vc);
            var bv = Verdict(vb, vc);
            counts[$"a_{av}"] = (counts.TryGetValue($"a_{av}", out var n1) ? n1 : 0) + 1;
            counts[$"b_{bv}"] = (counts.TryGetValue($"b_{bv}", out var n2) ? n2 : 0) + 1;
            if (av != "match" || bv != "match")
                rows.Add(new JObject { ["path"] = path, ["a"] = va?.DeepClone(), ["b"] = vb?.DeepClone(), ["c"] = vc?.DeepClone(),
                    ["a_vs_c"] = av, ["b_vs_c"] = bv });
        }
        return new JObject {
            ["counts"] = JObject.FromObject(counts),
            ["unsettled"] = rows,
            ["a_settled"] = !counts.Keys.Any(k => k.StartsWith("a_", StringComparison.Ordinal) && k != "a_match"),
            ["b_settled"] = !counts.Keys.Any(k => k.StartsWith("b_", StringComparison.Ordinal) && k != "b_match")
        };
    }

    private static string Verdict(JToken? x, JToken? c) {
        if (Probe.IsException(x) || Probe.IsException(c)) return "exception";
        if (x is null || c is null) return "mismatch";
        if (x.Type is JTokenType.Float or JTokenType.Integer && c.Type is JTokenType.Float or JTokenType.Integer)
            return Math.Abs(x.Value<double>() - c.Value<double>()) <= OriginTolFt ? "match" : "mismatch";
        return JToken.DeepEquals(x, c) ? "match" : "mismatch";
    }

    private static Dictionary<string, JToken> Flatten(JToken root) {
        var leaves = new Dictionary<string, JToken>(StringComparer.Ordinal);
        void Visit(JToken t, string path) {
            switch (t) {
                case JObject o when Probe.IsException(o): leaves[path] = o; break;
                case JObject o:
                    // Ids are per-copy bookkeeping; rows compare by their geometric key instead.
                    foreach (var prop in o.Properties().Where(x => x.Name is not ("owner_id" or "connector_id"))) Visit(prop.Value, path.Length == 0 ? prop.Name : path + "." + prop.Name);
                    break;
                case JArray arr:
                    for (var i = 0; i < arr.Count; i++) {
                        // Rows carrying a geometric key compare by that key, never by position or element id.
                        var key = arr[i] is JObject row && row["key"]?.Type == JTokenType.String ? row["key"]!.Value<string>() : i.ToString(CultureInfo.InvariantCulture);
                        Visit(arr[i], $"{path}[{key}]");
                    }
                    if (arr.Count == 0) leaves[path] = arr;
                    break;
                default: leaves[path] = t; break;
            }
        }
        Visit(root, "");
        return leaves;
    }

    // ── The three stages ───────────────────────────────────────────────────────────────────────────────────────

    /// <summary>
    ///     Runs <paramref name="mutate" /> at one stage and returns <paramref name="read" /> taken inside it:
    ///     A = open Transaction + SubTransaction, <c>doc.Regenerate()</c>, read, roll both back;
    ///     B = TransactionGroup, inner Transaction committed, read, group rolled back;
    ///     C = a real committed Transaction, read. Phase times land as a_*/b_*/c_* on the probe; statuses in the result.
    /// </summary>
    internal static JObject Stage(Probe p, Document doc, string stage, Action mutate, Func<JObject> read) {
        var tag = stage.ToLowerInvariant();
        JObject after;
        var statuses = new JObject();
        switch (stage) {
            case "A": {
                using var tx = new Transaction(doc, "PE rehearsal stage A");
                statuses["transaction_start"] = tx.Start().ToString();
                using var sub = new SubTransaction(doc);
                statuses["sub_start"] = sub.Start().ToString();
                after = p.Phase("work", () => {
                    p.Phase($"{tag}_mutate", mutate);
                    p.Phase($"{tag}_regenerate", doc.Regenerate);
                    return p.Phase($"{tag}_read", read);
                });
                p.Phase($"{tag}_rollback", () => {
                    statuses["sub_rollback"] = sub.RollBack().ToString();
                    statuses["transaction_rollback"] = tx.RollBack().ToString();
                });
                break;
            }
            case "B": {
                using var group = new TransactionGroup(doc, "PE rehearsal stage B");
                statuses["group_start"] = group.Start().ToString();
                after = p.Phase("work", () => {
                    using var tx = new Transaction(doc, "PE rehearsal stage B inner");
                    statuses["transaction_start"] = tx.Start().ToString();
                    p.Phase($"{tag}_mutate", mutate);
                    statuses["transaction_commit"] = p.Phase($"{tag}_commit", tx.Commit).ToString();
                    return p.Phase($"{tag}_read", read);
                });
                statuses["group_rollback"] = p.Phase($"{tag}_rollback", group.RollBack).ToString();
                break;
            }
            case "C": {
                after = p.Phase("work", () => {
                    using var tx = new Transaction(doc, "PE rehearsal stage C (real build)");
                    statuses["transaction_start"] = tx.Start().ToString();
                    p.Phase($"{tag}_mutate", mutate);
                    statuses["transaction_commit"] = p.Phase($"{tag}_commit", tx.Commit).ToString();
                    return p.Phase($"{tag}_read", read);
                });
                break;
            }
            default: throw new ArgumentOutOfRangeException(nameof(stage), stage, "stage is A, B or C");
        }
        after["transaction_statuses"] = statuses;
        return after;
    }

    /// <summary>Exact equality of two snapshots of one document taken outside any stage (same ids, same exception
    /// text: a read that throws identically before and after is unchanged; one that starts or stops throwing is not).</summary>
    internal static bool Same(JToken before, JToken after) => JToken.DeepEquals(before, after);

    // ── Files, copies, timing summaries ────────────────────────────────────────────────────────────────────────

    internal static string Sha256(string path) {
        using var sha = SHA256.Create();
        using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        return BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
    }

    /// <summary>Byte-identical copies of <paramref name="seed" />, each with its own hash (the checker compares them).</summary>
    internal static Dictionary<string, (string Path, string Sha)> Copies(string seed, params string[] names) =>
        names.ToDictionary(n => n, n => {
            var path = Path.Combine(Path.GetDirectoryName(seed)!, n + ".rvt");
            File.Copy(seed, path, true);
            return (path, Sha256(path));
        });

    internal static JObject Percentiles(IReadOnlyList<double> samples) {
        var sorted = samples.OrderBy(x => x).ToArray();
        double At(double q) => sorted.Length == 0 ? 0 : sorted[Math.Min(sorted.Length - 1, (int)Math.Ceiling(q * sorted.Length) - 1)];
        return new JObject { ["p50"] = At(0.5), ["p95"] = At(0.95), ["max"] = sorted.LastOrDefault(), ["n"] = sorted.Length };
    }

    internal static double Round(double value, int digits) => Math.Round(value, digits);

    /// <summary>Runs every teardown step even when one fails, prints each failure, then throws them all together:
    /// a failed close or delete is never hidden (it may mask a body failure; both are printed first).</summary>
    internal static void Cleanup(params (string Name, Action Step)[] steps) {
        var errors = new List<Exception>();
        foreach (var (name, step) in steps)
            try {
                step();
            } catch (Exception ex) {
                TestContext.Out.WriteLine($"[rehearse-probe] teardown '{name}' failed: {ex.GetType().FullName}: {ex.Message}");
                errors.Add(new InvalidOperationException($"teardown '{name}' failed: {ex.Message}", ex));
            }
        if (errors.Count > 0) throw new AggregateException("rehearsal teardown failed", errors);
    }

    internal static (string, Action) Delete(string directory) => ($"delete {directory}", () => {
        if (Directory.Exists(directory)) Directory.Delete(directory, true);
    });

    internal static (string, Action) Close(Document? doc) => ("close document", () => {
        if (doc is { IsValidObject: true } && !doc.Close(false)) throw new InvalidOperationException($"{doc.PathName} refused to close");
    });

    // ── Fixture pieces ─────────────────────────────────────────────────────────────────────────────────────────

    internal static T First<T>(Document doc, Func<T, bool>? where = null) where T : Element =>
        new FilteredElementCollector(doc).OfClass(typeof(T)).Cast<T>().First(where ?? (_ => true));

    /// <summary>A one-port family (mechanical equipment or air terminal) whose round connector sits on a horizontal face of a
    /// 1 ft box, with a preset flow. Returns the placed instance at <paramref name="at" /> (connector origin).</summary>
    internal static FamilyInstance FlowPort(UIApplication ui, Document doc, BuiltInCategory category, string name,
        DuctSystemType system, FlowDirectionType direction, double cfm, XYZ at, double diameterIn = 8, bool faceDown = false) {
        var family = RevitFamilyFixtureHarness.CreateFamilyDocument(ui.Application, category, name);
        Family loaded;
        try {
            using (var tx = new Transaction(family, "Rehearsal flow port")) {
                tx.Start();
                var plane = SketchPlane.Create(family, Plane.CreateByNormalAndOrigin(XYZ.BasisZ, XYZ.Zero));
                XYZ[] corners = [new(-0.5, -0.5, 0), new(0.5, -0.5, 0), new(0.5, 0.5, 0), new(-0.5, 0.5, 0)];
                var profile = new CurveArray();
                for (var i = 0; i < 4; i++) profile.Append(Line.CreateBound(corners[i], corners[(i + 1) % 4]));
                var loops = new CurveArrArray();
                loops.Append(profile);
                var box = family.FamilyCreate.NewExtrusion(true, loops, plane, 1);
                family.Regenerate();
                var face = box.get_Geometry(new Options { ComputeReferences = true }).OfType<Solid>()
                    .SelectMany(s => s.Faces.OfType<PlanarFace>()).Single(f => faceDown ? f.FaceNormal.Z < -0.99 : f.FaceNormal.Z > 0.99);
                var port = ConnectorElement.CreateDuctConnector(family, system, ConnectorProfileType.Round, face.Reference);
                Assert.That(port.get_Parameter(BuiltInParameter.CONNECTOR_DIAMETER).Set(diameterIn / 12), Is.True);
                Assert.That(port.get_Parameter(BuiltInParameter.RBS_DUCT_FLOW_DIRECTION_PARAM).Set((int)direction), Is.True);
                Assert.That(port.get_Parameter(BuiltInParameter.RBS_DUCT_FLOW_CONFIGURATION_PARAM).Set((int)DuctFlowConfigurationType.Preset), Is.True);
                Assert.That(port.get_Parameter(BuiltInParameter.RBS_DUCT_FLOW_PARAM).Set(UnitUtils.ConvertToInternalUnits(cfm, UnitTypeId.CubicFeetPerMinute)), Is.True);
                Assert.That(tx.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }
            loaded = family.LoadFamily(doc, new DefaultFamilyLoadOptions());
        } finally {
            family.Close(false);
        }
        using var place = new Transaction(doc, "Place rehearsal flow port");
        place.Start();
        var symbol = (FamilySymbol)doc.GetElement(loaded.GetFamilySymbolIds().Single());
        if (!symbol.IsActive) symbol.Activate();
        var level = new FilteredElementCollector(doc).OfClass(typeof(Level)).Cast<Level>().OrderBy(l => l.ProjectElevation).First();
        var instance = doc.Create.NewFamilyInstance(at, symbol, level, StructuralType.NonStructural);
        doc.Regenerate();
        ElementTransformUtils.MoveElement(doc, instance.Id, at - Hvac(instance).Single().Origin);
        Assert.That(place.Commit(), Is.EqualTo(TransactionStatus.Committed));
        return instance;
    }

    /// <summary>A cap on an open end, the way DuctHealer caps (its Caps routing rule, faced and sized by hand; there is
    /// no cap API). Test-side copy: DuctHealer.Cap is private and owns its own SubTransaction, so a stage cannot wrap it.</summary>
    internal static FamilyInstance Cap(Document doc, Connector end) {
        var type = end.Owner is Duct d ? (DuctType)doc.GetElement(d.GetTypeId()) : throw new InvalidOperationException("the end is not on a duct");
        var symbol = (FamilySymbol)doc.GetElement(type.RoutingPreferenceManager.GetRule(RoutingPreferenceRuleGroupType.Caps, 0).MEPPartId);
        if (!symbol.IsActive) {
            symbol.Activate();
            doc.Regenerate();
        }
        var cap = doc.Create.NewFamilyInstance(end.Origin, symbol, StructuralType.NonStructural);
        doc.Regenerate();
        var cc = Hvac(cap).First();
        var want = end.CoordinateSystem.BasisZ.Negate();
        var dot = want.DotProduct(cc.CoordinateSystem.BasisZ);
        if (dot < 0.9999) {
            var axis = cc.CoordinateSystem.BasisZ.CrossProduct(want);
            if (axis.GetLength() < 1e-6) axis = cc.CoordinateSystem.BasisX;
            ElementTransformUtils.RotateElement(doc, cap.Id, Line.CreateUnbound(end.Origin, axis.Normalize()), Math.Acos(Math.Max(-1, Math.Min(1, dot))));
            doc.Regenerate();
        }
        foreach (var name in new[] { "Duct Radius", "Duct Diameter" })
            if (cap.LookupParameter(name) is { IsReadOnly: false, StorageType: StorageType.Double } p)
                p.Set(name == "Duct Radius" ? end.Radius : end.Radius * 2);
        doc.Regenerate();
        Hvac(cap).First().ConnectTo(end);
        doc.Regenerate();
        return cap;
    }
}
