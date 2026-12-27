using System.ComponentModel;
using Newtonsoft.Json;

namespace Pe.Shared.RevitData.Ducts;


[Description(
    "Groups are the approved systems; each group is one transaction on apply. Expect is the evidence of the reads the\n" +
    "proposal decided from (DuctWriteExpect): without it, or on any difference the native guard finds,\n" +
    "the heal and its preview refuse before any transaction.\n            ")]
public sealed record DuctHealRequest(IReadOnlyList<DuctHealGroup> Groups, DuctWriteExpect? Expect = null);

[Description("Group is the route's group id (`g<lowest element id>`), a label only: the items name the geometry.")]
public sealed record DuctHealGroup(string Group, IReadOnlyList<DuctHealItem> Items);

[Description(
    "One repair. End and Other are connector keys `elementId:connectorIndex` as `ducts.snapshot` names them.\n" +
    "A cap closes End with the Caps routing rule of its duct type. A join meets End and Other: coincident ends\n" +
    "are connected, a small gap between two ducts gets a union fitting, a small gap from a duct to a part\n" +
    "extends the duct; the op picks which from the geometry and refuses anything outside its limits.\n            ")]
public sealed record DuctHealItem(string Key, DuctHealKind Kind, string End, string? Other = null);

[JsonConverter(typeof(Newtonsoft.Json.Converters.StringEnumConverter))]
public enum DuctHealKind {
    [System.Runtime.Serialization.EnumMember(Value = "cap")] Cap,
    [System.Runtime.Serialization.EnumMember(Value = "join")] Join
}

public sealed record DuctHealResult(bool PreviewOnly, IReadOnlyList<DuctHealGroupOutcome> Groups, DuctHealCounts Counts, IReadOnlyList<string>? Warnings = null);

[Description(
    "One group's run. Outcome: planned (preview), healed, refused (Reason says why: the group's transaction\n" +
    "failed and rolled back), empty (nothing healed). SystemsBefore and SystemsAfter are Revit's touched systems\n" +
    "with their critical path, read before the first item and after the last (inside the rolled-back run on\npreview).\n            ")]
public sealed record DuctHealGroupOutcome(
    string Group,
    string Outcome,
    string? Reason,
    IReadOnlyList<DuctHealOutcome> Items,
    IReadOnlyList<DuctSystem> SystemsBefore,
    IReadOnlyList<DuctSystem> SystemsAfter);

[Description(
    "One item. How: cap, connect, union, extend (null when refused before choosing). Outcome: planned (preview),\n" +
    "healed, refused. Created: new element ids (the cap, the union); Replaced: ids Revit deleted while healing (a\n" +
    "duct it split or rebuilt), each replaced by an id in Created. Check is the post-check's words.\n" +
    "On preview the ids are those of the rolled-back run and do not exist.\n            ")]
public sealed record DuctHealOutcome(
    string Key,
    string Kind,
    string? How,
    string Outcome,
    string? Reason,
    IReadOnlyList<long> Created,
    IReadOnlyList<long> Replaced,
    string? Check);

public sealed record DuctHealCounts(int Planned, int Healed, int Refused);
