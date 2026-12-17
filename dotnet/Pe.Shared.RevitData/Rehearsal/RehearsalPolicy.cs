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
/// </summary>
public static class RehearsalLegalityGate {
    /// <summary>Decides the legal rehearsal route from observed document and recipe facts before any transaction opens.</summary>
    public static RehearsalRoute Decide(RehearsalFacts facts) {
        if (facts.OptionCount < 1)
            return Refused(
                RehearsalRouteReason.InvalidOptionCount,
                $"Rehearsal optionCount must be at least 1 (got {facts.OptionCount}).");

        if (facts.RunsArbitraryScript)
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

        if (facts.Worksharing == RehearsalWorksharingKind.FileCentral && facts.MutatesExistingElements)
            return RouteAwayFromInPlace(
                facts.WorkerAvailable,
                RehearsalRouteReason.WorksharedExistingElementEdit,
                "In-place rehearsal of existing-element edits on a workshared document permanently borrows elements even after rollback (J1 arm 2).");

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

    /// <summary>Evaluates legality for a caller that can only run in place (no detached worker available).</summary>
    public static RehearsalRoute DecideForInPlaceOnly(RehearsalFacts facts) =>
        Decide(facts with { WorkerAvailable = false });

    /// <summary>Builds <see cref="RehearsalFacts" /> for a typed <see cref="RehearsalRunRequest" />.</summary>
    public static RehearsalFacts FactsForRecipe(
        RehearsalRunRequest request,
        RehearsalWorksharingKind worksharing,
        bool isReadOnly,
        bool isDocumentModifiable = false
    ) {
        var runsScript = request.Kind == RehearsalRecipeKind.Script;
        // DuctHeal connects/caps/unions/extends existing elements; DuctAssignFan edits existing systems/connectors;
        // PlacementCommit converts existing draft elements and writes DraftIdentity on ProjectInformation;
        // Script can mutate anything. Only an explicitly purely additive recipe without existing-element edits
        // qualifies as MutatesExistingElements = false on file-central worksharing (J1 arm 2).
        const bool mutatesExisting = true;
        return new RehearsalFacts(
            Worksharing: worksharing,
            MutatesExistingElements: mutatesExisting,
            OptionCount: request.OptionCount,
            RunsArbitraryScript: runsScript,
            WorkerAvailable: request.WorkerAvailable,
            IsReadOnly: isReadOnly,
            IsDocumentModifiable: isDocumentModifiable);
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
///     Pure portable evaluator turning post-rollback restoration measurements into a closed <see cref="RehearsalState" />
///     and <see cref="RehearsalRestoration" /> proof. Enforces ADR 0075: uncertain restoration is always an incident.
/// </summary>
public static class RehearsalRestorationEvaluator {
    /// <summary>Proof for a run that refused or cancelled before opening any TransactionGroup.</summary>
    public static RehearsalRestoration Unopened(long revision) =>
        new(
            RevisionBefore: revision,
            RevisionAfter: revision,
            Opaque: false,
            RollbackSucceeded: true,
            Confirmed: true,
            Residue: Array.Empty<RehearsalResidue>(),
            Reason: null);

    /// <summary>Classifies post-rollback restoration measurements into Confirmed, Cancelled, or Incident.</summary>
    public static (RehearsalState State, RehearsalRestoration Restoration, string? Reason) Evaluate(
        long revisionBefore,
        long revisionAfter,
        bool opaque,
        bool rollbackSucceeded,
        bool isModifiableAfter,
        IReadOnlyList<RehearsalResidue> residue,
        bool wasCancelled,
        bool restorationVerified = true,
        string? detail = null
    ) {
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
                revisionBefore,
                revisionAfter,
                opaque,
                rollbackSucceeded,
                Confirmed: false,
                issues,
                reason);
            return (RehearsalState.Incident, restoration, reason);
        }

        var clean = new RehearsalRestoration(
            revisionBefore,
            revisionAfter,
            opaque,
            RollbackSucceeded: true,
            Confirmed: true,
            Array.Empty<RehearsalResidue>(),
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

/// <summary>Canonical SHA-256 hashing of rehearsal recipes and epoch construction.</summary>
public static class RehearsalIdentityRules {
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
    ///     (ignoring ephemeral run id and precomputed sha field so repeated runs of the same recipe share one hash).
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

    /// <summary>Computes a deterministic lowercase SHA-256 of any canonical recipe text or serialized payload.</summary>
    public static string ComputeSha256(string canonicalText) {
        using var sha = SHA256.Create();
        var bytes = Encoding.UTF8.GetBytes(canonicalText ?? string.Empty);
        return BitConverter.ToString(sha.ComputeHash(bytes)).Replace("-", "").ToLowerInvariant();
    }

    /// <summary>
    ///     Records a rolled-back rehearsal epoch while preserving conservative rollback cache invalidation
    ///     (MAP: "Preserve conservative rollback invalidation until proven safe to narrow"; J1 arms 3/4).
    /// </summary>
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
        ObservedAtUtc: observedAtUtc.Kind == DateTimeKind.Utc ? observedAtUtc : observedAtUtc.ToUniversalTime(),
        ConservativeCacheInvalidationPreserved: true);
}
