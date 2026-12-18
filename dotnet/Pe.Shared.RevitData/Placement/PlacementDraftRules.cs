namespace Pe.Shared.RevitData.Placement;

/// <summary>
///     The native identity of one Placement draft as it stands now: its solve generation and a digest of its content
///     (<see cref="PlacementDraftDigest.Content" />: the record's identity binding plus every member's live geometry).
///     A rehearsal of "convert the current draft" records the identity it converted; a build citing that rehearsal is
///     pinned to it (<see cref="PlacementBuildRequest.ExpectedGeneration" />, <see cref="PlacementBuildRequest.ExpectedDraftDigest" />).
/// </summary>
public sealed record PlacementDraftIdentity(string Generation, string Digest);

/// <summary>One recorded member: its identity fingerprint (size, system, mark) and its location geometry (curve end
/// points or insertion point), as conversion left it or as it stands now.</summary>
public sealed record PlacementMemberState(PlacementDraftMemberFingerprint Fingerprint, IReadOnlyList<double> Geometry);

/// <summary>
///     What a replacing call (Solve, automatic conversion with an intent, a verbs draft) read about the recorded draft
///     before it deletes anything: whether it is a converted increment, whether the record's identity digest still
///     holds, the members conversion recorded (null when it recorded none) and those still present, and the joint graph
///     conversion recorded (null when none) beside every joint the present members hold now, foreign ones included.
/// </summary>
public sealed record PlacementDraftSnapshot(
    bool Converted,
    bool IdentityIntact,
    IReadOnlyList<string> Owned,
    IReadOnlyList<PlacementMemberState>? Recorded,
    IReadOnlyList<PlacementMemberState> Present,
    IReadOnlyList<PlacementJoint>? RecordedJoints,
    IReadOnlyList<PlacementJoint> PresentJoints
);

/// <summary>A replacing call either may delete the recorded draft, or refuses and deletes nothing.</summary>
public abstract record PlacementReplaceDecision {
    private PlacementReplaceDecision() { }

    public sealed record Replace : PlacementReplaceDecision;

    /// <summary><paramref name="Edited" /> names every recorded member found changed since conversion.</summary>
    public sealed record Refused(PlacementFailureKind Kind, string Reason, IReadOnlyList<string> Edited) : PlacementReplaceDecision;
}

/// <summary>The pure decisions over a recorded draft: may a new draft replace it, and is it the draft a request pins.</summary>
public static class PlacementDraftRules {
    /// <summary>May a replacing call delete the recorded draft?</summary>
    public static PlacementReplaceDecision MayReplace(PlacementDraftSnapshot snapshot) => new PlacementReplaceDecision.Replace();

    /// <summary>Null when <paramref name="live" /> is the draft <paramref name="request" /> pins, else why it is not.</summary>
    public static string? Pin(PlacementBuildRequest request, PlacementDraftIdentity? live) {
        if (string.IsNullOrWhiteSpace(request.ExpectedGeneration) || !string.IsNullOrWhiteSpace(request.IntentJson))
            return null;
        var expected = request.ExpectedGeneration!.Trim();
        return live != null && string.Equals(live.Generation, expected, StringComparison.OrdinalIgnoreCase)
            ? null
            : $"Draft generation mismatch: expected '{expected}', found '{live?.Generation ?? "none"}'.";
    }
}
