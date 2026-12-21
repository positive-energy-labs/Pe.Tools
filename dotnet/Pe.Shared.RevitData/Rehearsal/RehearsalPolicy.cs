using System.Security.Cryptography;
using System.Text;
using Newtonsoft.Json;
using Newtonsoft.Json.Converters;
using Newtonsoft.Json.Serialization;

namespace Pe.Shared.RevitData.Rehearsal;

public static class RehearsalLegalityGate {
    public static RehearsalFacts FactsForRecipe(
        RehearsalRecipeKind recipeKind,
        RehearsalWorksharingKind worksharing,
        int optionCount = 1,
        bool workerAvailable = false,
        bool isReadOnly = false,
        bool isDocumentModifiable = false
    ) => new(
        Worksharing: worksharing,
        RecipeKind: recipeKind,
        OptionCount: optionCount,
        WorkerAvailable: workerAvailable,
        IsReadOnly: isReadOnly,
        IsDocumentModifiable: isDocumentModifiable);

    public static RehearsalRoute Decide(RehearsalFacts facts) {
        if (facts.OptionCount < 1)
            return Refused(
                RehearsalRouteReason.InvalidOptionCount,
                $"Rehearsal optionCount must be at least 1 (got {facts.OptionCount}).");

        if (facts.RecipeKind == RehearsalRecipeKind.Script)
            return RouteAwayFromInPlace(
                facts.WorkerAvailable,
                RehearsalRouteReason.ArbitraryScriptIsolation,
                "Arbitrary scripts are never isolated by in-place rollback (external effects and uncooperative loops require a detached worker).");

        if (facts.OptionCount > 1)
            return RouteAwayFromInPlace(
                facts.WorkerAvailable,
                RehearsalRouteReason.MultiOptionExploration,
                $"Multi-option rehearsal ({facts.OptionCount} options) invalidates Space caches on every rollback and requires a detached worker.");

        if (facts.Worksharing == RehearsalWorksharingKind.Cloud)
            return RouteAwayFromInPlace(
                facts.WorkerAvailable,
                RehearsalRouteReason.CloudWorksharingUnproven,
                "In-place rehearsal on cloud-workshared documents is unproven and refused to prevent silent element borrowing.");

        if (facts.Worksharing == RehearsalWorksharingKind.FileCentral)
            return RouteAwayFromInPlace(
                facts.WorkerAvailable,
                RehearsalRouteReason.WorksharedFileCentral,
                "In-place rehearsal on a workshared document can permanently borrow elements even after rollback (J1 arm 2) and requires a detached worker.");

        if (facts.IsReadOnly)
            return RouteAwayFromInPlace(
                facts.WorkerAvailable,
                RehearsalRouteReason.ReadOnlyDocument,
                "In-place rehearsal requires a writable document.");

        if (facts.IsDocumentModifiable)
            return Refused(
                RehearsalRouteReason.DocumentModifiable,
                "Cannot open an in-place rehearsal TransactionGroup while another transaction is already open on the document.");

        return new RehearsalRoute(
            RehearsalRouteKind.InPlace,
            RehearsalMethod.InPlace,
            RehearsalRouteReason.None,
            null);
    }

    private static RehearsalRoute RouteAwayFromInPlace(
        bool workerAvailable,
        RehearsalRouteReason reason,
        string detail
    ) => workerAvailable
        ? new RehearsalRoute(RehearsalRouteKind.DetachedWorker, RehearsalMethod.DetachedWorker, reason, detail)
        : Refused(reason, detail + " No detached worker is available; nothing was opened.");

    private static RehearsalRoute Refused(RehearsalRouteReason reason, string detail) =>
        new(RehearsalRouteKind.Refused, null, reason, detail);
}

public static class RehearsalRestorationEvaluator {
    public static readonly IReadOnlyList<string> UnopenedChecks = ["not-opened"];

    public static RehearsalRestoration Unopened(long revision) =>
        new(
            Opened: false,
            RevisionBefore: revision,
            RevisionAfter: revision,
            Opaque: false,
            RollbackSucceeded: null,
            Confirmed: false,
            Residue: Array.Empty<RehearsalResidue>(),
            ChecksPerformed: UnopenedChecks,
            Reason: null);

    public static IReadOnlyList<RehearsalResidue> CompareModifiedDigests(
        IReadOnlyCollection<long> modifiedExistingIds,
        IReadOnlyDictionary<long, ElementVersionRow?> beforeRows,
        IReadOnlyDictionary<long, ElementVersionRow?> afterRows,
        IReadOnlyDictionary<long, string?>? beforeParamDigests = null,
        IReadOnlyDictionary<long, string?>? afterParamDigests = null
    ) {
        var residue = new List<RehearsalResidue>();
        foreach (var id in modifiedExistingIds.Distinct().OrderBy(x => x)) {
            if (!beforeRows.TryGetValue(id, out var before) || before is null) {
                residue.Add(new RehearsalResidue(id, null, "digest-uncomputable",
                    $"Pre-rehearsal geometry digest for modified element {id} could not be computed."));
                continue;
            }
            if (!afterRows.TryGetValue(id, out var after) || after is null) {
                residue.Add(new RehearsalResidue(id, before.UniqueId, "digest-uncomputable",
                    $"Post-rollback geometry digest for modified element {id} could not be computed (missing or unreadable)."));
                continue;
            }

            var beforeDigest = ElementVersionDigests.RowContentId(before);
            var afterDigest = ElementVersionDigests.RowContentId(after);
            if (!string.Equals(beforeDigest, afterDigest, StringComparison.Ordinal)) {
                residue.Add(new RehearsalResidue(id, after.UniqueId, "digest-mismatch",
                    $"Modified element {id} geometry digest (identity, version, category, bounding box) changed across rollback ({Prefix(beforeDigest)} -> {Prefix(afterDigest)})."));
                continue;
            }

            if (beforeParamDigests is not null && beforeParamDigests.TryGetValue(id, out var beforeParam)) {
                if (beforeParam is null) {
                    residue.Add(new RehearsalResidue(id, after.UniqueId, "digest-uncomputable",
                        $"Pre-rehearsal parameter digest for tracked element {id} could not be computed."));
                    continue;
                }
                if (afterParamDigests is null || !afterParamDigests.TryGetValue(id, out var afterParam) || afterParam is null) {
                    residue.Add(new RehearsalResidue(id, after.UniqueId, "digest-uncomputable",
                        $"Post-rollback parameter digest for tracked element {id} could not be computed."));
                    continue;
                }
                if (!string.Equals(beforeParam, afterParam, StringComparison.Ordinal)) {
                    residue.Add(new RehearsalResidue(id, after.UniqueId, "digest-mismatch",
                        $"Tracked element {id} parameter digest changed across rollback ({Prefix(beforeParam)} -> {Prefix(afterParam)})."));
                }
            }
        }
        return residue;
    }

    private static string Prefix(string value) => value.Length <= 12 ? value : value.Substring(0, 12);

    public static (RehearsalState State, RehearsalRestoration Restoration, string? Reason) Evaluate(
        long revisionBefore,
        long revisionAfter,
        bool opaque,
        bool rollbackSucceeded,
        bool isModifiableAfter,
        IReadOnlyList<RehearsalResidue> residue,
        bool wasCancelled,
        bool restorationVerified = true,
        string? detail = null,
        IReadOnlyList<string>? checksPerformed = null
    ) {
        var checks = checksPerformed is { Count: > 0 }
            ? checksPerformed
            : ["rollback-status", "document-not-modifiable", "added-absent", "deleted-present", "modified-element-geometry"];
        var issues = new List<RehearsalResidue>(residue ?? Array.Empty<RehearsalResidue>());
        if (!rollbackSucceeded && !HasKind(issues, "rollback-failed"))
            issues.Add(new RehearsalResidue(0, null, "rollback-failed", "Rehearsal TransactionGroup.RollBack() did not report RolledBack."));
        if (isModifiableAfter && !HasKind(issues, "document-modifiable"))
            issues.Add(new RehearsalResidue(0, null, "document-modifiable", "Document remained modifiable after rehearsal rollback."));
        if (revisionAfter < revisionBefore && !HasKind(issues, "revision-regressed"))
            issues.Add(new RehearsalResidue(0, null, "revision-regressed", $"Document revision moved backwards ({revisionBefore} -> {revisionAfter})."));
        if (!restorationVerified && !HasKind(issues, "restoration-unverified"))
            issues.Add(new RehearsalResidue(0, null, "restoration-unverified", detail ?? "Post-rollback restoration check could not complete."));

        var confirmed = rollbackSucceeded
                        && !isModifiableAfter
                        && restorationVerified
                        && revisionAfter >= revisionBefore
                        && issues.Count == 0;

        if (!confirmed) {
            var reason = detail is { Length: > 0 }
                ? $"Rehearsal restoration uncertain ({issues.Count} issue(s)): {detail}"
                : $"Rehearsal restoration uncertain ({issues.Count} issue(s)): {issues[0].Detail}";
            var restoration = new RehearsalRestoration(
                Opened: true,
                revisionBefore,
                revisionAfter,
                opaque,
                rollbackSucceeded,
                Confirmed: false,
                issues,
                checks,
                reason);
            return (RehearsalState.Incident, restoration, reason);
        }

        var clean = new RehearsalRestoration(
            Opened: true,
            revisionBefore,
            revisionAfter,
            opaque,
            RollbackSucceeded: true,
            Confirmed: true,
            Array.Empty<RehearsalResidue>(),
            checks,
            null);

        if (wasCancelled)
            return (RehearsalState.Cancelled, clean, detail ?? "Rehearsal was cancelled cooperatively and rolled back cleanly.");

        return (RehearsalState.Confirmed, clean, detail);
    }

    private static bool HasKind(List<RehearsalResidue> list, string kind) {
        for (var i = 0; i < list.Count; i++)
            if (string.Equals(list[i].Kind, kind, StringComparison.Ordinal))
                return true;
        return false;
    }
}

public static class RehearsalIdentityRules {
    public const string RecipeShaMismatchCode = "rehearsal.recipe-sha-mismatch";

    private static readonly JsonSerializerSettings CanonicalJson = new() {
        NullValueHandling = NullValueHandling.Ignore,
        Formatting = Formatting.None,
        DateTimeZoneHandling = DateTimeZoneHandling.Utc,
        ContractResolver = new DefaultContractResolver {
            NamingStrategy = new CamelCaseNamingStrategy {
                ProcessDictionaryKeys = false,
                OverrideSpecifiedNames = false
            }
        },
        Converters = [new StringEnumConverter()]
    };

    public static string ComputeRecipeSha256(RehearsalRunRequest request) {
        var canonical = new {
            request.Kind,
            request.DuctHeal,
            request.DuctAssignFan,
            request.Placement,
            request.OptionCount,
            request.RegionCapture,
            request.SystemIds
        };
        return ComputeSha256(JsonConvert.SerializeObject(canonical, CanonicalJson));
    }

    public static bool VerifyOrComputeRecipeSha256(
        RehearsalRunRequest request,
        out string computedSha256,
        out string? mismatchReason
    ) {
        computedSha256 = ComputeRecipeSha256(request);
        if (!string.IsNullOrWhiteSpace(request.RecipeSha256)
            && !string.Equals(request.RecipeSha256!.Trim(), computedSha256, StringComparison.OrdinalIgnoreCase)) {
            mismatchReason = $"Supplied recipeSha256 '{request.RecipeSha256}' does not match canonical recipe SHA-256 '{computedSha256}' ({RecipeShaMismatchCode}).";
            return false;
        }
        mismatchReason = null;
        return true;
    }

    public static string ComputeSha256(string canonicalText) {
        using var sha = SHA256.Create();
        var bytes = Encoding.UTF8.GetBytes(canonicalText ?? string.Empty);
        return BitConverter.ToString(sha.ComputeHash(bytes)).Replace("-", "").ToLowerInvariant();
    }

    public static RehearsalEpoch CreateEpoch(
        RehearsalRunIdentity identity,
        long revisionAfter,
        bool opaque,
        DateTime observedAtUtc
    ) => new(
        Run: identity.Run,
        DocumentKey: identity.DocumentKey,
        OpeningFence: identity.OpeningFence,
        RevisionBefore: identity.RevisionBefore,
        RevisionAfter: revisionAfter,
        Opaque: opaque,
        ObservedAtUtc: observedAtUtc.Kind == DateTimeKind.Utc ? observedAtUtc : observedAtUtc.ToUniversalTime());
}
