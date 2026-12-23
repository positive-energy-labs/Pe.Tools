using System.ComponentModel;
using System.Runtime.Serialization;
using Newtonsoft.Json;
using Newtonsoft.Json.Converters;
using Pe.Shared.RevitData.Ducts;
using Pe.Shared.RevitData.Placement;
using Pe.Shared.RevitData.Space;

namespace Pe.Shared.RevitData.Rehearsal;

[Description("Only confirmed means checked in Revit. Uncertain restoration is an incident.")]
[JsonConverter(typeof(StringEnumConverter))]
public enum RehearsalState {
    [EnumMember(Value = "confirmed")] Confirmed,
    [EnumMember(Value = "cancelled")] Cancelled,
    [EnumMember(Value = "refused")] Refused,
    [EnumMember(Value = "incident")] Incident
}

[Description("Supported typed rehearsal recipes.")]
[JsonConverter(typeof(StringEnumConverter))]
public enum RehearsalRecipeKind {
    [EnumMember(Value = "duct-heal")] DuctHeal,
    [EnumMember(Value = "duct-assign-fan")] DuctAssignFan,
    [EnumMember(Value = "placement-commit")] PlacementCommit
}

[Description("Host-owned design alternative ID and revision bound to the rehearsal.")]
public sealed record RehearsalAlternativeRef(string Id, int Revision);

[Description("One element or document state discrepancy detected after a rehearsal rollback.")]
public sealed record RehearsalResidue(
    long ElementId,
    string? UniqueId,
    string Kind,
    string Detail
);

[Description("Restoration evidence. If no group opened, RollbackSucceeded is null and Confirmed is false. ChecksPerformed lists the checks that ran.")]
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

[Description("Placement conversion inputs for the placement-commit recipe.")]
public sealed record PlacementRehearsalRecipe(
    string Level,
    string? IntentJson = null,
    bool ConvertDraft = true
);

[Description("Rehearse one typed recipe on a writable, non-workshared document. Revit computes the recipe hash and refuses a mismatch with the optional RecipeSha256.")]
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

[Description("Readings from inside the rollback group. Created IDs describe the rehearsal only. PlacementDraft identifies the input draft when converting a staged placement.")]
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
