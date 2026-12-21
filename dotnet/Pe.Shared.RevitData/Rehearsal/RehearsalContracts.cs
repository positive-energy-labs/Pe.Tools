using System.Runtime.Serialization;
using Newtonsoft.Json;
using Newtonsoft.Json.Converters;
using Pe.Shared.RevitData.Ducts;
using Pe.Shared.RevitData.Placement;
using Pe.Shared.RevitData.Space;

namespace Pe.Shared.RevitData.Rehearsal;

/// <summary>
///     Final state of one rehearsal run (ADR 0075).
///     Only <see cref="Confirmed" /> earns "checked in Revit"; uncertain restoration is always <see cref="Incident" />.
/// </summary>
[JsonConverter(typeof(StringEnumConverter))]
public enum RehearsalState {
    [EnumMember(Value = "confirmed")] Confirmed,
    [EnumMember(Value = "cancelled")] Cancelled,
    [EnumMember(Value = "refused")] Refused,
    [EnumMember(Value = "incident")] Incident
}

/// <summary>Closed vocabulary of typed rehearsal recipes.</summary>
[JsonConverter(typeof(StringEnumConverter))]
public enum RehearsalRecipeKind {
    [EnumMember(Value = "duct-heal")] DuctHeal,
    [EnumMember(Value = "duct-assign-fan")] DuctAssignFan,
    [EnumMember(Value = "placement-commit")] PlacementCommit
}

/// <summary>Design alternative binding for a rehearsal run (host-owned alternative id and revision).</summary>
public sealed record RehearsalAlternativeRef(string Id, int Revision);

/// <summary>One element or document state discrepancy detected after a rehearsal rollback.</summary>
public sealed record RehearsalResidue(
    long ElementId,
    string? UniqueId,
    string Kind,
    string Detail
);

/// <summary>
///     Restoration proof carried on every rehearsal outcome.
///     When <see cref="Opened" /> is false (refused or cancelled before opening any TransactionGroup),
///     <see cref="RollbackSucceeded" /> is null and <see cref="Confirmed" /> is false — no rollback happened.
///     When <see cref="Opened" /> is true, a rolled-back Stage B TransactionGroup advances Revit's SDK Revision
///     (+3/+4) with <see cref="Opaque" /> = true (J1 arms 3/4); <see cref="ChecksPerformed" /> names every
///     verification that actually ran, and any failure or discrepancy sets <see cref="Confirmed" /> = false
///     (<see cref="RehearsalState.Incident" />).
/// </summary>
public sealed record RehearsalRestoration(
    bool Opened,
    long RevisionBefore,
    long RevisionAfter,
    bool Opaque,
    bool? RollbackSucceeded,
    bool Confirmed,
    IReadOnlyList<RehearsalResidue> Residue,
    IReadOnlyList<string> ChecksPerformed
);

/// <summary>Typed Placement conversion recipe for <see cref="RehearsalRecipeKind.PlacementCommit" />.</summary>
public sealed record PlacementRehearsalRecipe(
    string Level,
    string? IntentJson = null,
    bool ConvertDraft = true
);

/// <summary>
///     Request to run one typed native rehearsal recipe through the single rehearsal owner.
///     <see cref="RecipeSha256" /> is optional verification input only: the native owner always computes the canonical
///     recipe hash and refuses a mismatch (<c>rehearsal.recipe-sha-mismatch</c>).
/// </summary>
public sealed record RehearsalRunRequest(
    RehearsalRecipeKind Kind,
    string? Run = null,
    string? RecipeSha256 = null,
    RehearsalAlternativeRef? Alternative = null,
    DuctHealRequest? DuctHeal = null,
    DuctAssignFanRequest? DuctAssignFan = null,
    PlacementRehearsalRecipe? Placement = null,
    int OptionCount = 1,
    SceneRequest? RegionCapture = null,
    IReadOnlyList<long>? SystemIds = null
);

/// <summary>Readings from inside the rollback group. Created IDs describe the rehearsal only.</summary>
public sealed record RehearsalOutcome(
    string Run,
    string RecipeSha256,
    RehearsalAlternativeRef? Alternative,
    string DocumentKey,
    DocumentOpenFence OpeningFence,
    RehearsalState State,
    RehearsalRestoration Restoration,
    IReadOnlyList<DuctSystem> Systems,
    SpaceStagingReceipt? Region,
    IReadOnlyList<string> CreatedUniqueIds,
    IReadOnlyList<long> CreatedElementIds,
    string? Reason = null,
    DuctHealResult? DuctHeal = null,
    DuctAssignFanResult? DuctAssignFan = null,
    string? PlacementReport = null,
    PlacementDraftIdentity? PlacementDraft = null
);
