using System.Runtime.Serialization;
using Newtonsoft.Json;
using Newtonsoft.Json.Converters;
using Pe.Shared.RevitData.Ducts;
using Pe.Shared.RevitData.Placement;
using Pe.Shared.RevitData.Space;

namespace Pe.Shared.RevitData.Rehearsal;

/// <summary>
///     Closed rehearsal execution vocabulary grounded in J1's measured rulings (ev/j1/rehearsal-findings.md).
///     J1 Stage A (SubTransaction + doc.Regenerate() as a rehearsal) is disqualified and has no member or API.
/// </summary>
[JsonConverter(typeof(StringEnumConverter))]
public enum RehearsalMethod {
    /// <summary>J1 Stage B: TransactionGroup + inner committed Transaction(s) + TransactionGroup.RollBack().</summary>
    [EnumMember(Value = "in-place")] InPlace,

    /// <summary>Warm detached Revit worker over a saved model copy (isolated process and memory).</summary>
    [EnumMember(Value = "detached-worker")] DetachedWorker
}

/// <summary>Document worksharing posture observed before opening any rehearsal transaction.</summary>
[JsonConverter(typeof(StringEnumConverter))]
public enum RehearsalWorksharingKind {
    [EnumMember(Value = "none")] None,
    [EnumMember(Value = "file-central")] FileCentral,
    [EnumMember(Value = "cloud")] Cloud
}

/// <summary>Decision of the pure portable rehearsal legality gate before any transaction opens.</summary>
[JsonConverter(typeof(StringEnumConverter))]
public enum RehearsalRouteKind {
    [EnumMember(Value = "in-place")] InPlace,
    [EnumMember(Value = "detached-worker")] DetachedWorker,
    [EnumMember(Value = "refused")] Refused
}

/// <summary>Machine-readable reason a rehearsal could not run in place (or was refused altogether).</summary>
[JsonConverter(typeof(StringEnumConverter))]
public enum RehearsalRouteReason {
    [EnumMember(Value = "none")] None,
    [EnumMember(Value = "invalid-option-count")] InvalidOptionCount,
    [EnumMember(Value = "read-only-document")] ReadOnlyDocument,
    [EnumMember(Value = "document-modifiable")] DocumentModifiable,
    [EnumMember(Value = "workshared-file-central")] WorksharedFileCentral,
    [EnumMember(Value = "cloud-worksharing-unproven")] CloudWorksharingUnproven,
    [EnumMember(Value = "multi-option-exploration")] MultiOptionExploration,
    [EnumMember(Value = "arbitrary-script-isolation")] ArbitraryScriptIsolation
}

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

/// <summary>Closed vocabulary of typed rehearsal recipes; arbitrary scripts require a detached worker.</summary>
[JsonConverter(typeof(StringEnumConverter))]
public enum RehearsalRecipeKind {
    [EnumMember(Value = "duct-heal")] DuctHeal,
    [EnumMember(Value = "duct-assign-fan")] DuctAssignFan,
    [EnumMember(Value = "placement-commit")] PlacementCommit,
    [EnumMember(Value = "script")] Script
}

/// <summary>Design alternative binding for a rehearsal run (host-owned alternative id and revision).</summary>
public sealed record RehearsalAlternativeRef(string Id, int Revision);

/// <summary>Canonical identity of one rehearsal run: (run uuid, recipeSha256, alternative, opening fence + revision before).</summary>
public sealed record RehearsalRunIdentity(
    string Run,
    string RecipeSha256,
    RehearsalAlternativeRef? Alternative,
    string DocumentKey,
    DocumentOpenFence OpeningFence,
    long RevisionBefore
);

/// <summary>
///     Pure portable inputs to <see cref="RehearsalLegalityGate.Decide" />, derived from the document and the closed
///     <see cref="RehearsalRecipeKind" /> before any Revit transaction opens. No caller-asserted mutation/script flags exist.
/// </summary>
public sealed record RehearsalFacts(
    RehearsalWorksharingKind Worksharing,
    RehearsalRecipeKind RecipeKind,
    int OptionCount = 1,
    bool WorkerAvailable = false,
    bool IsReadOnly = false,
    bool IsDocumentModifiable = false
);

/// <summary>Result of <see cref="RehearsalLegalityGate.Decide" /> before any transaction opens.</summary>
public sealed record RehearsalRoute(
    RehearsalRouteKind Kind,
    RehearsalMethod? Method,
    RehearsalRouteReason Reason,
    string? Detail = null
);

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
    IReadOnlyList<string> ChecksPerformed,
    string? Reason = null
);

/// <summary>
///     Data-only record of a rolled-back rehearsal epoch for one opening.
///     Conservative rollback cache invalidation stays unchanged per MAP ("Preserve conservative rollback invalidation
///     until proven safe to narrow"; J1 arms 3/4).
/// </summary>
public sealed record RehearsalEpoch(
    string Run,
    string DocumentKey,
    DocumentOpenFence OpeningFence,
    long RevisionBefore,
    long RevisionAfter,
    bool Opaque,
    DateTime ObservedAtUtc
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

/// <summary>
///     Wire outcome of one rehearsal run. Authoritative C# DTO projected to TypeScript for host storage and trial isolation.
///     <see cref="Method" /> is null whenever no rehearsal ran (e.g. refused before opening any transaction).
///     <see cref="Region" /> holds the evidence-only Space staging receipt captured inside the group before rollback;
///     the host stamps it <c>origin: rehearsal</c> and excludes it from every observed lookup.
///     <see cref="CreatedUniqueIds" /> lists trial-created UniqueIds so host write admission refuses them (<c>rehearsal.not-reality</c>);
///     <see cref="CreatedElementIds" /> lists the same elements' ElementIds, so the host re-spells a created ElementId from
///     what Revit observed rather than inferring it from a UniqueId's spelling.
///     <see cref="PlacementDraft" /> is the draft a placement-commit recipe that converts the current draft found before
///     it ran (null for every other recipe): a build citing the run is pinned to exactly that generation and content.
/// </summary>
public sealed record RehearsalOutcome(
    string Run,
    string RecipeSha256,
    RehearsalAlternativeRef? Alternative,
    string DocumentKey,
    DocumentOpenFence OpeningFence,
    RehearsalMethod? Method,
    RehearsalState State,
    RehearsalRoute Route,
    RehearsalRestoration Restoration,
    IReadOnlyList<DuctSystem> Systems,
    SpaceStagingReceipt? Region,
    IReadOnlyList<string> CreatedUniqueIds,
    IReadOnlyList<long> CreatedElementIds,
    RehearsalEpoch? Epoch = null,
    string? Reason = null,
    DuctHealResult? DuctHeal = null,
    DuctAssignFanResult? DuctAssignFan = null,
    string? PlacementReport = null,
    PlacementDraftIdentity? PlacementDraft = null
);
