using System.ComponentModel;
using System.Runtime.Serialization;
using Newtonsoft.Json;
using Newtonsoft.Json.Converters;

namespace Pe.Shared.RevitData.Placement;

[Description("Conversion commitment mode under Settled Decision #1.")]
[JsonConverter(typeof(StringEnumConverter))]
public enum PlacementBuildMode {
    [EnumMember(Value = "manual")] Manual,

    [EnumMember(Value = "automatic")] Automatic
}

[Description("Placement build lifecycle action executed through the single native owner.")]
[JsonConverter(typeof(StringEnumConverter))]
public enum PlacementBuildAction {
    [EnumMember(Value = "solve")] Solve,

    [EnumMember(Value = "convert")] Convert,

    [EnumMember(Value = "keep")] Keep
}

[Description("Closed final state of one placement build action.")]
[JsonConverter(typeof(StringEnumConverter))]
public enum PlacementBuildState {
    [EnumMember(Value = "drafted")] Drafted,
    [EnumMember(Value = "converted")] Converted,
    [EnumMember(Value = "kept")] Kept,
    [EnumMember(Value = "refused")] Refused
}

[Description("Machine-readable reason a placement build action was refused.")]
[JsonConverter(typeof(StringEnumConverter))]
public enum PlacementFailureKind {
    [EnumMember(Value = "none")] None,
    [EnumMember(Value = "target-invalid")] TargetInvalid,
    [EnumMember(Value = "stale-draft")] StaleDraft,
    [EnumMember(Value = "collision")] Collision,
    [EnumMember(Value = "unresolved-check")] UnresolvedCheck,
    [EnumMember(Value = "joint-failure")] JointFailure,
    [EnumMember(Value = "terminal-loop")] TerminalLoop,
    [EnumMember(Value = "read-only-document")] ReadOnlyDocument,
    [EnumMember(Value = "transaction-failed")] TransactionFailed,

    [EnumMember(Value = "draft-edited")] DraftEdited
}

[Description(
    "Request to execute one placement build action (Solve, Convert, or Keep) through the single native owner.\n" +
    "ExpectedGeneration and ExpectedDraftDigest pin the draft the action acts on, for\n" +
    "every action, with or without an intent.")]

public sealed record PlacementBuildRequest(
    PlacementBuildAction Action,
    string Level,
    PlacementBuildMode Mode = PlacementBuildMode.Manual,
    string? IntentJson = null,
    string? ExpectedDocumentKey = null,
    IReadOnlyList<long>? ExpectedTerminalIds = null,
    string? ExpectedGeneration = null,
    string? ExpectedDraftDigest = null
);

[Description("Live target recheck reading for one air terminal before any mutation opens.")]
public sealed record PlacementCheckedTerminal(
    long ElementId,
    string? UniqueId,
    bool Exists,
    bool HasHvacConnector,
    bool ConnectorConnected,
    bool SystemCompatible,
    string? Reason = null
);

[Description("Pre-mutation live target recheck proof for document, level, system, and terminals.")]
public sealed record PlacementTargetRecheck(
    bool Passed,
    string DocumentKey,
    bool DocumentMatched,
    bool LevelResolved,
    bool SystemResolved,
    IReadOnlyList<PlacementCheckedTerminal> CheckedTerminals,
    string? Reason = null
);

[Description(
    "Authoritative wire outcome of one placement build action, enforcing Settled Decision #1 invariants.\n" +
    "Generation is the draft the action left (a Solve or an automatic conversion with an intent makes a\n" +
    "new one); CheckedGeneration is the draft its pre-mutation checks read and pinned (null when none\n" +
    "stood, or no check ran). Generation-preserving actions leave the two equal; a replacing one may not.\n            ")]
public sealed record PlacementBuildOutcome(
    PlacementBuildAction Action,
    PlacementBuildMode Mode,
    PlacementBuildState State,
    string DocumentKey,
    string? Generation,
    string? CheckedGeneration,
    bool Kept,
    bool Replaceable,
    bool DraftRetained,
    int ResidueCount,
    PlacementFailureKind FailureKind,
    string? Reason,
    string? Blocker,
    PlacementTargetRecheck TargetRecheck,
    IReadOnlyList<long> PlacedElementIds,
    IReadOnlyList<string> PlacedUniqueIds,
    bool JointsVerified,
    bool ClearanceVerified,
    string Report
);

public sealed record DraftMember(string UniqueId, IReadOnlyList<double> Geometry);
public sealed record PlacementInspection(string DocumentKey, string Generation, string Digest, IReadOnlyList<DraftMember> Members);
