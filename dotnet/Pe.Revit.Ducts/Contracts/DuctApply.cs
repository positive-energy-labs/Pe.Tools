using System.ComponentModel;
using Newtonsoft.Json;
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
}

[Description("Results are the host engine's priced legs, including their velocity-pressure basis. Table and Inputs are provenance only.")]
public sealed record DuctFittingWrite(long Id, DuctFittingMethod Method, double Coefficient, string? Table, string? Inputs, string? RuleKey,
    IReadOnlyList<DuctLossResult>? Results = null);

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
    "store entries a write changes: slot (Key names the slot) and store-rule (Key is the rule). Outcome: planned (preview), written, refused (Reason says why), unchanged\n" +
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
