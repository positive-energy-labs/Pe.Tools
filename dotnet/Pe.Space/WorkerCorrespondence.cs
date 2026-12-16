using System.Security.Cryptography;
using System.Text;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Space;

namespace Pe.Space;

/// <summary>
///     Pure, Revit-free correspondence gate between a primary opening and an auxiliary saved-file worker opening.
///     Any refusal, version drift, link mismatch, or intersecting primary edit becomes a dated gap.
/// </summary>
public static class WorkerCorrespondence {
    private const double TransformTolerance = 1e-9;

    /// <summary>Canonical lowercase SHA-256 over sorted (linkUniqueId, uniqueId, versionGuid) tuples.</summary>
    public static string ComputeElementsFingerprint(IEnumerable<ScopedElementVersion> elements) {
        var lines = elements
            .OrderBy(e => e.LinkUniqueId ?? "", StringComparer.Ordinal)
            .ThenBy(e => e.UniqueId, StringComparer.Ordinal)
            .ThenBy(e => e.VersionGuid, StringComparer.Ordinal)
            .Select(e => $"{e.LinkUniqueId ?? ""}\t{e.UniqueId}\t{e.VersionGuid}");
        var payload = Encoding.UTF8.GetBytes(string.Join("\n", lines));
        using var sha = SHA256.Create();
        var hash = sha.ComputeHash(payload);
        return BitConverter.ToString(hash).Replace("-", "").ToLowerInvariant();
    }

    public static WorkerCorrespondenceResult Verify(
        AcquisitionFingerprintRecord primary,
        AcquisitionFingerprintRecord worker,
        bool primaryChangedSinceCopy = false,
        string? primaryChangeReason = null,
        DateTime? evaluatedAtUtc = null
    ) {
        var now = (evaluatedAtUtc ?? DateTime.UtcNow).ToUniversalTime();
        WorkerCorrespondenceResult Gap(WorkerCorrespondenceGapKind kind, string reason, IReadOnlyList<string>? links = null) =>
            new(WorkerCorrespondenceStatus.Gap, kind, reason, now, primary.Basis, worker.Basis, links ?? []);

        if (primary.Refusal is { } refusal) {
            var kind = refusal.Reason switch {
                WorkerRefusalReason.UnsavedChanges => WorkerCorrespondenceGapKind.PrimaryRefusedUnsaved,
                WorkerRefusalReason.CloudModel => WorkerCorrespondenceGapKind.PrimaryRefusedCloud,
                _ => WorkerCorrespondenceGapKind.PrimaryRefusedNoSavedFile
            };
            return Gap(kind, refusal.Message);
        }

        if (!HasValidBasis(worker.Basis))
            return Gap(WorkerCorrespondenceGapKind.WorkerBasisMissing, "Worker observation is missing a valid SDK basis.");

        if (primaryChangedSinceCopy)
            return Gap(WorkerCorrespondenceGapKind.PrimaryChangedSinceCopy,
                primaryChangeReason ?? "Primary document changed after the worker copy was taken.");

        if (string.IsNullOrWhiteSpace(primary.DocumentVersionGuid)
            || string.IsNullOrWhiteSpace(worker.DocumentVersionGuid)
            || !string.Equals(primary.DocumentVersionGuid, worker.DocumentVersionGuid, StringComparison.Ordinal)) {
            return Gap(WorkerCorrespondenceGapKind.DocumentVersionMismatch,
                $"Document VersionGuid mismatch: primary='{primary.DocumentVersionGuid ?? "<none>"}', worker='{worker.DocumentVersionGuid ?? "<none>"}'.");
        }

        if (!string.Equals(primary.OpenWorksets, worker.OpenWorksets, StringComparison.Ordinal)) {
            return Gap(WorkerCorrespondenceGapKind.WorksetMismatch,
                $"Open worksets mismatch: primary='{primary.OpenWorksets}', worker='{worker.OpenWorksets}'.");
        }

        if (primary.ElementCount != worker.ElementCount
            || !string.Equals(primary.ElementsFingerprintSha256, worker.ElementsFingerprintSha256, StringComparison.Ordinal)) {
            return Gap(WorkerCorrespondenceGapKind.ElementFingerprintMismatch,
                $"Scoped element VersionGuid fingerprint mismatch (primary count={primary.ElementCount}, worker count={worker.ElementCount}).");
        }

        var linkGap = VerifyLinks(primary.Links, worker.Links, Gap);
        if (linkGap is not null) return linkGap;

        return new WorkerCorrespondenceResult(
            WorkerCorrespondenceStatus.Match,
            null,
            null,
            now,
            primary.Basis,
            worker.Basis,
            []);
    }

    private static WorkerCorrespondenceResult? VerifyLinks(
        IReadOnlyList<LinkInstanceFingerprint> primaryLinks,
        IReadOnlyList<LinkInstanceFingerprint> workerLinks,
        Func<WorkerCorrespondenceGapKind, string, IReadOnlyList<string>?, WorkerCorrespondenceResult> gap
    ) {
        var primaryById = new Dictionary<string, LinkInstanceFingerprint>(StringComparer.Ordinal);
        foreach (var link in primaryLinks) {
            if (string.IsNullOrWhiteSpace(link.LinkUniqueId) || primaryById.ContainsKey(link.LinkUniqueId))
                return gap(WorkerCorrespondenceGapKind.LinkSetMismatch, "Primary contains a missing or duplicate link UniqueId.", [link.LinkUniqueId ?? ""]);
            primaryById.Add(link.LinkUniqueId, link);
        }
        var workerById = new Dictionary<string, LinkInstanceFingerprint>(StringComparer.Ordinal);
        foreach (var link in workerLinks) {
            if (string.IsNullOrWhiteSpace(link.LinkUniqueId) || workerById.ContainsKey(link.LinkUniqueId))
                return gap(WorkerCorrespondenceGapKind.LinkSetMismatch, "Worker contains a missing or duplicate link UniqueId.", [link.LinkUniqueId ?? ""]);
            workerById.Add(link.LinkUniqueId, link);
        }

        var missingOrExtra = primaryById.Keys.Except(workerById.Keys, StringComparer.Ordinal)
            .Concat(workerById.Keys.Except(primaryById.Keys, StringComparer.Ordinal))
            .OrderBy(id => id, StringComparer.Ordinal)
            .ToArray();
        if (missingOrExtra.Length > 0)
            return gap(WorkerCorrespondenceGapKind.LinkSetMismatch,
                $"Link placement set differs between primary and worker ({missingOrExtra.Length} mismatched).", missingOrExtra);

        foreach (var linkId in primaryById.Keys.OrderBy(id => id, StringComparer.Ordinal)) {
            var p = primaryById[linkId];
            var w = workerById[linkId];
            if (p.State != w.State)
                return gap(WorkerCorrespondenceGapKind.LinkStateMismatch,
                    $"Link '{linkId}' state mismatch: primary={p.State}, worker={w.State}.", [linkId]);

            if (!SameTransform(p.ToHost, w.ToHost))
                return gap(WorkerCorrespondenceGapKind.LinkTransformMismatch,
                    $"Link '{linkId}' transform mismatch between primary and worker.", [linkId]);

            if (p.State == SceneSourceState.Loaded) {
                if (string.IsNullOrWhiteSpace(p.LinkDocumentVersionGuid)
                    || string.IsNullOrWhiteSpace(w.LinkDocumentVersionGuid)
                    || !string.Equals(p.LinkDocumentVersionGuid, w.LinkDocumentVersionGuid, StringComparison.Ordinal)) {
                    return gap(WorkerCorrespondenceGapKind.LinkDocumentVersionMismatch,
                        $"Link '{linkId}' document VersionGuid mismatch: primary='{p.LinkDocumentVersionGuid ?? "<none>"}', worker='{w.LinkDocumentVersionGuid ?? "<none>"}'.",
                        [linkId]);
                }

                if (!string.Equals(p.OpenWorksets, w.OpenWorksets, StringComparison.Ordinal)) {
                    return gap(WorkerCorrespondenceGapKind.LinkWorksetMismatch,
                        $"Link '{linkId}' open worksets mismatch: primary='{p.OpenWorksets}', worker='{w.OpenWorksets}'.",
                        [linkId]);
                }

                if ((p.ElementsFingerprintSha256 is not null || w.ElementsFingerprintSha256 is not null)
                    && !string.Equals(p.ElementsFingerprintSha256, w.ElementsFingerprintSha256, StringComparison.Ordinal)) {
                    return gap(WorkerCorrespondenceGapKind.LinkElementFingerprintMismatch,
                        $"Link '{linkId}' element fingerprint mismatch between primary and worker.", [linkId]);
                }
            }
        }

        return null;
    }

    private static bool HasValidBasis(DocumentBasisRef? basis) =>
        basis is { Fence: { } fence }
        && !string.IsNullOrWhiteSpace(basis.Key)
        && !string.IsNullOrWhiteSpace(basis.Source)
        && !string.IsNullOrWhiteSpace(fence.IncarnationId)
        && !string.IsNullOrWhiteSpace(fence.OpenId)
        && basis.Revision >= 0;

    private static bool SameTransform(IReadOnlyList<double> a, IReadOnlyList<double> b) {
        if (a is not { Count: 16 } || b is not { Count: 16 }) return false;
        for (var i = 0; i < 16; i++) {
            if (double.IsNaN(a[i]) || double.IsInfinity(a[i]) || double.IsNaN(b[i]) || double.IsInfinity(b[i]))
                return false;
            if (Math.Abs(a[i] - b[i]) > TransformTolerance) return false;
        }
        return true;
    }
}
