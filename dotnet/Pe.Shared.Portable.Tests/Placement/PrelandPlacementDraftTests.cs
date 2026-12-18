using Newtonsoft.Json;
using Newtonsoft.Json.Serialization;
using Pe.Shared.RevitData.Placement;

namespace Pe.Shared.Portable.Tests.PlacementBuild;

/// <summary>
///     Pre-landing findings on Placement drafts, against the production decisions Revit-side gathering feeds:
///     <c>owner-preland-1</c> — a replacing call (Solve, automatic conversion with an intent, a verbs draft) never
///     deletes a converted, unkept increment the designer edited, or one it cannot prove unchanged, while an unchanged
///     increment stays replaceable (Settled Decision #1); and a pinned generation binds with or without an intent.
///     <c>owner-preland-3</c> — a build pinned to a rehearsed draft (generation and content digest) refuses any other
///     draft: a re-solve (new generation) or an edit under the same generation (new content).
///     <c>preland-astra-01</c> — one absence rule for an intent (#1), Keep bound to the draft it was converted from (#2),
///     a replacing action's checked generation apart from the one it made (#3), and Comments or a same-size duct type
///     swap read as designer edits (#4).
/// </summary>
public sealed class PrelandPlacementDraftTests {
    private const string Duct = "duct-321", Elbow = "elbow-322", Branch = "duct-323";
    private const string G1 = "6f1a3e0c-1d2b-4c5e-8f90-a1b2c3d4e5f6", G2 = "0b9e7d6c-5a4f-4e3d-9c2b-1a0f9e8d7c6b";

    private static PlacementDraftMemberFingerprint Fingerprint(string uid, bool duct = true, string? width = "1.000000",
        string? comments = "PEA-TK", string? type = "duct-type-rect") =>
        new(uid, duct ? -2008000 : -2008010, $"Mark {uid}", duct, duct ? false : null, width, duct ? "0.666667" : null, null,
            duct ? "system-type-supply" : null, comments, duct ? type : null);

    private static readonly PlacementMemberState[] Recorded = [
        new(Fingerprint(Duct), [0, 0, 9, 20, 0, 9]),
        new(Fingerprint(Elbow, duct: false), [20, 0, 9]),
        new(Fingerprint(Branch), [20, 0, 9, 20, 10, 9])
    ];

    private static readonly PlacementJoint[] Joints = [
        PlacementJoint.Of(Duct, Elbow), PlacementJoint.Of(Elbow, Branch), PlacementJoint.Of(Branch, "terminal-55")
    ];

    /// <summary>A converted increment exactly as conversion left it.</summary>
    private static readonly PlacementDraftSnapshot Unchanged = new(
        Converted: true,
        IdentityIntact: true,
        Owned: [Duct, Elbow, Branch],
        Recorded: Recorded,
        Present: Recorded,
        RecordedJoints: Joints,
        PresentJoints: Joints);

    private static PlacementDraftSnapshot With(int index, PlacementMemberState now) =>
        Unchanged with { Present = Recorded.Select((m, i) => i == index ? now : m).ToArray() };

    private static PlacementReplaceDecision.Refused Refused(PlacementDraftSnapshot snapshot, PlacementFailureKind kind, params string[] edited) {
        var decision = PlacementDraftRules.MayReplace(snapshot);
        Assert.That(decision, Is.InstanceOf<PlacementReplaceDecision.Refused>(), $"a replacing call must refuse ({kind}); it decided {decision}");
        var refused = (PlacementReplaceDecision.Refused)decision;
        Assert.That(refused.Kind, Is.EqualTo(kind), refused.Reason);
        Assert.That(refused.Edited, Is.EquivalentTo(edited), refused.Reason);
        foreach (var uid in edited) Assert.That(refused.Reason, Does.Contain(uid));
        return refused;
    }

    /// <summary>The pin refused, saying why: a null reason is the request admitted against another draft.</summary>
    private static void Mismatch(string? reason, string because) {
        Assert.That(reason, Is.Not.Null, "the pin admitted a draft it does not name");
        Assert.That(reason, Does.Contain(because));
    }

    // ── owner-preland-1 ───────────────────────────────────────────────────────────────────────────────────────────

    [Test]
    public void owner_preland_1_an_unchanged_converted_increment_and_any_placeholder_draft_stay_replaceable() {
        Assert.That(PlacementDraftRules.MayReplace(Unchanged), Is.InstanceOf<PlacementReplaceDecision.Replace>());
        // Placeholders are draggable by design: a dragged placeholder draft is replaced by the next solve.
        var placeholders = new PlacementDraftSnapshot(false, true, [Duct], null, [new(Fingerprint(Duct), [5, 5, 9, 25, 5, 9])], null, []);
        Assert.That(PlacementDraftRules.MayReplace(placeholders), Is.InstanceOf<PlacementReplaceDecision.Replace>());
        // No record at all: nothing to replace.
        Assert.That(PlacementDraftRules.MayReplace(new PlacementDraftSnapshot(false, true, [], null, [], null, [])),
            Is.InstanceOf<PlacementReplaceDecision.Replace>());
    }

    [Test]
    public void owner_preland_1_a_moved_converted_duct_refuses_replacement_naming_it() =>
        Refused(With(0, new(Fingerprint(Duct), [0, 2, 9, 20, 2, 9])), PlacementFailureKind.DraftEdited, Duct);

    [Test]
    public void owner_preland_1_a_resized_converted_duct_refuses_replacement_naming_it() =>
        Refused(With(2, new(Fingerprint(Branch, width: "1.333333"), Recorded[2].Geometry)) with { IdentityIntact = false },
            PlacementFailureKind.DraftEdited, Branch);

    [Test]
    public void owner_preland_1_a_deleted_member_refuses_replacement_naming_it() =>
        Refused(Unchanged with {
            Present = [Recorded[0], Recorded[1]],
            PresentJoints = [Joints[0]],
            IdentityIntact = false
        }, PlacementFailureKind.DraftEdited, Elbow, Branch);

    [Test]
    public void owner_preland_1_a_reconnected_member_refuses_replacement_naming_it() {
        // The designer joined their own duct to the converted trunk's free end.
        Refused(Unchanged with { PresentJoints = [..Joints, PlacementJoint.Of(Duct, "designer-duct-900")] },
            PlacementFailureKind.DraftEdited, Duct);
        // The designer disconnected the branch from its terminal.
        Refused(Unchanged with { PresentJoints = Joints.Take(2).ToArray() }, PlacementFailureKind.DraftEdited, Branch);
    }

    [Test]
    public void owner_preland_1_an_increment_that_cannot_be_proven_unchanged_refuses_replacement() {
        // Identity drifted outside the members (a target terminal, the level or the system changed).
        Refused(Unchanged with { IdentityIntact = false }, PlacementFailureKind.StaleDraft);
        // Conversion recorded no member or joint evidence to compare against.
        Refused(Unchanged with { Recorded = null }, PlacementFailureKind.StaleDraft);
        Refused(Unchanged with { RecordedJoints = null }, PlacementFailureKind.StaleDraft);
    }

    [Test]
    public void owner_preland_1_a_pinned_generation_binds_even_when_an_intent_is_supplied() {
        var solve = new PlacementBuildRequest(PlacementBuildAction.Solve, "Level 1", IntentJson: "{\"name\":\"re-solve\"}", ExpectedGeneration: G1);
        Mismatch(PlacementDraftRules.Pin(solve, new PlacementDraftIdentity(G2, "content-g2"), null), "generation mismatch");
        Mismatch(PlacementDraftRules.Pin(solve, null, null), "generation mismatch");
        var automatic = solve with { Action = PlacementBuildAction.Convert, Mode = PlacementBuildMode.Automatic };
        Mismatch(PlacementDraftRules.Pin(automatic, new PlacementDraftIdentity(G2, "content-g2"), null), "generation mismatch");
        Assert.That(PlacementDraftRules.Pin(solve, new PlacementDraftIdentity(G1, "content-g1"), null), Is.Null);
        // An unpinned request pins nothing.
        Assert.That(PlacementDraftRules.Pin(solve with { ExpectedGeneration = null }, new PlacementDraftIdentity(G2, "content-g2"), null), Is.Null);
    }

    [Test]
    public void owner_preland_1_a_recorded_fingerprint_round_trips_through_the_solve_record_serializer() {
        var settings = new JsonSerializerSettings { ContractResolver = new CamelCasePropertyNamesContractResolver() };
        var fingerprint = Fingerprint(Duct);
        Assert.That(JsonConvert.DeserializeObject<PlacementDraftMemberFingerprint>(JsonConvert.SerializeObject(fingerprint, settings), settings),
            Is.EqualTo(fingerprint));
    }

    // ── owner-preland-3 ───────────────────────────────────────────────────────────────────────────────────────────

    private static readonly PlacementBuildRequest RehearsedConvert = new(PlacementBuildAction.Convert, "Level 1",
        ExpectedGeneration: G1, ExpectedDraftDigest: "content-g1");

    [Test]
    public void owner_preland_3_a_build_pinned_to_a_rehearsed_draft_refuses_a_re_solved_draft() =>
        Assert.That(PlacementDraftRules.Pin(RehearsedConvert, new PlacementDraftIdentity(G2, "content-g2"), null), Is.Not.Null);

    [Test]
    public void owner_preland_3_a_build_pinned_to_a_rehearsed_draft_refuses_the_same_generation_edited() {
        Mismatch(PlacementDraftRules.Pin(RehearsedConvert, new PlacementDraftIdentity(G1, "content-g1-dragged"), null), "content");
        Assert.That(PlacementDraftRules.Pin(RehearsedConvert with { Mode = PlacementBuildMode.Automatic }, new PlacementDraftIdentity(G1, "content-g1-dragged"), null),
            Is.Not.Null);
    }

    [Test]
    public void owner_preland_3_a_build_pinned_to_a_rehearsed_draft_converts_exactly_that_draft() {
        Assert.That(PlacementDraftRules.Pin(RehearsedConvert, new PlacementDraftIdentity(G1, "content-g1"), null), Is.Null);
        Assert.That(PlacementDraftRules.Pin(RehearsedConvert, null, null), Is.Not.Null, "no draft is never the rehearsed draft");
    }

    [Test]
    public void owner_preland_3_the_content_digest_moves_with_a_drag_where_the_identity_digest_does_not() {
        var binding = new PlacementDraftBinding("doc-key", Guid.Parse(G1), "level", "system",
            [new PlacementDraftTargetFingerprint("55", "terminal-55", 1, true, false)],
            [Fingerprint(Duct), Fingerprint(Branch)]);
        IReadOnlyDictionary<string, IReadOnlyList<double>> Geometry(double y) => new Dictionary<string, IReadOnlyList<double>> {
            [Branch] = new double[] { 20, 0, 9, 20, 10, 9 },
            [Duct] = new double[] { 0, y, 9, 20, y, 9 }
        };
        var asSolved = PlacementDraftDigest.Content(binding, Geometry(0));
        Assert.That(PlacementDraftDigest.Content(binding, Geometry(0)), Is.EqualTo(asSolved), "deterministic");
        Assert.That(PlacementDraftDigest.Content(binding, Geometry(2)), Is.Not.EqualTo(asSolved), "a drag is new content");
        Assert.That(PlacementDraftDigest.Content(binding with { Members = [Fingerprint(Duct, width: "1.5"), Fingerprint(Branch)] }, Geometry(0)),
            Is.Not.EqualTo(asSolved), "a resize is new content");
        Assert.That(PlacementDraftDigest.Content(binding with { Generation = Guid.Parse(G2) }, Geometry(0)),
            Is.Not.EqualTo(asSolved), "a re-solve is new content");
    }
    // ── preland-astra-01 ──────────────────────────────────────────────────────────────────────────────────────────

    [TestCase("")]
    [TestCase("  ")]
    [TestCase("\t\n")]
    public void preland_astra_1_a_blank_intent_is_refused_never_read_as_no_solve(string blank) {
        foreach (var (action, mode) in new[] {
                     (PlacementBuildAction.Convert, PlacementBuildMode.Automatic), (PlacementBuildAction.Convert, PlacementBuildMode.Manual),
                     (PlacementBuildAction.Solve, PlacementBuildMode.Manual), (PlacementBuildAction.Keep, PlacementBuildMode.Manual)
                 }) {
            var shape = PlacementBuildRules.ValidateRequestShape(new PlacementBuildRequest(action, "Level 1", mode, IntentJson: blank));
            Assert.That(shape, Does.Contain("intentJson is blank"), $"{mode} {action} admitted a blank intent");
        }
        Assert.That(PlacementBuildRules.ValidateIntentPresence(blank), Is.Not.Null, "a rehearsal recipe shares the rule");
        Assert.That(PlacementBuildRules.ValidateIntentPresence(null), Is.Null, "null is the one spelling of no intent");
        Assert.That(PlacementBuildRules.ValidateRequestShape(new PlacementBuildRequest(PlacementBuildAction.Convert, "Level 1", PlacementBuildMode.Automatic)), Is.Null);
        Assert.Throws<PlacementIntentException>(() => PlacementBuildPlan.Of(new PlacementBuildRequest(PlacementBuildAction.Convert, "Level 1", IntentJson: blank)),
            "the plan never decodes a blank intent as absent");
    }

    private static readonly PlacementBuildRequest RehearsedKeep = new(PlacementBuildAction.Keep, "Level 1",
        ExpectedGeneration: G1, ExpectedDraftDigest: "content-g1");

    /// <summary>The converted increment under generation G1: its own content is never the placeholders' content.</summary>
    private static readonly PlacementDraftIdentity ConvertedG1 = new(G1, "converted-content-g1");

    [Test]
    public void preland_astra_2_keep_citing_a_rehearsal_keeps_only_an_increment_converted_from_the_rehearsed_draft() {
        // Rehearse A, drag a placeholder (same generation), convert without citing the run, Keep citing A: refused.
        Mismatch(PlacementDraftRules.Pin(RehearsedKeep, ConvertedG1, convertedFrom: "content-g1-dragged"), "converted from other content");
        // An increment that recorded no lineage cannot prove which draft it came from.
        Mismatch(PlacementDraftRules.Pin(RehearsedKeep, ConvertedG1, convertedFrom: null), "lineage unproven");
        // Converted from exactly the rehearsed draft: admitted, though its own content is not the placeholders'.
        Assert.That(PlacementDraftRules.Pin(RehearsedKeep, ConvertedG1, convertedFrom: "content-g1"), Is.Null);
        // A re-solve is still refused by generation.
        Mismatch(PlacementDraftRules.Pin(RehearsedKeep, new PlacementDraftIdentity(G2, "converted-content-g2"), "content-g1"), "generation mismatch");
        // Keep citing no rehearsal pins no content.
        Assert.That(PlacementDraftRules.Pin(RehearsedKeep with { ExpectedDraftDigest = null }, ConvertedG1, null), Is.Null);
        // Convert still binds the live placeholders, not a lineage.
        Mismatch(PlacementDraftRules.Pin(RehearsedConvert, ConvertedG1, convertedFrom: "content-g1"), "content");
    }

    [Test]
    public void preland_astra_3_a_replacing_outcome_keeps_the_checked_generation_apart_from_the_one_it_made() {
        var recheck = new PlacementTargetRecheck(true, "doc-key", true, true, true, []);
        var solved = PlacementBuildRules.DraftedOutcome(PlacementBuildMode.Manual, "doc-key", G2, checkedGeneration: G1, recheck, true, "SOLVED");
        Assert.That((solved.Generation, solved.CheckedGeneration), Is.EqualTo((G2, G1)));
        var settings = new JsonSerializerSettings { ContractResolver = new CamelCasePropertyNamesContractResolver() };
        Assert.That(JsonConvert.SerializeObject(solved, settings), Does.Contain($"\"checkedGeneration\":\"{G1}\""));
    }

    [TestCase("6F1A3E0C-1D2B-4C5E-8F90-A1B2C3D4E5F6")]
    [TestCase("  6f1a3e0c-1d2b-4c5e-8f90-a1b2c3d4e5f6 ")]
    [TestCase("\t6F1A3E0C-1d2b-4C5E-8f90-A1B2C3D4E5F6\n")]
    public void preland_astra_3_an_uppercase_or_padded_pin_is_the_canonical_generation(string spelled) {
        Assert.That(PlacementDraftRules.CanonicalGeneration(spelled), Is.EqualTo(G1), "one spelling, Revit's \"D\" form");
        var solve = new PlacementBuildRequest(PlacementBuildAction.Solve, "Level 1", IntentJson: "{}", ExpectedGeneration: spelled);
        Assert.That(PlacementBuildRules.ValidateRequestShape(solve), Is.Null, "a valid GUID pin is admitted");
        Assert.That(PlacementDraftRules.Pin(solve, new PlacementDraftIdentity(G1, "content-g1"), null), Is.Null, "it pins the live draft");
        Mismatch(PlacementDraftRules.Pin(solve, new PlacementDraftIdentity(G2, "content-g2"), null), "generation mismatch");
    }

    [TestCase("")]
    [TestCase("   ")]
    [TestCase("\t\n")]
    [TestCase("draft-1")]
    [TestCase("{6f1a3e0c-1d2b-4c5e-8f90-a1b2c3d4e5f6}")]
    // .NET's "D" parse admits a signed or hex-prefixed first group; the host's canonicalGeneration does not.
    [TestCase("+f1a3e0c-1d2b-4c5e-8f90-a1b2c3d4e5f6")]
    [TestCase("0x1a3e0c-1d2b-4c5e-8f90-a1b2c3d4e5f6")]
    public void preland_astra_3_a_blank_or_non_guid_pin_is_refused_never_read_as_unpinned(string pin) {
        Assert.That(PlacementDraftRules.CanonicalGeneration(pin), Is.Null, $"'{pin}' is no canonical draft generation");
        Assert.That(PlacementBuildRules.ValidateGenerationPin(pin), Does.Contain("expectedGeneration"));
        foreach (var (action, mode, intent) in new[] {
                     (PlacementBuildAction.Solve, PlacementBuildMode.Manual, "{}"), (PlacementBuildAction.Solve, PlacementBuildMode.Automatic, "{}"),
                     (PlacementBuildAction.Convert, PlacementBuildMode.Automatic, (string?)null),
                     (PlacementBuildAction.Convert, PlacementBuildMode.Manual, null), (PlacementBuildAction.Keep, PlacementBuildMode.Manual, null)
                 }) {
            var request = new PlacementBuildRequest(action, "Level 1", mode, IntentJson: intent, ExpectedGeneration: pin);
            Assert.That(PlacementBuildRules.ValidateRequestShape(request), Does.Contain("expectedGeneration"),
                $"{mode} {action} admitted the pin '{pin}' before mutation");
            Mismatch(PlacementDraftRules.Pin(request, new PlacementDraftIdentity(G1, "content-g1"), null), "generation mismatch");
        }
        Assert.That(PlacementBuildRules.ValidateGenerationPin(null), Is.Null, "null is the one spelling of unpinned");
    }

    [Test]
    public void preland_astra_4_a_comments_only_edit_refuses_replacement_naming_it() {
        var edited = Refused(With(0, new(Fingerprint(Duct, comments: "designer: keep this run"), Recorded[0].Geometry)) with { IdentityIntact = false },
            PlacementFailureKind.DraftEdited, Duct);
        Assert.That(edited.Reason, Does.Contain("re-commented"));
        // A fitting's Comments are the designer's too.
        Assert.That(Refused(With(1, new(Fingerprint(Elbow, duct: false, comments: "hold"), Recorded[1].Geometry)) with { IdentityIntact = false },
            PlacementFailureKind.DraftEdited, Elbow).Reason, Does.Contain("re-commented"));
    }

    [Test]
    public void preland_astra_4_a_same_size_duct_type_swap_refuses_replacement_naming_it() {
        var edited = Refused(With(2, new(Fingerprint(Branch, type: "duct-type-rect-smooth"), Recorded[2].Geometry)) with { IdentityIntact = false },
            PlacementFailureKind.DraftEdited, Branch);
        Assert.That(edited.Reason, Does.Contain("changed type"));
    }

    [Test]
    public void preland_astra_4_comments_and_duct_type_move_the_identity_digest_so_keep_refuses_them_too() {
        var binding = new PlacementDraftBinding("doc-key", Guid.Parse(G1), "level", "system",
            [new PlacementDraftTargetFingerprint("55", "terminal-55", 1, true, false)],
            [Fingerprint(Duct), Fingerprint(Elbow, duct: false), Fingerprint(Branch)]);
        var asConverted = PlacementDraftDigest.Compute(binding);
        PlacementDraftBinding Edit(int i, PlacementDraftMemberFingerprint now) =>
            binding with { Members = binding.Members.Select((m, j) => j == i ? now : m).ToArray() };
        Assert.That(PlacementDraftDigest.Compute(Edit(0, Fingerprint(Duct, comments: "designer note"))), Is.Not.EqualTo(asConverted), "duct Comments");
        Assert.That(PlacementDraftDigest.Compute(Edit(1, Fingerprint(Elbow, duct: false, comments: "designer note"))), Is.Not.EqualTo(asConverted), "fitting Comments");
        Assert.That(PlacementDraftDigest.Compute(Edit(2, Fingerprint(Branch, type: "duct-type-rect-smooth"))), Is.Not.EqualTo(asConverted), "duct type");
        // Keep decides on the record digest: an edit it moves is refused, the increment left recorded and replaceable.
        var keep = PlacementKeepRules.Decide(new PlacementKeepEvidence([Duct, Elbow, Branch], [Duct, Elbow, Branch], IdentityIntact: false, [], Joints, Joints,
            [new PlacementClearanceReading("trunk", PlacementClearanceVerdict.Clear)]));
        Assert.That(keep, Is.InstanceOf<PlacementKeepDecision.Refused>());
        Assert.That(((PlacementKeepDecision.Refused)keep).Reason, Does.Contain("re-commented"));
    }
}
