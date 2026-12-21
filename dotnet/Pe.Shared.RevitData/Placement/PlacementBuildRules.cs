namespace Pe.Shared.RevitData.Placement;

/// <summary>
///     Pure portable rules for Placement build target recheck, failure classification and the canonical outcomes.
///     Settled Decision #1 postconditions are checked where the outcome is kept: the host's build receipt store
///     (<c>host-core/src/build/receipt.ts</c>), which turns any violating reply into an incident.
/// </summary>
public static class PlacementBuildRules {
    /// <summary>
    ///     Validates request shape before opening any Revit transaction.
    ///     Manual Convert operates strictly on an existing drafted increment (Solve first, then Convert pinned to the
    ///     draft generation); only Solve and Automatic Convert accept <c>IntentJson</c>. An intent is absent only when
    ///     null (<see cref="ValidateIntentPresence" />): a blank one is refused, never read as "no solve".
    /// </summary>
    public static string? ValidateRequestShape(PlacementBuildRequest request) {
        if (request is null)
            return "Placement build request is required.";
        if (string.IsNullOrWhiteSpace(request.Level))
            return "Placement build requires level.";
        if (ValidateIntentPresence(request.IntentJson) is { } blank)
            return blank;
        if (ValidateGenerationPin(request.ExpectedGeneration) is { } badPin)
            return badPin;

        var hasIntent = request.IntentJson is not null;
        if (request.Action == PlacementBuildAction.Solve && !hasIntent)
            return "Solve requires intentJson.";
        if (request.Action == PlacementBuildAction.Convert && request.Mode == PlacementBuildMode.Manual && hasIntent)
            return "Manual conversion operates on an existing drafted increment and does not accept intentJson. Run Solve first, then Convert pinned to the draft generation, or use Automatic mode.";
        if (request.Action == PlacementBuildAction.Keep && hasIntent)
            return "Keep operates on a converted increment and does not accept intentJson.";

        return null;
    }

    /// <summary>
    ///     The one absence rule for a placement intent, shared by a build and a rehearsal recipe (and mirrored by the
    ///     host's <c>placementIntentJsonSchema</c>): null means no intent; a present intent is non-blank intent JSON.
    ///     A blank string would otherwise read as "no solve" here and as an intent elsewhere, skipping the draft pins a
    ///     build citing a rehearsal of "convert the current draft" carries (preland-astra-01 #1).
    /// </summary>
    public static string? ValidateIntentPresence(string? intentJson) =>
        intentJson is not null && string.IsNullOrWhiteSpace(intentJson)
            ? "intentJson is blank: omit it (null) for no solve, or pass an intent JSON string."
            : null;

    /// <summary>
    ///     The one absence rule for a draft pin (mirrored by the host's <c>draftGenerationPinSchema</c>): null means
    ///     unpinned; a present pin is a draft generation GUID (<see cref="PlacementDraftRules.CanonicalGeneration" />).
    ///     A blank pin would otherwise read as unpinned here while the host held it as a pin (preland-astra-01 #3).
    /// </summary>
    public static string? ValidateGenerationPin(string? expectedGeneration) =>
        expectedGeneration switch {
            null => null,
            _ when string.IsNullOrWhiteSpace(expectedGeneration) =>
                "expectedGeneration is blank: omit it (null) for no pin, or pass the draft generation.",
            _ when PlacementDraftRules.CanonicalGeneration(expectedGeneration) is null =>
                $"expectedGeneration '{expectedGeneration.Trim()}' is not a draft generation GUID.",
            _ => null
        };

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

        if (ContainsIgnoreCase(text, "Placement writes require an open transaction")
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

    /// <summary>Creates a canonical <see cref="PlacementBuildState.Drafted" /> outcome for Solve.</summary>
    public static PlacementBuildOutcome DraftedOutcome(
        PlacementBuildMode mode,
        string documentKey,
        string? generation,
        string? checkedGeneration,
        PlacementTargetRecheck recheck,
        bool clearanceVerified,
        string report
    ) => new(
        Action: PlacementBuildAction.Solve,
        Mode: mode,
        State: PlacementBuildState.Drafted,
        DocumentKey: documentKey,
        Generation: generation,
        CheckedGeneration: checkedGeneration,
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
        string? checkedGeneration,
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
        CheckedGeneration: checkedGeneration,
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

    /// <summary>
    ///     Creates a canonical <see cref="PlacementBuildState.Kept" /> outcome (Keep or Automatic Convert success). Only
    ///     a <see cref="PlacementKeepProof" /> Keep produced before releasing ownership can make one; both stamps are its.
    /// </summary>
    public static PlacementBuildOutcome KeptOutcome(
        PlacementBuildAction action,
        PlacementBuildMode mode,
        string documentKey,
        string? generation,
        string? checkedGeneration,
        PlacementTargetRecheck recheck,
        IReadOnlyList<long> placedElementIds,
        IReadOnlyList<string> placedUniqueIds,
        PlacementKeepProof proof,
        string report
    ) => new(
        Action: action,
        Mode: mode,
        State: PlacementBuildState.Kept,
        DocumentKey: documentKey,
        Generation: generation,
        CheckedGeneration: checkedGeneration,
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
        JointsVerified: proof.JointsVerified,
        ClearanceVerified: proof.ClearanceVerified,
        Report: report ?? string.Empty);

    /// <summary>Creates a canonical <see cref="PlacementBuildState.Refused" /> outcome with zero placed elements.</summary>
    public static PlacementBuildOutcome RefusedOutcome(
        PlacementBuildAction action,
        PlacementBuildMode mode,
        string documentKey,
        string? generation,
        string? checkedGeneration,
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
        CheckedGeneration: checkedGeneration,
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

    private static bool ContainsIgnoreCase(string haystack, string needle) =>
        haystack.IndexOf(needle, StringComparison.OrdinalIgnoreCase) >= 0;
}
