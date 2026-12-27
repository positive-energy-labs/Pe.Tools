using System.ComponentModel;
using Pe.Shared.RevitData;

namespace Pe.Shared.RevitData.Families;

public sealed record LoadedFamilyCellSnapshot(
    long ParameterId,
    [property: System.ComponentModel.DataAnnotations.RegularExpression("^(instance|type)$")] string Scope,
    string? RawValue,
    bool IsReadOnly,
    bool HasValue,
    string? DisplayValue = null,
    MeasuredDisplayUnit? DisplayUnit = null,
    string? SpecTypeId = null,
    ParameterIdentity? Identity = null
);

[Description(
    "Canonical family/parameter record language shared by DocumentData collection, FamilyFoundry\n" +
    "capture, and the matrix wire. Serialization-clean: built on\n" +
    "ParameterDefinitionDescriptor and plain values.\n" +
    "ValuesPerType preserves null (no value) vs \"\" (empty string value) — renderers coerce, the wire\ndoes not.\n            ")]
public sealed record FamilyParameterSnapshot(
    ParameterDefinitionDescriptor Definition,
    LoadedFamilyParameterKind Kind,
    LoadedFamilyParameterPresence Scope,
    string StorageType,
    FormulaState FormulaState,
    string? Formula,
    IReadOnlyDictionary<string, string?> ValuesPerType,
    ExcludedParameterReason? ExcludedReason = null,
    MeasuredDisplayUnit? DisplayUnit = null,
    IReadOnlyDictionary<string, LoadedFamilyCellSnapshot>? CellsByTypeUniqueId = null
);

[Description(
    "Authored family-document truth extracted from a family's .rfa document (cached in\n" +
    "DocShadow, persisted by FamilySnapshotStore, returned by Prepare/Extract,\n" +
    "and accepted by Snapshots). Carries zero project-side\n" +
    "decoration (FamilySnapshotRecord owns project counts, schedule membership, and\n" +
    "project-resolved parameters). Naming the list AuthoredParameters also makes cross-assignment\n" +
    "with FamilySnapshotRecord a compile-time error in structurally typed TypeScript.\n            ")]
public sealed record AuthoredFamilySnapshot(
    long FamilyId,
    string FamilyUniqueId,
    string FamilyName,
    string? CategoryName,
    string? VersionGuid,
    IReadOnlyList<string> TypeNames,
    IReadOnlyList<FamilyParameterSnapshot> AuthoredParameters,
    IReadOnlyList<RevitDataIssue> Issues,
    bool IsPartial
);

[Description(
    "Project-enriched matrix reading output record produced by LoadedFamiliesMatrixCollector\n" +
    "and returned in Families. Distinct from\nAuthoredFamilySnapshot so matrix output cannot be fed back as authored input.\n            ")]
public sealed record FamilySnapshotRecord(
    long FamilyId,
    string FamilyUniqueId,
    string FamilyName,
    string? CategoryName,
    string? VersionGuid,
    IReadOnlyList<string> TypeNames,
    IReadOnlyList<FamilyParameterSnapshot> Parameters,
    IReadOnlyList<RevitDataIssue> Issues,
    bool IsPartial,
    int PlacedInstanceCount,
    IReadOnlyList<string>? ScheduleNames = null,
    IReadOnlyList<LoadedFamilyTypeEntry>? Types = null
);
[Description(
    "Open a loaded family from the active project in the family editor and activate it.\n" +
    "EditFamily documents have no path and cannot be activated directly, so the family is\n" +
    "saved to a new scratch .rfa and opened by path. A family that is already open is brought forward instead.")]
public sealed record FamilyOpenRequest(
    long? FamilyId = null,
    string? FamilyName = null
);

public sealed record FamilyOpenData(
    string FamilyName,
    string DocumentTitle,
    string? SavedPath,
    string Message
);

[Description("Caller retains this UUID before submission; reuse it to recover, never open twice.")]
public sealed record TemporaryFamilyAcquireRequest(string AcquisitionId, long FamilyId);

[Description("Unchanged is the automatic cleanup policy. Discard requires an explicit decision.")]
public sealed record TemporaryDocumentReleaseRequest(string AcquisitionId, string ReleaseId, TemporaryDocumentRef ExpectedFence, bool Discard = false);

public sealed record TemporaryDocumentStatusRequest(string AcquisitionId);
public sealed record TemporaryDocumentRef(string Key, DocumentOpenFence Fence);
public sealed record TemporaryDocumentData(string AcquisitionId, string Status, TemporaryDocumentRef? Document,
    string RecoveryId, string? Detail, string? RecordedStatus);
