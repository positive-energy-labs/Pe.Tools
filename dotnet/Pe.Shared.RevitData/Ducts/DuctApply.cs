using System.ComponentModel;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.Shared.RevitData.Serialization;

namespace Pe.Shared.RevitData.Ducts;


[Description(
    "Host-priced losses, drops in in-wg and design flows in cfm. The plan opens no transaction. Expect is the evidence\n" +
    "of the reads the proposal decided from (DuctWriteExpect): without it, or on any difference the\n" +
    "native guard finds, plan and apply refuse every write and the store.\n            ")]
public sealed record DuctApplyRequest(
    DuctParameterSlotOverrides? Slots,
    IReadOnlyList<DuctFittingWrite> Fittings,
    IReadOnlyList<DuctDropWrite> Terminals,
    IReadOnlyList<DuctDropWrite> Components,
    IReadOnlyList<DuctEquipmentWrite> Equipment,
    IReadOnlyList<DuctFlowWrite> TerminalFlows,
    IReadOnlyList<DuctFlowWrite> EquipmentFlows,
    DuctLossStore Store,
    DuctStoreDeletes? StoreDeletes = null,
    OwnerBlobReplacement? Replacement = null,
    DuctWriteExpect? Expect = null);

[Description(
    "Store keys this write removes. The store is overlaid per key: a key the request omits keeps its stored entry,\n" +
    "so only a key named here is removed (K3: omission is never deletion).\n            ")]
public sealed record DuctStoreDeletes {
    public List<string> Rules { get; init; } = [];
    public List<string> Instances { get; init; } = [];
    public List<string> Terminals { get; init; } = [];
    public List<string> TerminalFlows { get; init; } = [];
    public List<string> EquipmentFlows { get; init; } = [];
    public List<string> Verdicts { get; init; } = [];
    public List<string> Roles { get; init; } = [];
}

[Description("Results are the host engine's priced legs, including their velocity-pressure basis. Table and Inputs are provenance only.")]
public sealed record DuctFittingWrite(long Id, DuctFittingMethod Method, double Coefficient, string? Table, string? Inputs, string? RuleKey,
    IReadOnlyList<DuctLossResult>? Results = null);

[Description("A signed host coefficient at one velocity pressure in in-wg. Native code refuses changed or ambiguous bases.")]
public sealed record DuctLossResult(
    [property: JsonProperty(Required = Required.Always)] double VelocityPressureInWg,
    [property: JsonProperty(Required = Required.Always)] double Coefficient) {
    [Pe.Shared.Product.NativeHome("ductLossResults", "entity")]
    private const string OwnerId = "5e1f0c0e-7e10-4c0e-9e1f-0000c0ef0003";

    public static readonly OwnerDescriptor Owner = new("duct-loss-results", 1,
        new Guid(OwnerId), "PeDuctLossResults",
        "Host-priced coefficients and velocity-pressure bases. Reapply from Pe when the basis changes.",
        static read => Read(read).Refusal);

    public static string Encode(IReadOnlyList<DuctLossResult> results) =>
        OwnerBlob.Encode(Owner, new JObject { ["results"] = JArray.FromObject(results, RevitDataJson.CreateStoredSerializer()) });

    public static IReadOnlyList<DuctLossResult>? Decode(string? text) => Read(OwnerBlob.Decode(Owner, text)).Value;

    private static OwnerValue<List<DuctLossResult>> Read(OwnerBlobRead read) => read.Parse(data =>
        data is { Count: 1 } && data["results"] is JArray results && results.All(row => row is JObject)
            ? results.ToObject<List<DuctLossResult>>(RevitDataJson.CreateStoredSerializer())
            : throw new InvalidOperationException("results data is not exactly { results: [object, ...] }"));
}

[Description("Consume host results in Pe's server, or freeze one coefficient for export.")]
[JsonConverter(typeof(Newtonsoft.Json.Converters.StringEnumConverter))]
public enum DuctFittingMethod {
    [System.Runtime.Serialization.EnumMember(Value = "pe-server")] PeServer,
    [System.Runtime.Serialization.EnumMember(Value = "specific-coefficient")] SpecificCoefficient
}

public sealed record DuctDropWrite(long Id, double InWg, string? Source);

public sealed record DuctEquipmentWrite(long Id, double ExternalStaticInWg);

[Description("A design flow in cfm and where it came from (override, load preview, rooms, a person's note).")]
public sealed record DuctFlowWrite(long Id, double Cfm, string? Source, string? Slot = null);

[Description(
    "StoreRevision is the store's WorkRevision after this call (unchanged on preview). Worksharing is set on a preview of a\n" +
    "workshared document: what the commit will borrow. Replacement is set on preview when the old store is unreadable.\n" +
    "Warnings are what Revit warned about as it kept the write.\n            ")]
public sealed record DuctApplyResult(
    bool PreviewOnly,
    IReadOnlyList<DuctWrite> Writes,
    DuctApplyCounts Counts,
    IReadOnlyList<DuctSystem>? SystemsAfter,
    int StoreRevision,
    WorksharingDisclosure? Worksharing = null,
    OwnerBlobReplacement? Replacement = null,
    IReadOnlyList<string>? Warnings = null);

[Description(
    "One target's outcome. Kind: fitting, terminal, component, equipment, terminal-flow, equipment-flow, store, and the\n" +
    "store entries a write changes: slot (Key names the slot), verdict (Key is the issue or finding id, Id its first\n" +
    "element) and role (Id is the unit). Outcome: planned (preview), written, refused (Reason says why), unchanged\n" +
    "(already holds the value). Before and After are display text; \"none\" is no entry. UniqueId is the durable key.\n" +
    "Id and ElementLabel identify an extant native target;\n" +
    "Parameter and Scope name its native setting and owner. Changes expands a target into parameter review rows without\n" +
    "multiplying execution targets or counts. A row that carries typed values can be put back; no other row can. ReportedPressureDropInWg is effective pressure, not a stored setting.\n            ")]
public sealed record DuctWrite(long? Id, string Kind, string Outcome, string? Reason, string? Before, string? After, string? Key = null,
    string? ElementLabel = null, string? UniqueId = null, string? Parameter = null, string? Scope = null,
    IReadOnlyList<DuctParameterChange>? Changes = null, double? ReportedPressureDropInWg = null);

[Description(
    "One parameter's native setting before and intended setting after. Unset is not zero. Method states have no units.\n" +
    "Was and Wrote are the typed values of a declared parameter write, and Before and After are their display text. Was is\n" +
    "present on a plan; Wrote is read back after the commit. ducts.put-back takes both.\n            ")]
public sealed record DuctParameterChange(string Parameter, string? Before, string? After,
    ParameterTarget? Was = null, ParameterTarget? Wrote = null);

[Description("Parameter values one ducts.apply wrote, to set back to what they were. Each goes back only if Revit still holds Wrote.")]
public sealed record DuctPutBackRequest(IReadOnlyList<DuctPutBackValue> Values);

[Description("Kind is the DuctWrite kind that wrote it. Was and Wrote come from that receipt's change, unedited.")]
public sealed record DuctPutBackValue(
    [property: JsonProperty(Required = Required.Always)] string Kind,
    [property: JsonProperty(Required = Required.Always)] ParameterTarget Was,
    [property: JsonProperty(Required = Required.Always)] ParameterTarget Wrote);

[Description("One outcome per requested value, in request order. Warnings are what Revit warned about as it kept the write.")]
public sealed record DuctPutBackResult(IReadOnlyList<DuctPutBackOutcome> Values, IReadOnlyList<string>? Warnings = null);

[Description("Current is what Revit holds after the call. When PutBack is false nothing was written for this value and Reason says why.")]
public sealed record DuctPutBackOutcome(bool PutBack, string? Reason, ParameterTarget? Current);

public sealed record DuctApplyCounts(int Planned, int Written, int Refused, int Unchanged);

[Description("A rule's chosen ASHRAE table (rule key is family:type plus a geometry condition, owned by the web).")]
public sealed record DuctRuleChoice(string? Table);

[Description("What Pe wrote on one fitting: the table and lookup inputs behind the coefficient.")]
public sealed record DuctInstanceRecord(string? Table, string? Inputs, double Coefficient, DateTimeOffset AppliedAt);

[Description("What Pe wrote on one terminal or component: the drop and where it came from (catalog, typed).")]
public sealed record DuctDropRecord(double InWg, string? Source, DateTimeOffset AppliedAt);

[Description("What Pe wrote on one terminal or unit: the design flow in cfm and where it came from.")]
public sealed record DuctFlowRecord(double Cfm, string? Source, DateTimeOffset AppliedAt, string? Parameter = null);

[Description(
    "A person's ruling on an issue or inferred-join finding id: `ignore` leaves an open end out of the walk, or\n" +
    "withholds (objects to) an inferred join.\n            ")]
public sealed record DuctVerdictRecord(string Verdict, DateTimeOffset RuledAt);

[Description("A person's ruling on an air mover: `passive` moves no design air (or `fan`, the default, said aloud).")]
public sealed record DuctRoleRecord(string Role, DateTimeOffset RuledAt);

[Description(
    "Pe's provenance for duct losses: one owner blob in the hidden Project Information text parameter\n" +
    "`_PE_DuctLosses` (pressure-drop ledger: never extensible storage). WorkRevision counts applies; a request\n" +
    "carrying an older revision than the model holds is stale. Unknown keys survive read-modify-write.\n" +
    "Element maps use Revit UniqueId. Rules use authored rule keys and Verdicts use issue or finding IDs.\n" +
    "Older envelopes are unreadable. Only explicit replacement can supersede one.\n            \n             ")]
public sealed record DuctLossStore {
    public const int CurrentVersion = 3;

    [Pe.Shared.Product.NativeHome("ductLosses")]
    private const string OwnerId = "91e80aa7-f842-43ac-adbe-9b1f6a40c2d2";

    public static readonly OwnerDescriptor Owner = new("duct-losses", CurrentVersion,
        new Guid(OwnerId), "_PE_DuctLosses", "Versioned Pe.Tools duct loss provenance (ducts.apply).",
        static read => Read(read).Refusal);

    [Description("On the wire only. In the model the version is the envelope's, so the stored data holds none.")]
    public int Version { get; init; } = CurrentVersion;
    public Dictionary<string, DuctRuleChoice> Rules { get; init; } = new(StringComparer.Ordinal);
    public Dictionary<string, DuctInstanceRecord> Instances { get; init; } = new();
    public Dictionary<string, DuctDropRecord> Terminals { get; init; } = new();
    public Dictionary<string, DuctFlowRecord> TerminalFlows { get; init; } = new();
    public Dictionary<string, DuctFlowRecord> EquipmentFlows { get; init; } = new();
    public Dictionary<string, DuctVerdictRecord> Verdicts { get; init; } = new(StringComparer.Ordinal);
    public Dictionary<string, DuctRoleRecord> Roles { get; init; } = new();
    public DuctParameterSlotOverrides? Slots { get; init; }
    public int WorkRevision { get; init; }
    public DateTimeOffset? AppliedAt { get; init; }

    [JsonExtensionData]
    public IDictionary<string, JToken> Unknown { get; init; } = new Dictionary<string, JToken>();

    public string ToJson() => OwnerBlob.Encode(Owner, this.ToData());

    public JObject ToData() {
        var data = JObject.FromObject(this, RevitDataJson.CreateStoredSerializer());
        _ = data.Remove("version");
        return data;
    }

    public static Dictionary<TKey, TValue> Overlay<TKey, TValue>(IReadOnlyDictionary<TKey, TValue>? stored,
        IReadOnlyDictionary<TKey, TValue>? asked, IEnumerable<TKey>? deletes, IEqualityComparer<TKey>? comparer = null)
        where TKey : notnull {
        var next = new Dictionary<TKey, TValue>(comparer);
        foreach (var kv in stored ?? new Dictionary<TKey, TValue>()) next[kv.Key] = kv.Value;
        foreach (var kv in asked ?? new Dictionary<TKey, TValue>()) next[kv.Key] = kv.Value;
        foreach (var key in deletes ?? []) next.Remove(key);
        return next;
    }

    public static OwnerValue<DuctLossStore> Read(OwnerBlobRead read) => read.Parse(FromData);

    private static DuctLossStore FromData(JObject data) {
        if (data.ContainsKey("version"))
            throw new InvalidOperationException("duct loss store data holds a version; the version belongs to the envelope");
        try {
            var store = data.ToObject<DuctLossStore>(RevitDataJson.CreateStoredSerializer())!;
            var keys = store.Instances.Keys.Concat(store.Terminals.Keys).Concat(store.TerminalFlows.Keys)
                .Concat(store.EquipmentFlows.Keys).Concat(store.Roles.Keys);
            if (keys.Any(key => string.IsNullOrEmpty(key) || long.TryParse(key, out _)))
                throw new InvalidOperationException("duct loss store element keys must be Revit UniqueIds");
            return store;
        } catch (JsonException ex) {
            throw new InvalidOperationException($"duct loss store data is not valid: {ex.Message}");
        }
    }
}
