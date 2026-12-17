using Pe.Shared.RevitData.Rehearsal;

namespace Pe.Shared.RevitData.Placement;

/// <summary>
///     Pure portable rules for Placement build target recheck, failure classification, Settled Decision #1
///     postconditions, and actual-build vs confirmed-rehearsal verification.
/// </summary>
public static class PlacementBuildRules {
    /// <summary>
    ///     Validates request shape before opening any Revit transaction.
    ///     Manual Convert operates strictly on an existing drafted increment (Solve first, then Convert pinned to the
    ///     draft generation); only Solve and Automatic Convert accept <c>IntentJson</c>.
    /// </summary>
    public static string? ValidateRequestShape(PlacementBuildRequest request) {
        if (request is null)
            return "Placement build request is required.";
        if (string.IsNullOrWhiteSpace(request.Level))
            return "Placement build requires level.";

        var hasIntent = !string.IsNullOrWhiteSpace(request.IntentJson);
        if (request.Action == PlacementBuildAction.Solve && !hasIntent)
            return "Solve requires intentJson.";
        if (request.Action == PlacementBuildAction.Convert && request.Mode == PlacementBuildMode.Manual && hasIntent)
            return "Manual conversion operates on an existing drafted increment and does not accept intentJson. Run Solve first, then Convert pinned to the draft generation, or use Automatic mode.";
        if (request.Action == PlacementBuildAction.Keep && hasIntent)
            return "Keep operates on a converted increment and does not accept intentJson.";

        return null;
    }

    /// <summary>
    ///     Verifies that caller-supplied <paramref name="expectedTerminalIds" /> matches the actual target terminal set
    ///     (e.g. live draft branch terminals or intent terminals) as a set. Returns null when omitted or matching.
    /// </summary>
    public static string? ValidateExpectedTerminalsMatchTargets(
        IReadOnlyList<long>? expectedTerminalIds,
        IReadOnlyList<long> actualTargetTerminalIds,
        string targetSourceLabel = "draft"
    ) {
        if (expectedTerminalIds is null)
            return null;

        var expected = new SortedSet<long>();
        for (var i = 0; i < expectedTerminalIds.Count; i++) {
            if (expectedTerminalIds[i] != 0)
                _ = expected.Add(expectedTerminalIds[i]);
        }

        var actual = new SortedSet<long>();
        if (actualTargetTerminalIds is not null) {
            for (var i = 0; i < actualTargetTerminalIds.Count; i++) {
                if (actualTargetTerminalIds[i] != 0)
                    _ = actual.Add(actualTargetTerminalIds[i]);
            }
        }

        if (expected.SetEquals(actual))
            return null;

        var expectedText = expected.Count == 0 ? "none" : string.Join(", ", expected);
        var actualText = actual.Count == 0 ? "none" : string.Join(", ", actual);
        return $"expectedTerminalIds [{expectedText}] do not match {targetSourceLabel} target terminals [{actualText}]";
    }

    /// <summary>
    ///     Evaluates live pre-mutation target checks (document key, level, system, expected-vs-actual terminal set,
    ///     and every target terminal's live state).
    /// </summary>
    public static PlacementTargetRecheck EvaluateTargetRecheck(
        string actualDocumentKey,
        string? expectedDocumentKey,
        bool levelResolved,
        bool systemResolved,
        IReadOnlyList<PlacementCheckedTerminal> checkedTerminals,
        bool requireSystem = true,
        bool requireSystemCompatibility = true,
        bool requireUnconnectedTerminals = false,
        IReadOnlyList<long>? expectedTerminalIds = null,
        IReadOnlyList<long>? actualTargetTerminalIds = null,
        string targetSourceLabel = "draft"
    ) {
        var key = actualDocumentKey ?? string.Empty;
        var documentMatched = string.IsNullOrWhiteSpace(expectedDocumentKey)
                              || string.Equals(key, expectedDocumentKey!.Trim(), StringComparison.Ordinal);
        var terminals = checkedTerminals ?? Array.Empty<PlacementCheckedTerminal>();

        var failures = new List<string>();
        if (!documentMatched)
            failures.Add($"document key '{key}' does not match expected '{expectedDocumentKey!.Trim()}'");
        if (!levelResolved)
            failures.Add("level could not be resolved");
        if (requireSystem && !systemResolved)
            failures.Add("mechanical system could not be resolved");
        if (expectedTerminalIds is not null && actualTargetTerminalIds is not null
            && ValidateExpectedTerminalsMatchTargets(expectedTerminalIds, actualTargetTerminalIds, targetSourceLabel) is { } targetMismatch)
            failures.Add(targetMismatch);

        for (var i = 0; i < terminals.Count; i++) {
            var t = terminals[i];
            if (!t.Exists) {
                failures.Add(t.Reason ?? $"terminal {t.ElementId} does not exist");
                continue;
            }
            if (!t.HasHvacConnector) {
                failures.Add(t.Reason ?? $"terminal {t.ElementId} has no HVAC connector");
                continue;
            }
            if (requireUnconnectedTerminals && t.ConnectorConnected) {
                failures.Add(t.Reason ?? $"terminal {t.ElementId} connector is already connected");
                continue;
            }
            if (requireSystemCompatibility && !t.SystemCompatible) {
                failures.Add(t.Reason ?? $"terminal {t.ElementId} has an incompatible duct system classification");
                continue;
            }
            if (!string.IsNullOrWhiteSpace(t.Reason))
                failures.Add(t.Reason!);
        }

        var passed = failures.Count == 0;
        var reason = passed ? null : "Live target recheck failed: " + string.Join("; ", failures) + ".";
        return new PlacementTargetRecheck(
            Passed: passed,
            DocumentKey: key,
            DocumentMatched: documentMatched,
            LevelResolved: levelResolved,
            SystemResolved: systemResolved,
            CheckedTerminals: terminals,
            Reason: reason);
    }

    /// <summary>Classifies a refusal message and optional blocker metadata into a closed <see cref="PlacementFailureKind" />.</summary>
    public static PlacementFailureKind ClassifyFailure(
        string? message,
        string? blocker = null,
        bool isTerminalBlocker = false
    ) {
        if (isTerminalBlocker)
            return PlacementFailureKind.TerminalLoop;

        var text = message ?? string.Empty;
        var combined = string.IsNullOrEmpty(blocker) ? text : text + " " + blocker;
        if (string.IsNullOrWhiteSpace(combined))
            return PlacementFailureKind.None;

        if (ContainsIgnoreCase(text, "read-only") || ContainsIgnoreCase(text, "ReadOnly"))
            return PlacementFailureKind.ReadOnlyDocument;

        if (ContainsIgnoreCase(text, "behind connector face")
            || ContainsIgnoreCase(text, "terminal loop")
            || ContainsIgnoreCase(text, "in front of the connector face")
            || ContainsIgnoreCase(text, "own terminal")
            || ContainsIgnoreCase(text, "mating terminal")
            || (ContainsIgnoreCase(text, "wrong port direction") && ContainsIgnoreCase(combined, "terminal")))
            return PlacementFailureKind.TerminalLoop;

        if (ContainsIgnoreCase(text, "WriteTransaction")
            || ContainsIgnoreCase(text, "did not commit")
            || ContainsIgnoreCase(text, "could not start the placement unit"))
            return PlacementFailureKind.TransactionFailed;

        if (ContainsIgnoreCase(text, "takeoff")
            || ContainsIgnoreCase(text, "elbow-connect")
            || ContainsIgnoreCase(text, "corner gap")
            || ContainsIgnoreCase(text, "no physical connector chain")
            || ContainsIgnoreCase(text, "no free duct end")
            || ContainsIgnoreCase(text, "actual terminal connection disagrees")
            || ContainsIgnoreCase(text, "incompatible duct system classification")
            || ContainsIgnoreCase(text, "did not replace the draft with converted ducts"))
            return PlacementFailureKind.JointFailure;

        if (ContainsIgnoreCase(text, "stale draft")
            || ContainsIgnoreCase(text, "stale terminal")
            || ContainsIgnoreCase(text, "stale system")
            || ContainsIgnoreCase(text, "ambiguous draft")
            || ContainsIgnoreCase(text, "uncertain draft pieces")
            || ContainsIgnoreCase(text, "Draft already converted")
            || ContainsIgnoreCase(text, "No draft in the model")
            || ContainsIgnoreCase(text, "no placeholder draft")
            || ContainsIgnoreCase(text, "KEEP refused")
            || ContainsIgnoreCase(text, "generation mismatch"))
            return PlacementFailureKind.StaleDraft;

        if (ContainsIgnoreCase(text, "Live target recheck failed")
            || ContainsIgnoreCase(text, "document key")
            || ContainsIgnoreCase(text, "not found in document")
            || ContainsIgnoreCase(text, "not found in model")
            || ContainsIgnoreCase(text, "missing terminal")
            || ContainsIgnoreCase(text, "central") && ContainsIgnoreCase(text, "unreachable"))
            return PlacementFailureKind.TargetInvalid;

        if (ContainsIgnoreCase(text, "BLOCKED"))
            return PlacementFailureKind.Collision;

        if (ContainsIgnoreCase(text, "UNKNOWN")
            || ContainsIgnoreCase(text, "Incomplete draft")
            || ContainsIgnoreCase(text, "Non-orthogonal")
            || ContainsIgnoreCase(text, "no bounds")
            || ContainsIgnoreCase(text, "not axis-aligned")
            || ContainsIgnoreCase(text, "dragged end no longer meets its terminal")
            || ContainsIgnoreCase(text, "cannot take the"))
            return PlacementFailureKind.UnresolvedCheck;

        return PlacementFailureKind.UnresolvedCheck;
    }

    /// <summary>
    ///     Verifies Settled Decision #1 postconditions on a <see cref="PlacementBuildOutcome" />.
    ///     Returns an empty list when all invariants hold, or every violated invariant otherwise.
    /// </summary>
    public static IReadOnlyList<string> ValidateSettledDecision1(PlacementBuildOutcome outcome) {
        var violations = new List<string>();
        if (outcome is null) {
            violations.Add("Outcome must not be null.");
            return violations;
        }

        if (outcome.PlacedElementIds.Count != outcome.PlacedUniqueIds.Count)
            violations.Add($"PlacedElementIds ({outcome.PlacedElementIds.Count}) and PlacedUniqueIds ({outcome.PlacedUniqueIds.Count}) must have matching counts.");

        if (outcome.ResidueCount < 0)
            violations.Add($"ResidueCount must be non-negative (got {outcome.ResidueCount}).");

        switch (outcome.State) {
            case PlacementBuildState.Drafted:
                if (outcome.Action != PlacementBuildAction.Solve)
                    violations.Add($"Drafted state is valid only for Solve (got {outcome.Action}).");
                if (outcome.Kept)
                    violations.Add("Drafted outcome must have Kept == false.");
                if (outcome.Replaceable)
                    violations.Add("Drafted outcome must have Replaceable == false.");
                if (!outcome.DraftRetained)
                    violations.Add("Drafted outcome must have DraftRetained == true.");
                if (outcome.ResidueCount != 0)
                    violations.Add($"Drafted outcome must have ResidueCount == 0 (got {outcome.ResidueCount}).");
                if (outcome.FailureKind != PlacementFailureKind.None)
                    violations.Add($"Drafted outcome must have FailureKind == None (got {outcome.FailureKind}).");
                if (!outcome.TargetRecheck.Passed)
                    violations.Add("Drafted outcome requires TargetRecheck.Passed == true.");
                break;

            case PlacementBuildState.Converted:
                if (outcome.Action != PlacementBuildAction.Convert || outcome.Mode != PlacementBuildMode.Manual)
                    violations.Add($"Converted state is valid only for Manual Convert (got {outcome.Action}/{outcome.Mode}).");
                if (outcome.Kept)
                    violations.Add("Manual Convert success must have Kept == false (stays replaceable until Keep).");
                if (!outcome.Replaceable)
                    violations.Add("Manual Convert success must have Replaceable == true.");
                if (!outcome.JointsVerified)
                    violations.Add("Manual Convert success requires JointsVerified == true.");
                if (!outcome.ClearanceVerified)
                    violations.Add("Manual Convert success requires ClearanceVerified == true.");
                if (outcome.ResidueCount != 0)
                    violations.Add($"Manual Convert success must have ResidueCount == 0 (got {outcome.ResidueCount}).");
                if (outcome.FailureKind != PlacementFailureKind.None)
                    violations.Add($"Manual Convert success must have FailureKind == None (got {outcome.FailureKind}).");
                if (!outcome.TargetRecheck.Passed)
                    violations.Add("Manual Convert success requires TargetRecheck.Passed == true.");
                if (outcome.PlacedElementIds.Count == 0)
                    violations.Add("Manual Convert success must report placed element IDs.");
                break;

            case PlacementBuildState.Kept:
                var validKeep = outcome.Action == PlacementBuildAction.Keep;
                var validAuto = outcome.Action == PlacementBuildAction.Convert && outcome.Mode == PlacementBuildMode.Automatic;
                if (!validKeep && !validAuto)
                    violations.Add($"Kept state is valid only for Keep or Automatic Convert (got {outcome.Action}/{outcome.Mode}).");
                if (!outcome.Kept)
                    violations.Add("Kept outcome must have Kept == true.");
                if (outcome.Replaceable)
                    violations.Add("Kept outcome must have Replaceable == false.");
                if (validAuto && !outcome.JointsVerified)
                    violations.Add("Automatic Convert success requires JointsVerified == true.");
                if (validAuto && !outcome.ClearanceVerified)
                    violations.Add("Automatic Convert success requires ClearanceVerified == true.");
                if (outcome.ResidueCount != 0)
                    violations.Add($"Kept outcome must have ResidueCount == 0 (got {outcome.ResidueCount}).");
                if (outcome.FailureKind != PlacementFailureKind.None)
                    violations.Add($"Kept outcome must have FailureKind == None (got {outcome.FailureKind}).");
                if (!outcome.TargetRecheck.Passed)
                    violations.Add("Kept outcome requires TargetRecheck.Passed == true.");
                if (validAuto && outcome.PlacedElementIds.Count == 0)
                    violations.Add("Automatic Convert success must report placed element IDs.");
                break;

            case PlacementBuildState.Refused:
                if (outcome.Kept)
                    violations.Add("Refused outcome must have Kept == false.");
                if (outcome.Replaceable)
                    violations.Add("Refused outcome must have Replaceable == false.");
                if (outcome.ResidueCount != 0)
                    violations.Add($"Refused outcome must roll back with ResidueCount == 0 (got {outcome.ResidueCount}).");
                if (outcome.PlacedElementIds.Count != 0)
                    violations.Add($"Refused outcome must have PlacedElementIds.Count == 0 (got {outcome.PlacedElementIds.Count}).");
                if (outcome.FailureKind == PlacementFailureKind.None)
                    violations.Add("Refused outcome must classify a non-None FailureKind.");
                if (string.IsNullOrWhiteSpace(outcome.Reason))
                    violations.Add("Refused outcome must carry a non-empty Reason.");
                if (outcome.Action == PlacementBuildAction.Convert
                    && outcome.Mode == PlacementBuildMode.Manual
                    && outcome.FailureKind is PlacementFailureKind.Collision
                        or PlacementFailureKind.UnresolvedCheck
                        or PlacementFailureKind.JointFailure
                        or PlacementFailureKind.TerminalLoop
                    && !outcome.DraftRetained)
                    violations.Add("Manual Convert refusal on collision, unresolved check, joint failure, or terminal loop must retain the editable draft (DraftRetained == true).");
                break;

            default:
                violations.Add($"Unknown PlacementBuildState '{outcome.State}'.");
                break;
        }

        return violations;
    }

    /// <summary>Creates a canonical <see cref="PlacementBuildState.Drafted" /> outcome for Solve.</summary>
    public static PlacementBuildOutcome DraftedOutcome(
        PlacementBuildMode mode,
        string documentKey,
        string? generation,
        PlacementTargetRecheck recheck,
        bool clearanceVerified,
        string report
    ) => new(
        Action: PlacementBuildAction.Solve,
        Mode: mode,
        State: PlacementBuildState.Drafted,
        DocumentKey: documentKey,
        Generation: generation,
        Kept: false,
        Replaceable: false,
        DraftRetained: true,
        ResidueCount: 0,
        FailureKind: PlacementFailureKind.None,
        Reason: null,
        Blocker: null,
        TargetRecheck: recheck,
        PlacedElementIds: Array.Empty<long>(),
        PlacedUniqueIds: Array.Empty<string>(),
        JointsVerified: false,
        ClearanceVerified: clearanceVerified,
        Report: report ?? string.Empty);

    /// <summary>Creates a canonical <see cref="PlacementBuildState.Converted" /> outcome (Manual Convert success).</summary>
    public static PlacementBuildOutcome ConvertedOutcome(
        string documentKey,
        string? generation,
        PlacementTargetRecheck recheck,
        IReadOnlyList<long> placedElementIds,
        IReadOnlyList<string> placedUniqueIds,
        string report
    ) => new(
        Action: PlacementBuildAction.Convert,
        Mode: PlacementBuildMode.Manual,
        State: PlacementBuildState.Converted,
        DocumentKey: documentKey,
        Generation: generation,
        Kept: false,
        Replaceable: true,
        DraftRetained: false,
        ResidueCount: 0,
        FailureKind: PlacementFailureKind.None,
        Reason: null,
        Blocker: null,
        TargetRecheck: recheck,
        PlacedElementIds: placedElementIds,
        PlacedUniqueIds: placedUniqueIds,
        JointsVerified: true,
        ClearanceVerified: true,
        Report: report ?? string.Empty);

    /// <summary>Creates a canonical <see cref="PlacementBuildState.Kept" /> outcome (Keep or Automatic Convert success).</summary>
    public static PlacementBuildOutcome KeptOutcome(
        PlacementBuildAction action,
        PlacementBuildMode mode,
        string documentKey,
        string? generation,
        PlacementTargetRecheck recheck,
        IReadOnlyList<long> placedElementIds,
        IReadOnlyList<string> placedUniqueIds,
        bool jointsVerified,
        bool clearanceVerified,
        string report
    ) => new(
        Action: action,
        Mode: mode,
        State: PlacementBuildState.Kept,
        DocumentKey: documentKey,
        Generation: generation,
        Kept: true,
        Replaceable: false,
        DraftRetained: false,
        ResidueCount: 0,
        FailureKind: PlacementFailureKind.None,
        Reason: null,
        Blocker: null,
        TargetRecheck: recheck,
        PlacedElementIds: placedElementIds,
        PlacedUniqueIds: placedUniqueIds,
        JointsVerified: jointsVerified,
        ClearanceVerified: clearanceVerified,
        Report: report ?? string.Empty);

    /// <summary>Creates a canonical <see cref="PlacementBuildState.Refused" /> outcome with zero placed elements.</summary>
    public static PlacementBuildOutcome RefusedOutcome(
        PlacementBuildAction action,
        PlacementBuildMode mode,
        string documentKey,
        string? generation,
        PlacementTargetRecheck recheck,
        PlacementFailureKind failureKind,
        string reason,
        string? blocker,
        bool draftRetained,
        int residueCount,
        string report
    ) => new(
        Action: action,
        Mode: mode,
        State: PlacementBuildState.Refused,
        DocumentKey: documentKey,
        Generation: generation,
        Kept: false,
        Replaceable: false,
        DraftRetained: draftRetained,
        ResidueCount: residueCount,
        FailureKind: failureKind == PlacementFailureKind.None ? PlacementFailureKind.UnresolvedCheck : failureKind,
        Reason: string.IsNullOrWhiteSpace(reason) ? "Placement build refused." : reason,
        Blocker: blocker,
        TargetRecheck: recheck,
        PlacedElementIds: Array.Empty<long>(),
        PlacedUniqueIds: Array.Empty<string>(),
        JointsVerified: false,
        ClearanceVerified: false,
        Report: report ?? string.Empty);

    /// <summary>
    ///     Compares an actual placement build outcome against a confirmed native rehearsal outcome
    ///     (clearance verdict, joint verification, document identity, and created-vs-placed counts).
    /// </summary>
    public static PlacementRehearsalComparison CompareWithRehearsal(
        PlacementBuildOutcome build,
        RehearsalOutcome rehearsal
    ) {
        if (build is null) throw new ArgumentNullException(nameof(build));
        if (rehearsal is null) throw new ArgumentNullException(nameof(rehearsal));

        var differences = new List<string>();
        var rehearsalConfirmed = rehearsal.State == RehearsalState.Confirmed && rehearsal.Restoration.Confirmed;
        if (!rehearsalConfirmed)
            differences.Add($"Rehearsal '{rehearsal.Run}' is not confirmed (state={rehearsal.State}, restorationConfirmed={rehearsal.Restoration.Confirmed}).");

        var docMatched = string.Equals(build.DocumentKey, rehearsal.DocumentKey, StringComparison.Ordinal);
        if (!docMatched)
            differences.Add($"Document key mismatch: build '{build.DocumentKey}' vs rehearsal '{rehearsal.DocumentKey}'.");

        var report = rehearsal.PlacementReport ?? string.Empty;
        var rehearsalCommitted = ContainsIgnoreCase(report, "COMMITTED.")
                                 && !ContainsIgnoreCase(report, "COMMIT REFUSED")
                                 && !ContainsIgnoreCase(report, "NOT COMMITTED");
        var rehearsalClear = rehearsalCommitted
                             && ContainsIgnoreCase(report, "VERDICT: clear")
                             && !ContainsIgnoreCase(report, "BLOCKED")
                             && !ContainsIgnoreCase(report, "UNKNOWN");
        var rehearsalJointsVerified = rehearsalCommitted
                                      && !ContainsIgnoreCase(report, "elbow-connect")
                                      && !ContainsIgnoreCase(report, "no physical connector chain");

        if (string.IsNullOrWhiteSpace(report))
            differences.Add($"Rehearsal '{rehearsal.Run}' carries no PlacementReport to compare against.");
        else {
            if (!rehearsalClear)
                differences.Add($"Rehearsal '{rehearsal.Run}' did not prove a clear placement commit.");
            if (!rehearsalJointsVerified)
                differences.Add($"Rehearsal '{rehearsal.Run}' did not confirm placement joints.");
        }

        var buildBuilt = build.State is PlacementBuildState.Converted or PlacementBuildState.Kept;
        if (!buildBuilt)
            differences.Add($"Actual build state is {build.State} (failureKind={build.FailureKind}): {build.Reason ?? "no reason"}.");
        else {
            if (!build.ClearanceVerified)
                differences.Add("Actual build did not verify clearance.");
            if (!build.JointsVerified)
                differences.Add("Actual build did not verify joints.");
        }

        if (rehearsalConfirmed && buildBuilt && rehearsal.CreatedElementIds.Count > 0 && build.PlacedElementIds.Count > 0
            && rehearsal.CreatedElementIds.Count != build.PlacedElementIds.Count) {
            differences.Add($"Placed element count differs from rehearsal: build placed {build.PlacedElementIds.Count} vs rehearsal created {rehearsal.CreatedElementIds.Count}.");
        }

        var matchesClearance = rehearsalConfirmed && docMatched && rehearsalClear && buildBuilt && build.ClearanceVerified;
        var matchesJoints = rehearsalConfirmed && docMatched && rehearsalJointsVerified && buildBuilt && build.JointsVerified;

        var summary = matchesClearance && matchesJoints && differences.Count == 0
            ? $"Actual build matches confirmed rehearsal '{rehearsal.Run}' on clearance, joints, and placed count ({build.PlacedElementIds.Count} elements)."
            : matchesClearance && matchesJoints
                ? $"Actual build matches confirmed rehearsal '{rehearsal.Run}' on clearance and joints with {differences.Count} note(s): {string.Join("; ", differences)}"
                : $"Actual build diverges from rehearsal '{rehearsal.Run}' ({differences.Count} difference(s)): {string.Join("; ", differences)}";

        return new PlacementRehearsalComparison(
            RehearsalRunId: rehearsal.Run,
            MatchesClearance: matchesClearance,
            MatchesJoints: matchesJoints,
            Summary: summary,
            Differences: differences);
    }

    private static bool ContainsIgnoreCase(string haystack, string needle) =>
        haystack.IndexOf(needle, StringComparison.OrdinalIgnoreCase) >= 0;
}
