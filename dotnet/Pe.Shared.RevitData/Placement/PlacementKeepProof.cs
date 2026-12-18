namespace Pe.Shared.RevitData.Placement;

/// <summary>One physical joint between two converted members, or a member and its terminal: a sorted pair of UniqueIds.</summary>
public sealed record PlacementJoint(string A, string B);

/// <summary>A clearance verdict read at Keep.</summary>
public enum PlacementClearanceVerdict { Clear, Blocked, Unknown }

/// <summary>One clearance check of a converted run or fitting against the current model.</summary>
public sealed record PlacementClearanceReading(
    string Subject,
    PlacementClearanceVerdict Verdict,
    string? Blocker = null,
    bool TerminalLoop = false
);

/// <summary>What Keep read from the model, before it releases ownership of a converted increment.</summary>
public sealed record PlacementKeepEvidence(
    IReadOnlyList<string> RecordedMembers,
    IReadOnlyList<string> PresentMembers,
    bool IdentityIntact,
    IReadOnlyList<string> MovedMembers,
    IReadOnlyList<PlacementJoint>? RecordedJoints,
    IReadOnlyList<PlacementJoint> PresentJoints,
    IReadOnlyList<PlacementClearanceReading> Clearance
);

/// <summary>Keep's verification result.</summary>
public sealed class PlacementKeepProof {
    internal PlacementKeepProof(bool jointsVerified, bool clearanceVerified) =>
        (JointsVerified, ClearanceVerified) = (jointsVerified, clearanceVerified);

    public bool JointsVerified { get; }
    public bool ClearanceVerified { get; }
}

/// <summary>Keep either proves the increment or refuses it.</summary>
public abstract record PlacementKeepDecision {
    private PlacementKeepDecision() { }

    public sealed record Proven(PlacementKeepProof Proof) : PlacementKeepDecision;

    public sealed record Refused(PlacementFailureKind Kind, string Reason, string? Blocker) : PlacementKeepDecision;
}

public static class PlacementKeepRules {
    /// <summary>Keep's decision as it stands at fc0963c65 (<c>PlacementBuildExecutor.ExecuteKeep</c> with
    /// <c>DraftIdentity.KeepMembers</c>): any surviving recorded member is kept, both stamps literal true.</summary>
    public static PlacementKeepDecision Decide(PlacementKeepEvidence evidence) =>
        evidence.PresentMembers.Count == 0
            ? new PlacementKeepDecision.Refused(PlacementFailureKind.StaleDraft,
                "KEEP refused: no converted increment is recorded. Commit() first, then Keep().", null)
            : new PlacementKeepDecision.Proven(new PlacementKeepProof(jointsVerified: true, clearanceVerified: true));
}
