using System.Runtime.Serialization;

namespace Pe.Shared.RevitData.Space;

/// <summary>Why a primary document cannot delegate acquisition to a saved-file background worker.</summary>
public enum WorkerRefusalReason {
    [EnumMember(Value = "unsaved-changes")] UnsavedChanges,
    [EnumMember(Value = "cloud-model")] CloudModel,
    [EnumMember(Value = "no-saved-file")] NoSavedFile
}

/// <summary>Structured refusal from the single saved-file worker eligibility rule shared by Families and Space.</summary>
public sealed record SavedFileWorkerRefusal(WorkerRefusalReason Reason, string Message);

/// <summary>
///     Single owner of saved-file worker eligibility (reused by <c>LoadedFamiliesRead</c> and <c>AcquisitionFingerprint</c>).
///     A worker opens a copy of the saved file: it cannot see unsaved memory, and cloud models are refused until
///     a detached cloud open is proven (OQ-3).
/// </summary>
public static class SavedFileWorkerEligibility {
    public static SavedFileWorkerRefusal? Check(bool isModified, bool isModelInCloud, string? pathName, bool fileExists) {
        if (isModified)
            return new SavedFileWorkerRefusal(WorkerRefusalReason.UnsavedChanges, "Reading unsaved changes in this instance.");
        if (isModelInCloud)
            return new SavedFileWorkerRefusal(WorkerRefusalReason.CloudModel, "Reading the open cloud model in this instance.");
        if (string.IsNullOrEmpty(pathName) || !fileExists)
            return new SavedFileWorkerRefusal(WorkerRefusalReason.NoSavedFile, "The document has no saved file to copy.");
        return null;
    }
}

/// <summary>One element's scoped version stamp inside an acquisition fingerprint.</summary>
public sealed record ScopedElementVersion(string? LinkUniqueId, string UniqueId, string VersionGuid);

/// <summary>Per-link-instance fingerprint recorded on both primary and worker openings.</summary>
public sealed record LinkInstanceFingerprint(
    string LinkUniqueId,
    SceneSourceState State,
    string? LinkDocumentVersionGuid,
    IReadOnlyList<double> ToHost,
    string OpenWorksets,
    string? ElementsFingerprintSha256 = null
);

/// <summary>
///     Scoped VersionGuid fingerprint for one opening (primary or worker).
///     Always carries that opening's own SDK <see cref="Basis" />; a detached worker copy has its own Key and Source.
/// </summary>
public sealed record AcquisitionFingerprintRecord(
    DocumentBasisRef Basis,
    string? DocumentVersionGuid,
    string ElementsFingerprintSha256,
    int ElementCount,
    IReadOnlyList<LinkInstanceFingerprint> Links,
    string OpenWorksets,
    string? CopyPath = null,
    SavedFileWorkerRefusal? Refusal = null
);

public enum WorkerCorrespondenceStatus {
    [EnumMember(Value = "match")] Match,
    [EnumMember(Value = "gap")] Gap
}

public enum WorkerCorrespondenceGapKind {
    [EnumMember(Value = "primary-refused-unsaved")] PrimaryRefusedUnsaved,
    [EnumMember(Value = "primary-refused-cloud")] PrimaryRefusedCloud,
    [EnumMember(Value = "primary-refused-no-saved-file")] PrimaryRefusedNoSavedFile,
    [EnumMember(Value = "worker-basis-missing")] WorkerBasisMissing,
    [EnumMember(Value = "document-version-mismatch")] DocumentVersionMismatch,
    [EnumMember(Value = "element-fingerprint-mismatch")] ElementFingerprintMismatch,
    [EnumMember(Value = "workset-mismatch")] WorksetMismatch,
    [EnumMember(Value = "link-set-mismatch")] LinkSetMismatch,
    [EnumMember(Value = "link-state-mismatch")] LinkStateMismatch,
    [EnumMember(Value = "link-document-version-mismatch")] LinkDocumentVersionMismatch,
    [EnumMember(Value = "link-transform-mismatch")] LinkTransformMismatch,
    [EnumMember(Value = "link-workset-mismatch")] LinkWorksetMismatch,
    [EnumMember(Value = "link-element-fingerprint-mismatch")] LinkElementFingerprintMismatch,
    [EnumMember(Value = "primary-changed-since-copy")] PrimaryChangedSinceCopy
}

/// <summary>
///     Result of verifying a worker opening against a primary opening at copy time plus primary change checks.
///     Any mismatch yields a dated <see cref="WorkerCorrespondenceStatus.Gap" />, never a silent pass.
/// </summary>
public sealed record WorkerCorrespondenceResult(
    WorkerCorrespondenceStatus Status,
    WorkerCorrespondenceGapKind? GapKind,
    string? Reason,
    DateTime EvaluatedAtUtc,
    DocumentBasisRef PrimaryBasis,
    DocumentBasisRef WorkerBasis,
    IReadOnlyList<string> MismatchedLinkUniqueIds
) {
    public bool IsMatch => this.Status == WorkerCorrespondenceStatus.Match;
}
