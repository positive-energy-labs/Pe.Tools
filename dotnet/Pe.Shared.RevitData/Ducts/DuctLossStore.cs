using System.ComponentModel;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.Shared.RevitData.Serialization;

namespace Pe.Shared.RevitData.Ducts;


[Description("A signed host coefficient at one velocity pressure in in-wg. Native code refuses changed or ambiguous bases.")]
public sealed record DuctLossResult(
    [property: JsonProperty(Required = Required.Always)] double VelocityPressureInWg,
    [property: JsonProperty(Required = Required.Always)] double Coefficient) {
    public static readonly Guid ServerId = new("5e1f0c0e-7e10-4c0e-9e1f-0000c0ef0001");
    public const string ResultsField = "Results";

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

[Description("A rule's chosen ASHRAE table (rule key is family:type plus a geometry condition, owned by the web).")]
public sealed record DuctRuleChoice(string? Table);

[Description("What Pe wrote on one fitting: the table and lookup inputs behind the coefficient.")]
public sealed record DuctInstanceRecord(string? Table, string? Inputs, double Coefficient, DateTimeOffset AppliedAt);

[Description("What Pe wrote on one terminal or component: the drop and where it came from (catalog, typed).")]
public sealed record DuctDropRecord(double InWg, string? Source, DateTimeOffset AppliedAt);

[Description("What Pe wrote on one terminal or unit: the design flow in cfm and where it came from.")]
public sealed record DuctFlowRecord(double Cfm, string? Source, DateTimeOffset AppliedAt, string? Parameter = null);

[Description(
    "Pe's provenance for duct losses: one owner blob in the hidden Project Information text parameter\n" +
    "`_PE_DuctLosses` (pressure-drop ledger: never extensible storage). WorkRevision counts applies; a request\n" +
    "carrying an older revision than the model holds is stale. Unknown keys survive read-modify-write.\n" +
    "Element maps use Revit UniqueId. Rules use authored rule keys.\n" +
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
                .Concat(store.EquipmentFlows.Keys);
            if (keys.Any(key => string.IsNullOrEmpty(key) || long.TryParse(key, out _)))
                throw new InvalidOperationException("duct loss store element keys must be Revit UniqueIds");
            return store;
        } catch (JsonException ex) {
            throw new InvalidOperationException($"duct loss store data is not valid: {ex.Message}");
        }
    }
}
