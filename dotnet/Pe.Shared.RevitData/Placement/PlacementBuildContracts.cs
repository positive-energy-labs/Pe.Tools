using System.Runtime.Serialization;
using Newtonsoft.Json;
using Newtonsoft.Json.Converters;

namespace Pe.Shared.RevitData.Placement;

/// <summary>Conversion commitment mode under Settled Decision #1.</summary>
[JsonConverter(typeof(StringEnumConverter))]
public enum PlacementBuildMode {
    /// <summary>Convert leaves real ducts replaceable until explicit Keep; refusal restores the editable draft with zero residue.</summary>
    [EnumMember(Value = "manual")] Manual,

    /// <summary>Clean conversion atomically keeps; refusal rolls back with zero residue.</summary>
    [EnumMember(Value = "automatic")] Automatic
}

/// <summary>Placement build lifecycle action executed through the single native owner.</summary>
[JsonConverter(typeof(StringEnumConverter))]
public enum PlacementBuildAction {
    /// <summary>Route and draft draggable placeholder ducts bound to DraftIdentity.</summary>
    [EnumMember(Value = "solve")] Solve,

    /// <summary>Convert placeholders into real connected ducts + fittings and verify joints and clearance.</summary>
    [EnumMember(Value = "convert")] Convert,

    /// <summary>Graduate a converted increment out of DraftIdentity with the kept tag.</summary>
    [EnumMember(Value = "keep")] Keep
}

/// <summary>Closed final state of one placement build action.</summary>
[JsonConverter(typeof(StringEnumConverter))]
public enum PlacementBuildState {
    [EnumMember(Value = "drafted")] Drafted,
    [EnumMember(Value = "converted")] Converted,
    [EnumMember(Value = "kept")] Kept,
    [EnumMember(Value = "refused")] Refused
}

/// <summary>Machine-readable reason a placement build action was refused.</summary>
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

    /// <summary>A replacing call met a converted, unkept increment the designer edited (or one that cannot be proven
    /// unchanged): it deleted nothing, so the edits stand.</summary>
    [EnumMember(Value = "draft-edited")] DraftEdited
}

/// <summary>
///     Request to execute one placement build action (Solve, Convert, or Keep) through the single native owner.
///     <see cref="ExpectedGeneration" /> and <see cref="ExpectedDraftDigest" /> pin the draft the action acts on, for
///     every action, with or without an intent (<see cref="PlacementDraftRules.Pin" />). A build citing a rehearsal of
///     "convert the current draft" carries both from that rehearsal's record (<see cref="PlacementDraftIdentity" />).
/// </summary>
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

/// <summary>Live target recheck reading for one air terminal before any mutation opens.</summary>
public sealed record PlacementCheckedTerminal(
    long ElementId,
    string? UniqueId,
    bool Exists,
    bool HasHvacConnector,
    bool ConnectorConnected,
    bool SystemCompatible,
    string? Reason = null
);

/// <summary>Pre-mutation live target recheck proof for document, level, system, and terminals.</summary>
public sealed record PlacementTargetRecheck(
    bool Passed,
    string DocumentKey,
    bool DocumentMatched,
    bool LevelResolved,
    bool SystemResolved,
    IReadOnlyList<PlacementCheckedTerminal> CheckedTerminals,
    string? Reason = null
);

/// <summary>
///     Authoritative wire outcome of one placement build action, enforcing Settled Decision #1 invariants.
///     <see cref="Generation" /> is the draft the action left (a Solve or an automatic conversion with an intent makes a
///     new one); <see cref="CheckedGeneration" /> is the draft its pre-mutation checks read and pinned (null when none
///     stood, or no check ran). Generation-preserving actions leave the two equal; a replacing one may not.
/// </summary>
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
