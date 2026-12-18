using Pe.Shared.RevitData.Placement;

namespace Pe.Shared.Portable.Tests.PlacementBuild;

/// <summary>
///     own-cut-astra-keep-stamps: Keep proves a converted increment before it releases ownership. Every recorded member
///     must still exist, the recorded joint graph must still hold, the converted geometry must be unmoved and a fresh
///     clearance check must clear; otherwise Keep refuses and the increment stays replaceable. Both stamps on a kept
///     outcome come from that proof, never from literals.
/// </summary>
public sealed class PlacementKeepProofTests {
    private static readonly string[] Members = ["duct-321", "elbow-322", "duct-323"];
    private static readonly PlacementJoint[] Joints = [new("duct-321", "elbow-322"), new("duct-323", "elbow-322"), new("duct-323", "terminal-55")];
    private static readonly PlacementClearanceReading[] Clear = [new("trunk", PlacementClearanceVerdict.Clear), new("55", PlacementClearanceVerdict.Clear), new("fitting elbow-322", PlacementClearanceVerdict.Clear)];

    private static readonly PlacementKeepEvidence Intact = new(
        RecordedMembers: Members,
        PresentMembers: Members,
        IdentityIntact: true,
        MovedMembers: [],
        RecordedJoints: Joints,
        PresentJoints: Joints,
        Clearance: Clear);

    private static PlacementKeepDecision.Refused Refused(PlacementKeepEvidence evidence, PlacementFailureKind kind) {
        var decision = PlacementKeepRules.Decide(evidence);
        Assert.That(decision, Is.InstanceOf<PlacementKeepDecision.Refused>(), $"Keep must refuse ({kind}); it decided {decision}");
        var refused = (PlacementKeepDecision.Refused)decision;
        Assert.That(refused.Kind, Is.EqualTo(kind), refused.Reason);
        return refused;
    }

    [Test]
    public void Keep_ProvesMembersJointsGeometryAndClearance_BeforeReleasingOwnership() {
        // A non-holder member deleted between Convert and Keep.
        Assert.That(Refused(Intact with { PresentMembers = ["duct-321", "elbow-322"] }, PlacementFailureKind.StaleDraft).Reason,
            Does.Contain("duct-323"));
        // A joint disconnected between Convert and Keep.
        Assert.That(Refused(Intact with { PresentJoints = Joints.Take(2).ToArray() }, PlacementFailureKind.JointFailure).Reason,
            Does.Contain("terminal-55"));
        // A blocker inserted between Convert and Keep.
        var blocked = Refused(Intact with { Clearance = [Clear[0], new("55", PlacementClearanceVerdict.Blocked, "Pipe 509"), Clear[2]] },
            PlacementFailureKind.Collision);
        Assert.That(blocked.Blocker, Is.EqualTo("Pipe 509"));
        Refused(Intact with { Clearance = [Clear[0], new("55", PlacementClearanceVerdict.Blocked, "Terminal 55", TerminalLoop: true)] },
            PlacementFailureKind.TerminalLoop);
        Refused(Intact with { Clearance = [Clear[0], new("55", PlacementClearanceVerdict.Unknown)] }, PlacementFailureKind.UnresolvedCheck);
        // Missing proof is never a pass.
        Refused(Intact with { Clearance = [] }, PlacementFailureKind.UnresolvedCheck);
        Refused(Intact with { RecordedJoints = null }, PlacementFailureKind.UnresolvedCheck);
        Refused(Intact with { MovedMembers = ["duct-321"] }, PlacementFailureKind.StaleDraft);
        Refused(Intact with { IdentityIntact = false }, PlacementFailureKind.StaleDraft);
        Refused(Intact with { RecordedMembers = [], PresentMembers = [] }, PlacementFailureKind.StaleDraft);

        var proven = PlacementKeepRules.Decide(Intact);
        Assert.That(proven, Is.InstanceOf<PlacementKeepDecision.Proven>());
        var proof = ((PlacementKeepDecision.Proven)proven).Proof;
        Assert.That((proof.JointsVerified, proof.ClearanceVerified), Is.EqualTo((true, true)));
    }
}
