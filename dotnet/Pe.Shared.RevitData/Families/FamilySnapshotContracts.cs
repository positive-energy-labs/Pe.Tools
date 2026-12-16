using Pe.Shared.RevitData;

namespace Pe.Shared.RevitData.Families;

/// <summary>
///     Canonical family/parameter record language shared by DocumentData collection, FamilyFoundry
///     capture, and the matrix wire. Serialization-clean: built on
///     <see cref="ParameterDefinitionDescriptor" /> and plain values.
///     ValuesPerType preserves null (no value) vs "" (empty string value) — renderers coerce, the wire
///     does not.
/// </summary>
public sealed record FamilyParameterSnapshot(
    ParameterDefinitionDescriptor Definition,
    LoadedFamilyParameterKind Kind,
    LoadedFamilyParameterPresence Scope,
    string StorageType,
    FormulaState FormulaState,
    string? Formula,
    // TypeName -> value string. null = no value; "" = empty string value (String params). Preserved as-is.
    IReadOnlyDictionary<string, string?> ValuesPerType,
    ExcludedParameterReason? ExcludedReason = null,
    /// <summary>
    ///     That this parameter measures something, and the unit the READING'S OWN DOCUMENT renders it
    ///     in, so a human surface can stage a bare number with it. Null for anything unmeasurable.
    /// </summary>
    MeasuredDisplayUnit? DisplayUnit = null
);

/// <summary>
///     Authored family-document truth extracted from a family's <c>.rfa</c> document (cached in
///     <c>DocShadow</c>, persisted by <c>FamilySnapshotStore</c>, returned by <c>Prepare</c>/<c>Extract</c>,
///     and accepted by <see cref="LoadedFamiliesMatrixRequest.Snapshots" />). Carries zero project-side
///     decoration (<see cref="FamilySnapshotRecord" /> owns project counts, schedule membership, and
///     project-resolved parameters). Naming the list <c>AuthoredParameters</c> also makes cross-assignment
///     with <see cref="FamilySnapshotRecord" /> a compile-time error in structurally typed TypeScript.
/// </summary>
public sealed record AuthoredFamilySnapshot(
    long FamilyId,
    string FamilyUniqueId,
    string FamilyName,
    string? CategoryName,
    // Element.VersionGuid, stamped only at save/sync boundaries (persistent-cache key; never an in-session freshness check).
    string? VersionGuid,
    IReadOnlyList<string> TypeNames,
    IReadOnlyList<FamilyParameterSnapshot> AuthoredParameters,
    IReadOnlyList<RevitDataIssue> Issues,
    bool IsPartial
);

/// <summary>
///     Project-enriched matrix reading output record produced by <c>LoadedFamiliesMatrixCollector</c>
///     and returned in <see cref="LoadedFamiliesMatrixData.Families" />. Distinct from
///     <see cref="AuthoredFamilySnapshot" /> so matrix output cannot be fed back as authored input.
/// </summary>
public sealed record FamilySnapshotRecord(
    long FamilyId,
    string FamilyUniqueId,
    string FamilyName,
    string? CategoryName,
    // Element.VersionGuid, stamped only at save/sync boundaries (persistent-cache key; never an in-session freshness check).
    string? VersionGuid,
    IReadOnlyList<string> TypeNames,
    IReadOnlyList<FamilyParameterSnapshot> Parameters,
    IReadOnlyList<RevitDataIssue> Issues,
    bool IsPartial,
    int PlacedInstanceCount,
    IReadOnlyList<string>? ScheduleNames = null
);
/// <summary>
///     Open a loaded family from the active project in the family editor and activate it.
///     EditFamily documents have no path and cannot be activated directly, so the family is
///     saved to a scratch .rfa and reopened by path (the proven activation workaround).
/// </summary>
public sealed record FamilyOpenRequest(
    long? FamilyId = null,
    string? FamilyName = null
);

public sealed record FamilyOpenData(
    string FamilyName,
    string DocumentTitle,
    string? SavedPath
);

/// <summary>Caller retains this UUID before submission; reuse it to recover, never open twice.</summary>
public sealed record TemporaryFamilyAcquireRequest(string AcquisitionId, long FamilyId);

/// <summary>Unchanged is the automatic cleanup policy. Discard requires an explicit decision.</summary>
public sealed record TemporaryDocumentReleaseRequest(string AcquisitionId, string ReleaseId, TemporaryDocumentRef ExpectedFence, bool Discard = false);

public sealed record TemporaryDocumentStatusRequest(string AcquisitionId);
public sealed record TemporaryDocumentRef(string Key, DocumentOpenFence Fence);
public sealed record TemporaryDocumentData(string AcquisitionId, string Status, TemporaryDocumentRef? Document,
    string RecoveryId, string? Detail, string? RecordedStatus);
