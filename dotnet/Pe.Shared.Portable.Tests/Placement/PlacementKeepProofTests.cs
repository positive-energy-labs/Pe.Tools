using Pe.Shared.RevitData.Placement;

namespace Pe.Shared.Portable.Tests.PlacementBuild;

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
        Assert.That(Refused(Intact with { PresentMembers = ["duct-321", "elbow-322"] }, PlacementFailureKind.StaleDraft).Reason,
            Does.Contain("duct-323"));
        Assert.That(Refused(Intact with { PresentJoints = Joints.Take(2).ToArray() }, PlacementFailureKind.JointFailure).Reason,
            Does.Contain("terminal-55"));
        var blocked = Refused(Intact with { Clearance = [Clear[0], new("55", PlacementClearanceVerdict.Blocked, "Pipe 509"), Clear[2]] },
            PlacementFailureKind.Collision);
        Assert.That(blocked.Blocker, Is.EqualTo("Pipe 509"));
        Refused(Intact with { Clearance = [Clear[0], new("55", PlacementClearanceVerdict.Blocked, "Terminal 55", TerminalLoop: true)] },
            PlacementFailureKind.TerminalLoop);
        Refused(Intact with { Clearance = [Clear[0], new("55", PlacementClearanceVerdict.Unknown)] }, PlacementFailureKind.UnresolvedCheck);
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

    [Test]
    public void DraftDigest_MatchesAcrossPostCommitFittingSystemPropagation_AndDetectsRealTamper() {
        var generation = Guid.Parse("11111111-2222-3333-4444-555555555555");
        var targets = new[] { new PlacementDraftTargetFingerprint("977364", "term-uid-1", 1, Connect: true, Occupied: false) };

        static PlacementDraftMemberFingerprint Duct(string uid, string? mark, string? w, string? h, string? d, string? sys, bool placeholder = false) =>
            new(uid, -2008000, mark, IsDuct: true, IsPlaceholder: placeholder, Width: w, Height: h, Diameter: d, SystemTypeUniqueId: sys,
                Comments: "PEA-TK", TypeUniqueId: "duct-type-rect");

        static PlacementDraftMemberFingerprint Fitting(string uid, string? sys) =>
            new(uid, -2008010, "", IsDuct: false, IsPlaceholder: null, Width: null, Height: null, Diameter: null, SystemTypeUniqueId: sys,
                Comments: "PEA-TK", TypeUniqueId: null);

        var atConvert = new PlacementDraftBinding(
            DocumentKey: "project:file:winner.rvt",
            Generation: generation,
            LevelUniqueId: "lvl-1",
            SystemTypeUniqueId: "sys-supply",
            Targets: targets,
            Members: [
                Duct("duct-trunk", "", "1.000000", "0.666667", null, "sys-supply"),
                Duct("duct-branch-h", "", null, null, "0.666667", "sys-supply"),
                Duct("duct-branch-v", "", null, null, "0.666667", "sys-supply"),
                Fitting("fit-tap", sys: null),
                Fitting("fit-elbow", sys: null)
            ]);

        var atKeep = atConvert with {
            Members = [
                atConvert.Members[0],
                atConvert.Members[1],
                atConvert.Members[2],
                Fitting("fit-tap", sys: "sys-supply"),
                Fitting("fit-elbow", sys: "sys-supply")
            ]
        };

        var convertDigest = PlacementDraftDigest.Compute(atConvert);
        var keepDigest = PlacementDraftDigest.Compute(atKeep);
        Assert.That(keepDigest, Is.EqualTo(convertDigest),
            "post-commit propagation of a fitting's read-only system type must not invalidate Keep()");

        var resizedTrunk = atKeep with {
            Members = [Duct("duct-trunk", "", "2.000000", "0.666667", null, "sys-supply"), ..atKeep.Members.Skip(1)]
        };
        var changedDuctSystem = atKeep with {
            Members = [Duct("duct-trunk", "", "1.000000", "0.666667", null, "sys-return"), ..atKeep.Members.Skip(1)]
        };
        var savedAsCopy = atKeep with { DocumentKey = "project:file:winner-copy.rvt" };
        var remarkEdited = atKeep with {
            Members = [atKeep.Members[0] with { Mark = "edited" }, ..atKeep.Members.Skip(1)]
        };
        var deletedMember = atKeep with { Members = atKeep.Members.Take(4).ToArray() };
        var switchedToPlaceholder = atKeep with {
            Members = [Duct("duct-trunk", "", "1.000000", "0.666667", null, "sys-supply", placeholder: true), ..atKeep.Members.Skip(1)]
        };

        Assert.Multiple(() => {
            Assert.That(PlacementDraftDigest.Compute(resizedTrunk), Is.Not.EqualTo(convertDigest), "duct resize must break digest");
            Assert.That(PlacementDraftDigest.Compute(changedDuctSystem), Is.Not.EqualTo(convertDigest), "duct system change must break digest");
            Assert.That(PlacementDraftDigest.Compute(savedAsCopy), Is.Not.EqualTo(convertDigest), "Save As re-key must break digest");
            Assert.That(PlacementDraftDigest.Compute(remarkEdited), Is.Not.EqualTo(convertDigest), "mark edit must break digest");
            Assert.That(PlacementDraftDigest.Compute(deletedMember), Is.Not.EqualTo(convertDigest), "member deletion must break digest");
            Assert.That(PlacementDraftDigest.Compute(switchedToPlaceholder), Is.Not.EqualTo(convertDigest), "placeholder flag change must break digest");
        });
    }
}
