using System.ComponentModel;
using Pe.Shared.StorageRuntime.FamilyFoundry;
using Newtonsoft.Json;
using Newtonsoft.Json.Converters;
using Newtonsoft.Json.Linq;
using Pe.Shared.RevitData.Schedules;

namespace Pe.Shared.RevitData.Families;

[Description(
    "The one patch file shape (VERDICTS-R1 §8, amended by R2 F13/F14): `{ select, patch, run }`.\n" +
    "Patch is a FRAGMENT of FamilyModel, not a second contract: it is\n" +
    "held as a JObject and merged onto the current document's JSON by Apply\n" +
    "with three rules — omission = unchanged, `null` = delete, `{}` = ensure exists (a full object creates\n" +
    "or replaces, a scalar or array replaces) — and the MERGED JSON is then parsed by\n" +
    "Parse. Every slot grammar, enum, converter, macro and validator rule\n" +
    "therefore applies to a patch for free, and there is no nullable twin of the model to drift.\n" +
    "Select is `{ names[], categories[], placedOnly }`; `{}` selects every family\n" +
    "(8 of 51 corpus profiles had no selector). Run holds non-document rules; a wildcard\n" +
    "value rule is a run rule, never a document value, because names are identity.\nThe fragment schema is derived mechanically by Derive.\n            ")]
[JsonObject(MemberSerialization.OptIn)]
public sealed class FamilyPatch {
    [JsonProperty("select")]
    public PatchSelect Select { get; init; } = new();

    [JsonProperty("patch", Required = Required.Always)]
    public JObject Patch { get; init; } = new();

    [JsonProperty("run", NullValueHandling = NullValueHandling.Ignore)]
    public PatchRun? Run { get; init; }

    public JObject ResolveParameterRules(FamilyModel current) {
        var conditional = new JObject();
        foreach (var (name, parameter) in this.Run?.ParametersIfSourceExists ?? [])
            if (current.Parameters.ContainsKey(name) || parameter.WasNamed?.Any(current.Parameters.ContainsKey) == true)
                conditional[name] = JToken.FromObject(parameter, JsonSerializer.Create(FamilyModelJson.Settings));
        var resolved = new JObject();
        if (conditional.HasValues) resolved["parameters"] = conditional;
        resolved.Merge(this.Patch, new JsonMergeSettings { MergeArrayHandling = MergeArrayHandling.Replace, MergeNullValueHandling = MergeNullValueHandling.Merge });
        return resolved;
    }

    public static readonly JsonSerializerSettings Settings = new() {
        MissingMemberHandling = MissingMemberHandling.Error,
        NullValueHandling = NullValueHandling.Ignore,
        Formatting = Formatting.Indented
    };

    public static FamilyPatch Parse(string json) {
        var token = JToken.Parse(json, new JsonLoadSettings { DuplicatePropertyNameHandling = DuplicatePropertyNameHandling.Error });
        if (token is JObject o) {
            o.Remove("$schema");
            if (o["run"] is JObject run)
                foreach (var name in new[] { "clean", "sort" })
                    if (run[name] is JValue { Type: JTokenType.Boolean } shorthand)
                        run[name] = new JObject { ["Enabled"] = shorthand.Value<bool>() };
        }
        var patch = token.ToObject<FamilyPatch>(JsonSerializer.Create(Settings)) ?? throw new JsonSerializationException("Patch deserialized to null.");
        if (patch.Select.IncludeByCondition is { } condition) {
            if (!Enum.IsDefined(typeof(ScheduleAuthoredFilterType), condition.FilterType))
                throw new JsonSerializationException($"IncludeByCondition has unknown FilterType '{condition.FilterType}'.");
            if (string.IsNullOrWhiteSpace(condition.FieldName) && !string.IsNullOrWhiteSpace(condition.Value))
                throw new JsonSerializationException("IncludeByCondition requires FieldName when Value is set.");
        }
        return patch;
    }

    public static JObject Apply(JObject current, JObject patch) {
        patch = ExpandMacros(current, patch);
        var result = (JObject)current.DeepClone();
        Merge(result, patch);
        foreach (var parameter in (patch["parameters"] as JObject)?.Properties() ?? []) {
            var authored = parameter.Value as JObject;
            var merged = result["parameters"]?[parameter.Name] as JObject;
            if (authored?.Value<bool?>("shared") == false)
                foreach (var field in new[] { "sharedGuid", "sharedSpecId", "sharedVisible", "sharedUserModifiable" }) merged?.Remove(field);
            if (authored?.Value<bool?>("shared") == true) {
                if (!authored.ContainsKey("dataType")) merged?.Remove("dataType");
                if (!authored.ContainsKey("tooltip")) merged?.Remove("tooltip");
            }
            if (authored?["value"] is { Type: not JTokenType.Null }) merged?.Remove("formula");
            if (authored?["formula"] is { Type: not JTokenType.Null }) merged?.Remove("value");
            if (parameter.Value.Type != JTokenType.Null && authored?["value"] is not { Type: not JTokenType.Null } && authored?["formula"] is not { Type: not JTokenType.Null }) continue;
            foreach (var type in (result["types"] as JObject)?.Properties() ?? []) {
                if (patch["types"]?[type.Name] is JObject row && row.ContainsKey(parameter.Name)) continue;
                (type.Value as JObject)?.Remove(parameter.Name);
            }
        }
        return result;
    }

    private static JObject ExpandMacros(JObject current, JObject patch) {
        var forms = (patch["forms"] as JObject)?.Properties().Where(p => p.Value is JObject form &&
            Enum.TryParse((string?)form["kind"], true, out FormKind kind) && kind is FormKind.Prism or FormKind.Cylinder).ToList() ?? [];
        var details = (patch["details"] as JObject)?.Properties().Where(p => p.Value is JObject detail && detail["curves"] is JArray { Count: > 1 }).ToList() ?? [];
        if (forms.Count == 0 && details.Count == 0) return patch;

        var parameters = (JObject?)current["parameters"]?.DeepClone() ?? new JObject();
        if (patch["parameters"] is JObject authoredParameters) Merge(parameters, authoredParameters);
        var input = new JObject { ["family"] = (current["family"] ?? patch["family"])?.DeepClone(), ["parameters"] = parameters, ["forms"] = new JObject(forms.Select(p => new JProperty(p.Name, p.Value.DeepClone()))) };
        foreach (var section in new[] { "datums", "refPlanes", "dimensions", "details" })
            if (patch[section] is JObject declarations)
                input[section] = new JObject(declarations.Properties().Where(p => p.Value is JObject).Select(p => new JProperty(p.Name, p.Value.DeepClone())));
        var model = input.ToObject<FamilyModel>(JsonSerializer.Create(FamilyModelJson.Settings))!;
        var diagnostics = FamilyModelMacros.Expand(model);
        if (diagnostics.Count > 0)
            throw new JsonSerializationException(string.Join("; ", diagnostics.Select(d => $"{d.Path} {d.Code}: {d.Message}")));
        var expanded = JObject.Parse(FamilyModelJson.Serialize(model));
        var result = (JObject)patch.DeepClone();
        foreach (var detail in details) ((JObject)result["details"]!).Remove(detail.Name);
        foreach (var section in new[] { "forms", "refPlanes", "dimensions", "details" })
            foreach (var entry in ((JObject)expanded[section]!).Properties()) {
                result[section] ??= new JObject();
                result[section]![entry.Name] = entry.Value.DeepClone();
            }
        return result;
    }

    public static FamilyModelParseResult Apply(string currentJson, string patchJson) =>
        FamilyModelJson.Parse(Apply(JObject.Parse(currentJson), JObject.Parse(patchJson)).ToString());

    private static void Merge(JObject target, JObject patch) {
        foreach (var prop in patch.Properties()) {
            switch (prop.Value.Type) {
                case JTokenType.Null:
                    target.Remove(prop.Name);
                    break;
                case JTokenType.Object when target[prop.Name] is JObject existing:
                    Merge(existing, (JObject)prop.Value);
                    break;
                default:
                    target[prop.Name] = prop.Value.DeepClone();
                    break;
            }
        }
    }
}

[Description("The whole observed selector vocabulary of the 51-profile corpus. Empty = every family.")]
[JsonObject(MemberSerialization.OptIn)]
public sealed class PatchSelect {
    [JsonProperty("names", NullValueHandling = NullValueHandling.Ignore)]
    public List<string>? Names { get; init; }

    [JsonProperty("includeNames", NullValueHandling = NullValueHandling.Ignore)]
    public IncludeFamilies? IncludeNames { get; init; }

    [JsonProperty("excludeNames", NullValueHandling = NullValueHandling.Ignore)]
    public ExcludeFamilies? ExcludeNames { get; init; }

    [JsonProperty("includeByCondition", NullValueHandling = NullValueHandling.Ignore)]
    public ScheduleFilterSpec? IncludeByCondition { get; init; }

    [JsonProperty("categories", NullValueHandling = NullValueHandling.Ignore)]
    public List<FamilyCategory>? Categories { get; init; }

    [Description("Only families with at least one placed instance (`IncludeUnusedFamilies == false` in the legacy selector).")]
    [JsonProperty("placedOnly", NullValueHandling = NullValueHandling.Ignore)]
    public bool? PlacedOnly { get; init; }
}

[Description("Non-document rules applied after the merge, per family, per type.")]
[JsonObject(MemberSerialization.OptIn)]
public sealed class PatchRun {
    [Description("Ensure each target only when it or a named source exists in the current family. Retained in exported intent.")]
    [JsonProperty("parametersIfSourceExists", NullValueHandling = NullValueHandling.Ignore)]
    public Dictionary<string, FamilyModelParameter>? ParametersIfSourceExists { get; init; }

    [JsonProperty("electricalConnectorParameters", NullValueHandling = NullValueHandling.Ignore)]
    public ElectricalConnectorParameterRule? ElectricalConnectorParameters { get; init; }

    [Description(
        "Blank cells (per type: `HasValue(FamilyType, FamilyParameter)` false) of parameters whose\n" +
        "DataType is in Specs become Value.\n" +
        "Spec-keyed on purpose (critic F14): one scalar would set blank lengths to minus one foot and\n" +
        "flip blank Yes/No on. Lengths and Yes/No are opt-in by naming their spec.\n            ")]
    [JsonProperty("blanksBecome", NullValueHandling = NullValueHandling.Ignore)]
    public List<BlankRule>? BlanksBecome { get; init; }

    [JsonProperty("clean", NullValueHandling = NullValueHandling.Ignore)]
    public CleanFamilyDocumentSettings? Clean { get; init; }

    [JsonProperty("sort", NullValueHandling = NullValueHandling.Ignore)]
    public SortParamsSettings? Sort { get; init; }

    [Description(
        "Named Revit failures and what FF lets Revit do with each (kaitpw 2026-09-08). Absent = Reject:\n" +
        "the family rolls back. Names are the keys of FamilyFailurePolicy.KnownFailures (Pe.Revit); an unknown name fails\n" +
        "the patch. Every resolution Revit takes lands on the receipt as a RunEffect with the element ids.\n            ")]
    [JsonProperty("failures", NullValueHandling = NullValueHandling.Ignore)]
    public Dictionary<string, FailureAction>? Failures { get; init; }

    [Description(
        "A Revit-owned built-in source (Model, Manufacturer, Type Comments) cannot be removed, so it reads its destination through a formula\n" +
        "`= <destination>` instead (kaitpw 2026-09-08: essential, on by default). False leaves built-ins untouched.\n            ")]
    [JsonProperty("backlinkBuiltIns")]
    public bool BacklinkBuiltIns { get; init; } = true;
}

[Description("What a family visit lets Revit do with one named failure.")]
[JsonConverter(typeof(StringEnumConverter), true)]
public enum FailureAction {
    Reject,
    Resolve,
    Delete
}

[JsonObject(MemberSerialization.OptIn)]
public sealed class ElectricalConnectorParameterRule {
    [JsonProperty("voltage", Required = Required.Always)]
    public string Voltage { get; init; } = null!;

    [JsonProperty("numberOfPoles", Required = Required.Always)]
    public string NumberOfPoles { get; init; } = null!;

    [JsonProperty("apparentPower", Required = Required.Always)]
    public string ApparentPower { get; init; } = null!;

    [Description("Retained family-parameter intent. No connector target is assumed until native capability is proven.")]
    [JsonProperty("minimumCircuitAmpacity", Required = Required.Always)]
    public string MinimumCircuitAmpacity { get; init; } = null!;

    [Description(
        "Create one power-balanced connector on a native host when the family has none. Default false: creating a\n" +
        "            connector on a host nobody chose is a mutation a patch has to ask for. True associates or creates.")]
    [JsonProperty("createIfAbsent")]
    public bool CreateIfAbsent { get; init; }
}

[JsonObject(MemberSerialization.OptIn)]
public sealed class BlankRule {
    [JsonProperty("specs", Required = Required.Always)]
    public List<DataType> Specs { get; init; } = [];

    [JsonProperty("value", Required = Required.Always)]
    public PortableValue Value { get; init; }
}

public static class FamilyPatchSchema {
    public static JObject Derive(JObject modelSchema) {
        var patch = (JObject)modelSchema.DeepClone();
        patch["$id"] = "https://pe.tools/schemas/family-patch.json";
        patch.Remove("required");
        Nullify(patch["properties"] as JObject);
        foreach (var def in (patch["$defs"] as JObject ?? patch["definitions"] as JObject)?.Properties().Select(p => p.Value as JObject) ?? []) {
            def?.Remove("required");
            Nullify(def?["properties"] as JObject);
        }
        return patch;
    }

    private static void Nullify(JObject? properties) {
        if (properties == null) return;
        foreach (var prop in properties.Properties()) {
            if (prop.Value is not JObject slot) continue;
            slot.Remove("required");
            Nullify(slot["properties"] as JObject);
            if (slot["additionalProperties"] is JObject map) {
                map.Remove("required");
                Nullify(map["properties"] as JObject);
                slot["additionalProperties"] = new JObject { ["anyOf"] = new JArray(new JObject { ["type"] = "null" }, map) };
            }
            prop.Value = new JObject { ["anyOf"] = new JArray(new JObject { ["type"] = "null" }, slot) };
        }
    }
}
