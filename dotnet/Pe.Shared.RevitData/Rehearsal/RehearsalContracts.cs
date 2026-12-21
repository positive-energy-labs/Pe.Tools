using System.ComponentModel;
using System.Runtime.Serialization;
using Newtonsoft.Json;
using Newtonsoft.Json.Converters;
using Pe.Shared.RevitData.Ducts;
using Pe.Shared.RevitData.Placement;
using Pe.Shared.RevitData.Space;

namespace Pe.Shared.RevitData.Rehearsal;

[Description(
    "Closed rehearsal execution vocabulary grounded in J1's measured rulings (ev/j1/rehearsal-findings.md).\n" +
    "J1 Stage A (SubTransaction + doc.Regenerate() as a rehearsal) is disqualified and has no member or API.\n            ")]
[JsonConverter(typeof(StringEnumConverter))]
public enum RehearsalMethod {
    [EnumMember(Value = "in-place")] InPlace,

    [EnumMember(Value = "detached-worker")] DetachedWorker
}

[JsonConverter(typeof(StringEnumConverter))]
public enum RehearsalWorksharingKind {
    [EnumMember(Value = "none")] None,
    [EnumMember(Value = "file-central")] FileCentral,
    [EnumMember(Value = "cloud")] Cloud
}

[Description("Decision of the pure portable rehearsal legality gate before any transaction opens.")]
[JsonConverter(typeof(StringEnumConverter))]
public enum RehearsalRouteKind {
    [EnumMember(Value = "in-place")] InPlace,
    [EnumMember(Value = "detached-worker")] DetachedWorker,
    [EnumMember(Value = "refused")] Refused
}

[Description("Machine-readable reason a rehearsal could not run in place (or was refused altogether).")]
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

[Description("Final state of one rehearsal run (ADR 0075).\nOnly Confirmed earns \"checked in Revit\"; uncertain restoration is always Incident.\n            ")]
[JsonConverter(typeof(StringEnumConverter))]
public enum RehearsalState {
    [EnumMember(Value = "confirmed")] Confirmed,
    [EnumMember(Value = "cancelled")] Cancelled,
    [EnumMember(Value = "refused")] Refused,
    [EnumMember(Value = "incident")] Incident
}

[Description("Closed vocabulary of typed rehearsal recipes; arbitrary scripts require a detached worker.")]
[JsonConverter(typeof(StringEnumConverter))]
public enum RehearsalRecipeKind {
    [EnumMember(Value = "duct-heal")] DuctHeal,
    [EnumMember(Value = "duct-assign-fan")] DuctAssignFan,
    [EnumMember(Value = "placement-commit")] PlacementCommit,
    [EnumMember(Value = "script")] Script
}

[Description("Design alternative binding for a rehearsal run (host-owned alternative id and revision).")]
public sealed record RehearsalAlternativeRef(string Id, int Revision);

public sealed record RehearsalRunIdentity(
    string Run,
    string RecipeSha256,
    RehearsalAlternativeRef? Alternative,
    string DocumentKey,
    DocumentOpenFence OpeningFence,
    long RevisionBefore
);

public sealed record RehearsalFacts(
    RehearsalWorksharingKind Worksharing,
    RehearsalRecipeKind RecipeKind,
    int OptionCount = 1,
    bool WorkerAvailable = false,
    bool IsReadOnly = false,
    bool IsDocumentModifiable = false
);

[Description("Result of Decide before any transaction opens.")]
public sealed record RehearsalRoute(
    RehearsalRouteKind Kind,
    RehearsalMethod? Method,
    RehearsalRouteReason Reason,
    string? Detail = null
);

[Description("One element or document state discrepancy detected after a rehearsal rollback.")]
public sealed record RehearsalResidue(
    long ElementId,
    string? UniqueId,
    string Kind,
    string Detail
);

[Description(
    "Restoration proof carried on every rehearsal outcome.\n" +
    "When Opened is false (refused or cancelled before opening any TransactionGroup),\n" +
    "RollbackSucceeded is null and Confirmed is false — no rollback happened.\n" +
    "When Opened is true, a rolled-back Stage B TransactionGroup advances Revit's SDK Revision\n" +
    "(+3/+4) with Opaque = true (J1 arms 3/4); ChecksPerformed names every\n" +
    "verification that actually ran, and any failure or discrepancy sets Confirmed = false\n(Incident).\n            ")]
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

[Description(
    "Data-only record of a rolled-back rehearsal epoch for one opening.\n" +
    "Conservative rollback cache invalidation stays unchanged per MAP (\"Preserve conservative rollback invalidation\n" +
    "until proven safe to narrow\"; J1 arms 3/4).\n            ")]
public sealed record RehearsalEpoch(
    string Run,
    string DocumentKey,
    DocumentOpenFence OpeningFence,
    long RevisionBefore,
    long RevisionAfter,
    bool Opaque,
    DateTime ObservedAtUtc
);

[Description("Typed Placement conversion recipe for PlacementCommit.")]
public sealed record PlacementRehearsalRecipe(
    string Level,
    string? IntentJson = null,
    bool ConvertDraft = true
);

[Description(
    "Request to run one typed native rehearsal recipe through the single rehearsal owner.\n" +
    "RecipeSha256 is optional verification input only: the native owner always computes the canonical\n" +
    "recipe hash and refuses a mismatch (rehearsal.recipe-sha-mismatch).\n            ")]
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

[Description(
    "Wire outcome of one rehearsal run. Authoritative C# DTO projected to TypeScript for host storage and trial isolation.\n" +
    "Method is null whenever no rehearsal ran (e.g. refused before opening any transaction).\n" +
    "Region holds the evidence-only Space staging receipt captured inside the group before rollback;\n" +
    "the host stamps it origin: rehearsal and excludes it from every observed lookup.\n" +
    "CreatedUniqueIds lists trial-created UniqueIds so host write admission refuses them (rehearsal.not-reality);\n" +
    "CreatedElementIds lists the same elements' ElementIds, so the host re-spells a created ElementId from\n" +
    "what Revit observed rather than inferring it from a UniqueId's spelling.\n" +
    "PlacementDraft is the draft a placement-commit recipe that converts the current draft found before\n" +
    "it ran (null for every other recipe): a build citing the run is pinned to exactly that generation and content.\n            ")]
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
