using System.Security.Cryptography;
using System.Text;
using Newtonsoft.Json;
using Newtonsoft.Json.Converters;
using Newtonsoft.Json.Serialization;

namespace Pe.Shared.RevitData.Rehearsal;

/// <summary>
///     Pure portable legality gate deciding whether a rehearsal may run in place (J1 Stage B),
///     must route to a detached worker, or must be refused before any transaction opens.
///     Grounds every branch in J1's measured rulings (ev/j1/rehearsal-findings.md) and ADR 0075.
///     In-place execution is admitted ONLY on non-workshared documents for non-script single-option typed recipes;
///     any workshared document (file-central or cloud) routes to a detached worker or is refused.
/// </summary>
public static class RehearsalLegalityGate {
    /// <summary>
    ///     THE single fact-derivation function shared by production (<c>RehearsalRunner</c>) and portable tests.
    ///     Derives all gate inputs strictly from observed document facts and the closed <see cref="RehearsalRecipeKind" />.
    /// </summary>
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

    /// <summary>Decides the legal rehearsal route from observed document and closed recipe facts before any transaction opens.</summary>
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

/// <summary>
///     Pure portable evaluator turning post-rollback restoration measurements (including modified-element content
///     digests via <see cref="ElementVersionDigests" />) into a closed <see cref="RehearsalState" /> and honest
///     <see cref="RehearsalRestoration" /> proof. Enforces ADR 0075: uncertain restoration is always an incident.
/// </summary>
public static class RehearsalRestorationEvaluator {
    public static readonly IReadOnlyList<string> UnopenedChecks = ["not-opened"];

    /// <summary>
    ///     Honest restoration record for a run that refused or cancelled before opening any TransactionGroup:
    ///     <c>Opened = false</c>, <c>RollbackSucceeded = null</c>, <c>Confirmed = false</c> (no rollback occurred).
    /// </summary>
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

    /// <summary>
    ///     Compares pre-group and post-rollback row digests (<see cref="ElementVersionDigests.RowContentId" />: identity,
    ///     version, category and bounding box — geometry, not parameter values) for every existing element the rehearsal
    ///     modified, plus parameter digests for tracked targets only. A parameter-only change to an untracked element is
    ///     not measured here; the check is named <c>modified-element-geometry</c> so it never claims more.
    ///     Any missing/uncomputable digest or any mismatch produces a residue entry (forcing <see cref="RehearsalState.Incident" />).
    /// </summary>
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

    /// <summary>Classifies post-rollback restoration measurements for an opened group into Confirmed, Cancelled, or Incident.</summary>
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

/// <summary>Canonical SHA-256 hashing/verification of rehearsal recipes and epoch construction.</summary>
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

    /// <summary>
    ///     Computes a deterministic lowercase SHA-256 over the recipe's behavioral payload
    ///     (ignoring ephemeral run id and any caller-supplied sha field so repeated runs of one recipe share one hash).
    /// </summary>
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

    /// <summary>
    ///     Always computes the canonical recipe SHA-256 natively and refuses any caller-supplied
    ///     <see cref="RehearsalRunRequest.RecipeSha256" /> that disagrees with it.
    /// </summary>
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

    /// <summary>Computes a deterministic lowercase SHA-256 of any canonical text.</summary>
    public static string ComputeSha256(string canonicalText) {
        using var sha = SHA256.Create();
        var bytes = Encoding.UTF8.GetBytes(canonicalText ?? string.Empty);
        return BitConverter.ToString(sha.ComputeHash(bytes)).Replace("-", "").ToLowerInvariant();
    }

    /// <summary>Creates a data-only rehearsal epoch record for one rolled-back run.</summary>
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
