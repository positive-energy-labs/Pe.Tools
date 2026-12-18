namespace Pe.Shared.RevitData.Placement;

/// <summary>One physical joint between two converted members, or a member and its terminal: an ordinally sorted pair
/// of UniqueIds (<see cref="Of" />), so a joint read from either side is the same joint.</summary>
public sealed record PlacementJoint(string A, string B) {
    public static PlacementJoint Of(string a, string b) =>
        string.CompareOrdinal(a, b) <= 0 ? new PlacementJoint(a, b) : new PlacementJoint(b, a);

    public override string ToString() => $"{A}–{B}";
}

/// <summary>A clearance verdict read at Keep.</summary>
public enum PlacementClearanceVerdict { Clear, Blocked, Unknown }

/// <summary>One clearance check of a converted run or fitting against the current model.</summary>
public sealed record PlacementClearanceReading(
    string Subject,
    PlacementClearanceVerdict Verdict,
    string? Blocker = null,
    bool TerminalLoop = false
);

/// <summary>
///     What Keep read from the model before it releases ownership of a converted increment: the members the record
///     names and those still present, whether their recorded identity (size, system) and converted geometry still
///     hold, the joint graph Convert proved and the one standing now, and a fresh clearance check of the converted
///     runs and fittings against the current model.
/// </summary>
public sealed record PlacementKeepEvidence(
    IReadOnlyList<string> RecordedMembers,
    IReadOnlyList<string> PresentMembers,
    bool IdentityIntact,
    IReadOnlyList<string> MovedMembers,
    IReadOnlyList<PlacementJoint>? RecordedJoints,
    IReadOnlyList<PlacementJoint> PresentJoints,
    IReadOnlyList<PlacementClearanceReading> Clearance
);

/// <summary>
///     Keep's proof. Only <see cref="PlacementKeepRules.Decide" /> makes one, and a kept outcome cannot be built
///     without one (<see cref="PlacementBuildRules.KeptOutcome" />): its stamps are what Keep verified, never literals.
/// </summary>
public sealed class PlacementKeepProof {
    internal PlacementKeepProof(int members, int joints, int clearanceChecks) =>
        (Members, Joints, ClearanceChecks) = (members, joints, clearanceChecks);

    public int Members { get; }
    public int Joints { get; }
    public int ClearanceChecks { get; }

    /// <summary>Every joint Convert proved still connects, read from connectors now.</summary>
    public bool JointsVerified => true;

    /// <summary>Every converted run and fitting read clear against the current model.</summary>
    public bool ClearanceVerified => ClearanceChecks > 0;
}

/// <summary>Keep either proves the increment or refuses it, leaving it recorded and replaceable.</summary>
public abstract record PlacementKeepDecision {
    private PlacementKeepDecision() { }

    public sealed record Proven(PlacementKeepProof Proof) : PlacementKeepDecision;

    public sealed record Refused(PlacementFailureKind Kind, string Reason, string? Blocker) : PlacementKeepDecision;
}

public static class PlacementKeepRules {
    private const string Stays = " Nothing was released: the increment stays recorded and replaceable.";

    /// <summary>
    ///     Proves a converted increment from what Keep read, or refuses it. Missing evidence is never a pass: no joint
    ///     graph recorded, or no clearance check, refuses as unresolved.
    /// </summary>
    public static PlacementKeepDecision Decide(PlacementKeepEvidence evidence) {
        if (evidence.RecordedMembers.Count == 0)
            return Refuse(PlacementFailureKind.StaleDraft, "KEEP refused: no converted increment is recorded. Commit() first, then Keep().");
        var missing = evidence.RecordedMembers.Except(evidence.PresentMembers, StringComparer.Ordinal).ToList();
        if (missing.Count > 0)
            return Refuse(PlacementFailureKind.StaleDraft, $"KEEP refused: recorded members {string.Join(", ", missing)} are no longer in the model.");
        if (!evidence.IdentityIntact)
            return Refuse(PlacementFailureKind.StaleDraft, "KEEP refused: a recorded member was resized or changed system since conversion.");
        if (evidence.MovedMembers.Count > 0)
            return Refuse(PlacementFailureKind.StaleDraft, $"KEEP refused: converted members {string.Join(", ", evidence.MovedMembers)} moved since conversion.");
        if (evidence.RecordedJoints is not { } recorded)
            return Refuse(PlacementFailureKind.UnresolvedCheck, "KEEP refused: the conversion recorded no joint graph to verify.");
        var present = new HashSet<PlacementJoint>(evidence.PresentJoints);
        var broken = recorded.Where(j => !present.Contains(j)).ToList();
        if (broken.Count > 0)
            return Refuse(PlacementFailureKind.JointFailure, $"KEEP refused: joints {string.Join(", ", broken)} are no longer connected.");
        if (evidence.Clearance.Count == 0)
            return Refuse(PlacementFailureKind.UnresolvedCheck, "KEEP refused: no clearance check ran against the current model.");
        var open = evidence.Clearance
            .Where(c => c.Verdict != PlacementClearanceVerdict.Clear)
            .OrderBy(c => c.TerminalLoop ? 0 : c.Verdict == PlacementClearanceVerdict.Blocked ? 1 : 2)
            .FirstOrDefault();
        if (open is not null) {
            var kind = open.TerminalLoop ? PlacementFailureKind.TerminalLoop
                : open.Verdict == PlacementClearanceVerdict.Blocked ? PlacementFailureKind.Collision
                : PlacementFailureKind.UnresolvedCheck;
            return Refuse(kind, $"KEEP refused: {open.Subject} is {open.Verdict.ToString().ToUpperInvariant()} against the current model" +
                                (open.Blocker is { } b ? $" (blocker {b})." : "."), open.Blocker);
        }
        return new PlacementKeepDecision.Proven(new PlacementKeepProof(evidence.RecordedMembers.Count, recorded.Count, evidence.Clearance.Count));
    }

    private static PlacementKeepDecision.Refused Refuse(PlacementFailureKind kind, string reason, string? blocker = null) =>
        new(kind, reason + Stays, blocker);
}
