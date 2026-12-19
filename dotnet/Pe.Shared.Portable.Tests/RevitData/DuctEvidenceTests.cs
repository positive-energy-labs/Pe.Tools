using NUnit.Framework;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Ducts;

namespace Pe.Shared.Portable.Tests.RevitData;

/// <summary>
///     The native duct write guard (raze MAP R4, wave/R4/decision.md), portable: the real scope walk
///     (<see cref="DuctEvidenceScope" />) and judge (<see cref="DuctEvidenceJudge" />) over a plain in-memory duct graph that
///     answers the same questions Revit's model does (connections, open ends, what sits within the envelope). The Revit
///     readings themselves are proved only on the desk (`DuctWriteGuardProofTests`).
/// </summary>
[TestFixture]
public sealed class DuctEvidenceTests {
    private static readonly DuctEvidenceOpening Opening = new("doc-key", "source-key", new DuctEvidenceFence("incarnation-1", "open-1", 1), 7);
    private const string Store = "absent";

    // The near side: unit 100 -> duct 1 -> elbow 2 -> duct 3, whose far end (3:1) is open at x = 10 ft. The far side is
    // not joined to it: duct 4 starts 2 in away (a vacant end inside the 60 in envelope) and runs to terminal 5. A
    // second unit 200 of the same family type (type 900) sits alone. System 50 holds the near side.
    private static Graph Model() => new Graph()
        .Add(100, passes: false, type: 900, cohort: 900, ports: [P(0, (0, 0, 0), [1], system: 50), P(1, (0, -1, 0), [], system: null)])
        .Add(1, passes: true, type: 800, ports: [P(0, (0, 0, 0), [100], 50), P(1, (5, 0, 0), [2], 50)])
        .Add(2, passes: true, type: 700, ports: [P(0, (5, 0, 0), [1], 50), P(1, (5, 0, 0), [3], 50)])
        .Add(3, passes: true, type: 800, ports: [P(0, (5, 0, 0), [2], 50), P(1, (10, 0, 0), [], 50)])
        .Add(4, passes: true, type: 800, ports: [P(0, (10 + 2.0 / 12, 0, 0), [], null), P(1, (20, 0, 0), [5], null)])
        .Add(5, passes: false, type: 600, ports: [P(0, (20, 0, 0), [4], null)])
        .Add(200, passes: false, type: 900, cohort: 900, ports: [P(0, (100, 100, 0), [], null)])
        .System(50, "SA members 1,2,3; base none")
        .Type(900, "fan type values").Type(800, "duct type routing caps=77").Type(700, "elbow").Type(600, "grille");

    private static (int, (double, double, double), long[], long?, string?) P(int index, (double, double, double) at, long[] peers, long? system, string? flow = "0") =>
        (index, at, peers, system, flow);

    /// <summary>A `from` read of the unit, as `ducts.snapshot.walk` seals it.</summary>
    private static DuctEvidence FromRead(Graph g, long unit = 100) => Read(g, new DuctEvidenceRoots([unit], [], [], [], Walk: true, Continue: true));

    private static DuctEvidence Read(Graph g, DuctEvidenceRoots roots) {
        var capture = DuctEvidenceScope.Capture(g, roots, DuctEvidence.Authoritative);
        return DuctEvidence.Seal(Opening, Store, DuctEvidence.Authoritative, roots, capture.Facts, capture.Omissions);
    }

    /// <summary>What `DuctWritePreflight.Roots` derives for a fan static written on the unit alone.</summary>
    private static readonly DuctEvidenceRoots NearFanStatic = new([100], [], [], [], Walk: true, Continue: true);

    private static IReadOnlyList<DuctGuardFinding> Judge(Graph live, DuctEvidenceRoots scope, params DuctEvidence[] reads) =>
        DuctEvidenceJudge.Judge(new DuctWriteExpect(reads), Opening, Store, DuctEvidenceScope.Capture(live, scope, DuctEvidence.Authoritative));

    private static string Codes(IEnumerable<DuctGuardFinding> findings) => string.Join(" ", findings.Select(f => $"{f.Code}@{f.Subject}"));

    [Test]
    public void A_clean_fan_static_over_an_unjoined_far_side_passes_when_the_proposal_read_it() {
        var g = Model();
        var read = FromRead(g);
        Assert.That(read.Facts.Select(f => f.Subject), Does.Contain("element:4").And.Contain("element:5").And.Contain("near:3:1"),
            "the unit's own read follows the possible continuation across the gap and measures the far side");
        Assert.That(Judge(Model(), NearFanStatic, read), Is.Empty);
    }

    [Test]
    public void A_near_only_proposal_is_refused_for_the_far_side_it_never_read_even_though_no_far_element_is_written() {
        // The caller supplies no bridge and no far target: its read stopped at the near side's physical edge.
        var nearOnly = Read(Model(), new DuctEvidenceRoots([100], [], [], [], Walk: true, Continue: false));
        Assert.That(nearOnly.Facts.Select(f => f.Subject), Does.Not.Contain("element:5"));
        var findings = Judge(Model(), NearFanStatic, nearOnly);
        Assert.That(findings.Select(f => f.Code).Distinct(), Is.EqualTo(new[] { DuctGuardCodes.ScopeUncovered }), Codes(findings));
        Assert.That(findings.Select(f => f.Subject), Does.Contain("element:5").And.Contain("flow:5:0").And.Contain("near:4:0"),
            "the terminal that sets the far flow, and the far duct's open end, are each named");
    }

    [Test]
    public void A_changed_far_terminal_stales_a_fan_static_written_on_the_near_unit_alone() {
        var read = FromRead(Model());
        var edited = Model().Reread(5, "grille flow 140 cfm");
        var findings = Judge(edited, NearFanStatic, read);
        Assert.That(Codes(findings), Is.EqualTo($"{DuctGuardCodes.EvidenceStale}@element:5"));
    }

    [Test]
    public void A_new_element_inside_an_open_ends_envelope_stales_its_neighbourhood() {
        var read = FromRead(Model());
        var crowded = Model().Add(6, passes: true, type: 800, ports: [P(0, (10, 1, 0), [7], null), P(1, (10, 2, 0), [7], null)]);
        var findings = Judge(crowded, NearFanStatic, read);
        Assert.That(findings.Select(f => f.Subject), Does.Contain("near:3:1").And.Contain("near:4:0"), Codes(findings));
        Assert.That(findings.Where(f => f.Subject.StartsWith("near:", StringComparison.Ordinal)).Select(f => f.Code).Distinct(),
            Is.EqualTo(new[] { DuctGuardCodes.EvidenceStale }));
    }

    [Test]
    public void N1_dropping_one_required_fact_from_otherwise_clean_matching_evidence_refuses_on_that_fact_alone() {
        var clean = FromRead(Model());
        Assert.That(Judge(Model(), NearFanStatic, clean), Is.Empty, "control: the same evidence, complete, passes");
        // Resealed, so its digest is valid: the only difference is the one missing fact, with nothing moved.
        var facts = clean.Facts.Where(f => f.Subject != "element:5").ToDictionary(f => f.Subject, f => f.State);
        var omitted = DuctEvidence.Seal(clean.Opening, clean.Store, clean.Bounds, clean.Roots, facts, clean.Omissions);
        var findings = Judge(Model(), NearFanStatic, omitted);
        Assert.That(Codes(findings), Is.EqualTo($"{DuctGuardCodes.ScopeUncovered}@element:5"));
    }

    [Test]
    public void Stale_target_evidence_is_refused_natively_with_the_current_opening_and_revision() {
        // A direct native call with the dispatcher's current context: only the moved elbow's own evidence differs.
        var read = FromRead(Model());
        var moved = Model().Move(2, (5.1, 0, 0));
        var findings = Judge(moved, NearFanStatic, read);
        Assert.That(findings.Select(f => f.Code).Distinct(), Is.EqualTo(new[] { DuctGuardCodes.EvidenceStale }), Codes(findings));
        Assert.That(findings.Select(f => f.Subject), Does.Contain("port:2:0").And.Not.Contain("document"));
        // A revision change alone is a different refusal, the one the dispatcher also makes.
        var revised = DuctEvidenceJudge.Judge(new DuctWriteExpect([read]), Opening with { Revision = 8 }, Store,
            DuctEvidenceScope.Capture(Model(), NearFanStatic, DuctEvidence.Authoritative));
        Assert.That(Codes(revised), Is.EqualTo($"{DuctGuardCodes.DocumentChanged}@document"));
    }

    [Test]
    public void A_shared_type_static_depends_on_every_unit_of_the_type_and_who_they_are() {
        // DuctWritePreflight: a type-owned fan static makes each unit of the type an origin and its membership a fact.
        var scope = new DuctEvidenceRoots([100, 200], [], [], [900], Walk: true, Continue: true);
        var fan = FromRead(Model());
        var peer = FromRead(Model(), 200);
        Assert.That(Judge(Model(), scope, fan, peer), Is.Empty, "control: the fan's and the peer's own walks");
        Assert.That(Codes(Judge(Model(), scope, fan)), Does.Contain($"{DuctGuardCodes.ScopeUncovered}@element:200"));
        var joined = Model().Add(201, passes: false, type: 900, cohort: 900, ports: [P(0, (200, 0, 0), [], null)]);
        Assert.That(Codes(Judge(joined, scope, fan, peer)), Does.Contain($"{DuctGuardCodes.EvidenceStale}@cohort:900"));
    }

    [Test]
    public void An_assignment_ignores_a_cleanly_unrelated_port_and_refuses_a_change_to_its_own() {
        var read = Read(Model(), new DuctEvidenceRoots([], [1, 2, 3], [50], [], Walk: true, Continue: false));
        string[] subjects = ["system:50", "port:100:0"];
        IReadOnlyList<DuctGuardFinding> Assign(Graph live) =>
            DuctEvidenceJudge.Judge(new DuctWriteExpect([read]), Opening, Store, DuctEvidenceScope.Subjects(live, subjects));
        Assert.That(Assign(Model()), Is.Empty, "control");
        // Port 1 is another classification: joining a return duct to it changes nothing the assignment decides from.
        Assert.That(Assign(Model().Repeer(100, 1, [4])), Is.Empty);
        Assert.That(Codes(Assign(Model().Repeer(100, 0, [1, 4]))), Is.EqualTo($"{DuctGuardCodes.EvidenceStale}@port:100:0"));
    }

    [Test]
    public void A_failed_partner_lookup_is_unreadable_not_none_and_refuses_only_where_the_door_needs_it() {
        // Unit 100: port 0 is the assignment's class (a subject), port 1 another class (not one). A partner in no system
        // reads as "none", a value; Revit failing to say reads as unreadable.
        var systemsRead = new DuctEvidenceRoots([], [1, 2, 3], [50], [], Walk: true, Continue: false);
        string[] assign = ["system:50", "port:100:0"];
        IReadOnlyList<DuctGuardFinding> Assign(Graph proposal, Graph live) =>
            DuctEvidenceJudge.Judge(new DuctWriteExpect([Read(proposal, systemsRead)]), Opening, Store, DuctEvidenceScope.Subjects(live, assign));
        var none = Model().PartnerSystem(100, 0, null);
        var failed = Model().PartnerSystem(100, 0, null, failing: true);
        Assert.That(Assign(none, none), Is.Empty, "control: a partner in no system, read the same both times");
        Assert.That(Codes(Assign(none, Model().PartnerSystem(100, 0, 50))), Is.EqualTo($"{DuctGuardCodes.EvidenceStale}@port:100:0"),
            "none and a system differ");
        Assert.That(Codes(Assign(none, failed)), Does.Contain($"{DuctGuardCodes.ScopeIncomplete}@scope"), "a failing live lookup never matches none");
        Assert.That(Codes(Assign(failed, none)), Is.EqualTo($"{DuctGuardCodes.EvidenceUnusable}@port:100:0"),
            "a proposal that could not read the required port cannot support the decision");

        // The unrelated port failing, in the proposal and now, does not block the assignment...
        var unrelated = none.PartnerSystem(100, 1, null, failing: true);
        Assert.That(Assign(unrelated, unrelated), Is.Empty);
        // ...but a fan static on the unit walks every port of it, so there the same failure refuses.
        var fan = Codes(Judge(unrelated, NearFanStatic, FromRead(unrelated)));
        Assert.That(fan, Does.Contain($"{DuctGuardCodes.EvidenceUnusable}@port:100:1").And.Contain($"{DuctGuardCodes.ScopeIncomplete}@scope"));
    }

    [Test]
    public void The_products_systems_read_covers_a_heal_of_its_own_ends() {
        // The product heals only ends of its `systems` read (heal.ts takes ends from the read's nodes and segments), and
        // that read is sealed from the system's members (DuctSnapshots.Evidence). DuctWritePreflight.Roots(heal) walks
        // from the named elements without continuing, so it stays inside what the read measured.
        var read = Read(Model(), new DuctEvidenceRoots([], [1, 2, 3], [50], [], Walk: true, Continue: false));
        var heal = new DuctEvidenceRoots([], [1, 3], [], [], Walk: true, Continue: false);
        Assert.That(Judge(Model(), heal, read), Is.Empty);
        var findings = DuctEvidenceJudge.Judge(new DuctWriteExpect([read]), Opening, Store,
            DuctEvidenceScope.Capture(Model(), heal, DuctEvidence.Authoritative), ["flow:3:1"]);
        Assert.That(findings, Is.Empty, "a cap on 3:1 rests on its measured flow");
    }

    [Test]
    public void A_cap_cannot_rest_on_withheld_flow_and_an_unreadable_reading_cannot_support_a_decision() {
        var withheld = Model().Flow(3, 1, null);
        var heal = new DuctEvidenceRoots([], [3], [], [], Walk: true, Continue: false);
        var read = Read(withheld, heal);
        Assert.That(read.Facts.Single(f => f.Subject == "flow:3:1").State, Is.EqualTo(DuctEvidence.Withheld));
        var findings = DuctEvidenceJudge.Judge(new DuctWriteExpect([read]), Opening, Store,
            DuctEvidenceScope.Capture(withheld, heal, DuctEvidence.Authoritative), ["flow:3:1"]);
        Assert.That(Codes(findings), Is.EqualTo($"{DuctGuardCodes.EvidenceUnusable}@flow:3:1"));

        var broken = Model().Unreadable(2);
        var unreadableRead = Read(broken, heal);
        Assert.That(unreadableRead.Omissions, Has.Some.StartsWith("element:2:"));
        var refused = Judge(Model(), heal, unreadableRead);
        // The required element the read could not take refuses once, where the door needs it.
        Assert.That(Codes(refused), Is.EqualTo($"{DuctGuardCodes.EvidenceUnusable}@element:2"));
        var liveBroken = Judge(broken, heal, Read(Model(), heal));
        Assert.That(liveBroken.Select(f => f.Code), Does.Contain(DuctGuardCodes.ScopeIncomplete), Codes(liveBroken));
    }

    [Test]
    public void A_scope_past_its_bound_is_incomplete_not_silently_cut() {
        var small = new DuctEvidenceBounds(60, 3);
        var capture = DuctEvidenceScope.Capture(Model(), NearFanStatic, small);
        Assert.That(capture.Omissions, Has.Some.StartsWith("scope: more than 3 elements"));
    }

    [Test]
    public void Continuations_that_face_each_other_are_walked_once() {
        // 3:1 and 4:0 each sit inside the other's envelope; the walk visits each side once and ends.
        var capture = DuctEvidenceScope.Capture(Model(), new DuctEvidenceRoots([], [4], [], [], Walk: true, Continue: true), DuctEvidence.Authoritative);
        Assert.That(capture.Facts.Keys, Does.Contain("element:100").And.Contain("element:5"));
        Assert.That(capture.Omissions, Is.Empty);
    }

    [Test]
    public void A_floating_inline_part_inside_a_walked_duct_is_in_scope() {
        var g = Model().Add(9, passes: true, type: 700, ports: [P(0, (2, 0, 0), [], null), P(1, (2.5, 0, 0), [], null)]).Inside(9, 1);
        var capture = DuctEvidenceScope.Capture(g, NearFanStatic, DuctEvidence.Authoritative);
        Assert.That(capture.Facts.Keys, Does.Contain("element:9"));
    }

    /// <summary>
    ///     review-3 S1: the sheet also offers a body tap, an occupied tee and a capped transition, none of which has a
    ///     vacant end. Duct 6 is connected at both ends (to terminals 7 and 8) and its body passes 3 ft from the fan side's
    ///     open end 3:1; a fan static on the near unit is priced over it once a person accepts the tap.
    /// </summary>
    private static Graph Tapped() => Model()
        .Add(6, passes: true, type: 800, ports: [P(0, (10, 3, 0), [7], null), P(1, (10, -3, 0), [8], null)])
        .Add(7, passes: false, type: 600, ports: [P(0, (10, 30, 0), [6], null)])
        .Add(8, passes: false, type: 600, ports: [P(0, (10, -30, 0), [6], null)]);

    [Test]
    public void A_fully_connected_duct_beside_an_open_end_is_a_continuation_and_its_far_terminals_are_required() {
        var proposal = FromRead(Tapped());
        Assert.That(Judge(Tapped(), NearFanStatic, proposal), Is.Empty, "control: the fan's own read covers the tap and beyond");
        Assert.That(Codes(Judge(Tapped().Reread(7, "terminal 7 resized"), NearFanStatic, proposal)),
            Does.Contain($"{DuctGuardCodes.EvidenceStale}@element:7"), "a far terminal behind a body tap is a decision input");
        var nearOnly = Read(Tapped(), new DuctEvidenceRoots([100], [], [], [], Walk: true, Continue: false));
        Assert.That(Codes(Judge(Tapped(), NearFanStatic, nearOnly)), Does.Contain($"{DuctGuardCodes.ScopeUncovered}@element:7"));
    }

    [Test]
    public void A_floating_inline_part_that_leaves_its_duct_stales_the_ducts_inline_membership() {
        // The unit keeps only its connected port, so the damper inside duct 1 is more than the envelope from every open end.
        Graph Base() => Model().Remove(100).Add(100, passes: false, type: 900, cohort: 900, ports: [P(0, (0, 0, 0), [1], system: 50)]);
        var g = Base().Add(9, passes: true, type: 700, ports: [P(0, (2, 0, 0), [], null), P(1, (2.5, 0, 0), [], null)]).Inside(9, 1);
        var proposal = FromRead(g);
        Assert.That(Judge(g, NearFanStatic, proposal), Is.Empty, "control");
        // The damper is moved far off: the new walk never meets it, so only the duct's membership can tell.
        var moved = Base().Add(9, passes: true, type: 700, ports: [P(0, (2, 50, 0), [], null), P(1, (2.5, 50, 0), [], null)]);
        Assert.That(Codes(Judge(moved, NearFanStatic, proposal)), Does.Not.Contain("near:"), "no neighbourhood sees it go");
        Assert.That(Codes(Judge(moved, NearFanStatic, proposal)), Does.Contain($"{DuctGuardCodes.EvidenceStale}@inline:1"));
    }

    [Test]
    public void A_measured_only_subject_needs_the_live_measurement_not_the_proposals_word() {
        // A read claims a measured flow for an end the live scope does not measure (another element's key spelling, or
        // an element outside the door's scope): the decision cannot rest on the caller's evidence alone.
        var read = FromRead(Model());
        var claimed = DuctEvidence.Seal(read.Opening, read.Store, read.Bounds, read.Roots,
            read.Facts.ToDictionary(f => f.Subject, f => f.State).Concat([new KeyValuePair<string, string>("flow:0003:1", DuctEvidence.StateOf("0"))])
                .ToDictionary(kv => kv.Key, kv => kv.Value), read.Omissions);
        var findings = DuctEvidenceJudge.Judge(new DuctWriteExpect([claimed]), Opening, Store,
            DuctEvidenceScope.Capture(Model(), NearFanStatic, DuctEvidence.Authoritative), ["flow:0003:1"]);
        Assert.That(Codes(findings), Is.EqualTo($"{DuctGuardCodes.EvidenceUnusable}@flow:0003:1"));
    }

    /// <summary>
    ///     review-3 S3: unit 100 carries two valid instance statics. The proposal read and priced "ESP A"; a write that
    ///     targets "ESP B" (another slot override on the same request shape) meets a destination the proposal never read.
    /// </summary>
    private static Graph TwoStatics(params string[] slots) => Model().Slots(slots)
        .Destination(100, "ESP A", "instance:100 def=301 name=ESP A spec=hvacPressure storage=Double ro=False value=d0.5")
        .Destination(100, "ESP B", "instance:100 def=302 name=ESP B spec=hvacPressure storage=Double ro=False value=d0.25");

    [Test]
    public void A_write_that_switches_to_another_valid_slot_meets_a_destination_its_proposal_never_read() {
        var proposal = FromRead(TwoStatics("ESP A"));
        Assert.That(proposal.Facts.Select(f => f.Subject), Does.Contain("dest:100:ESP A"));
        Assert.That(Judge(TwoStatics("ESP A"), NearFanStatic, proposal), Is.Empty, "control: the same slot passes");
        Assert.That(Codes(Judge(TwoStatics("ESP B"), NearFanStatic, proposal)), Does.Contain($"{DuctGuardCodes.ScopeUncovered}@dest:100:ESP B"));
    }

    [Test]
    public void A_slot_whose_resolved_destination_changes_stales_it() {
        var proposal = FromRead(TwoStatics("ESP A"));
        // Same name, same value: the static became read-only (a formula now drives it).
        var formula = TwoStatics("ESP A").Destination(100, "ESP A", "instance:100 def=301 name=ESP A spec=hvacPressure storage=Double ro=True value=d0.5");
        Assert.That(Codes(Judge(formula, NearFanStatic, proposal)), Is.EqualTo($"{DuctGuardCodes.EvidenceStale}@dest:100:ESP A"));
    }

    [Test]
    public void A_per_row_slot_named_directly_is_measured_with_its_colon() {
        // A terminal flow row names `revit:Flow`; the door measures that destination directly (DuctWritePreflight).
        var g = Model().Slots("revit:Flow").Destination(5, "revit:Flow", "instance:5 builtin=RBS_DUCT_FLOW_PARAM ro=True value=d0");
        var proposal = FromRead(g);
        var live = DuctEvidenceScope.Subjects(g, ["dest:5:revit:Flow"]);
        Assert.That(live.Facts["dest:5:revit:Flow"], Is.EqualTo(proposal.Facts.Single(f => f.Subject == "dest:5:revit:Flow").State));
        Assert.That(DuctEvidenceJudge.Judge(new DuctWriteExpect([proposal]), Opening, Store, live), Is.Empty);
        var other = FromRead(Model());
        Assert.That(Codes(DuctEvidenceJudge.Judge(new DuctWriteExpect([other]), Opening, Store, live)),
            Is.EqualTo($"{DuctGuardCodes.ScopeUncovered}@dest:5:revit:Flow"), "a read under other slots never measured it");
    }

    [Test]
    public void The_digest_is_canonical_and_seals_every_field() {
        var a = FromRead(Model());
        var b = FromRead(Model());
        Assert.That(b.Digest, Is.EqualTo(a.Digest), "two reads of an unchanged model are byte-identical");
        var truncated = a with { Facts = a.Facts.Skip(1).ToList() };
        Assert.That(Codes(DuctEvidenceJudge.Judge(new DuctWriteExpect([truncated]), Opening, Store, new DuctEvidenceCapture(new Dictionary<string, string>(), []))),
            Is.EqualTo($"{DuctGuardCodes.EvidenceAltered}@expect.reads[0]"));
        var widened = DuctEvidence.Seal(a.Opening, a.Store, new DuctEvidenceBounds(36, 5000), a.Roots, a.Facts.ToDictionary(f => f.Subject, f => f.State), []);
        Assert.That(DuctEvidenceJudge.Judge(new DuctWriteExpect([widened]), Opening, Store, new DuctEvidenceCapture(new Dictionary<string, string>(), []))
            .Select(f => f.Code), Is.EqualTo(new[] { DuctGuardCodes.BoundsMismatch }));
    }

    [Test]
    public void Missing_malformed_conflicting_and_stale_store_evidence_each_refuse() {
        var none = new DuctEvidenceCapture(new Dictionary<string, string>(), []);
        Assert.That(Codes(DuctEvidenceJudge.Judge(null, Opening, Store, none)), Is.EqualTo($"{DuctGuardCodes.ExpectMissing}@expect"));
        Assert.That(Codes(DuctEvidenceJudge.Judge(new DuctWriteExpect([null!]), Opening, Store, none)),
            Is.EqualTo($"{DuctGuardCodes.EvidenceMalformed}@expect.reads[0]"));
        var read = FromRead(Model());
        var badState = read with { Facts = [new DuctEvidenceFact("element:1", "zero")] };
        Assert.That(DuctEvidenceJudge.Judge(new DuctWriteExpect([badState]), Opening, Store, none).Single().Code, Is.EqualTo(DuctGuardCodes.EvidenceMalformed));
        var other = FromRead(Model().Reread(1, "duct resized"));
        Assert.That(DuctEvidenceJudge.Judge(new DuctWriteExpect([read, other]), Opening, Store, none).Select(f => f.Code).Distinct(),
            Is.EqualTo(new[] { DuctGuardCodes.EvidenceConflict }));
        Assert.That(Codes(DuctEvidenceJudge.Judge(new DuctWriteExpect([read]), Opening, "0123456789ab", none)), Is.EqualTo($"{DuctGuardCodes.StoreStale}@store"));
        Assert.That(DuctEvidenceJudge.Judge(new DuctWriteExpect([read]), null, Store, none).Select(f => f.Code), Is.EqualTo(new[] { DuctGuardCodes.DocumentUnavailable }));
    }

    [Test]
    public void A_store_only_write_depends_on_its_opening_and_store_alone() {
        var roster = Read(Model(), DuctEvidenceRoots.None);
        Assert.That(roster.Facts, Is.Empty);
        Assert.That(Judge(Model().Reread(5, "anything"), DuctEvidenceRoots.None, roster), Is.Empty);
    }

    [Test]
    public void Unset_zero_and_absent_are_different_readings() {
        Assert.That(DuctEvidence.StateOf("values 5=unset"), Is.Not.EqualTo(DuctEvidence.StateOf("values 5=d0")));
        Assert.That(DuctEvidence.StateOf("values "), Is.Not.EqualTo(DuctEvidence.StateOf("values 5=unset")));
        var gone = Model().Remove(5);
        Assert.That(DuctEvidenceScope.Capture(gone, NearFanStatic, DuctEvidence.Authoritative).Facts["element:5"], Is.EqualTo(DuctEvidence.Absent));
    }

    /// <summary>
    ///     A plain duct graph: elements with typed ports at points. Near and continuation answers come from those points,
    ///     the way Revit's bounding-box collector and vacant-connector check answer them.
    /// </summary>
    private sealed class Graph : IDuctEvidenceModel {
        private sealed record Port(int Index, (double X, double Y, double Z) At, long[] Peers, long? System, string? Flow, string Partners = "", bool Broken = false);
        private sealed record Node(long Id, bool Passes, long? Type, long? Cohort, string Text, List<Port> Ports, bool Broken = false);
        private readonly Dictionary<long, Node> nodes = new();
        private readonly Dictionary<long, string> systems = new();
        private readonly Dictionary<long, string> types = new();
        private readonly Dictionary<long, long> inside = new();
        private readonly Dictionary<(long, string), string> destinations = new();
        private readonly List<string> slots = [];

        /// <summary>The slots this model's reader names (DuctEvidenceModel's slots): every element reads each one.</summary>
        public Graph Slots(params string[] names) { this.slots.AddRange(names); return this; }

        /// <summary>What a slot resolves to on one element; a slot it lacks resolves to nothing ("none").</summary>
        public Graph Destination(long id, string slot, string text) { this.destinations[(id, slot)] = text; return this; }

        public Graph Add(long id, bool passes, long type, (int, (double, double, double), long[], long?, string?)[] ports, long? cohort = null) {
            this.nodes[id] = new Node(id, passes, type, cohort, $"element {id}",
                ports.Select(p => new Port(p.Item1, p.Item2, p.Item3, p.Item4, p.Item5)).ToList());
            return this;
        }

        public Graph System(long id, string text) { this.systems[id] = text; return this; }
        public Graph Type(long id, string text) { this.types[id] = text; return this; }
        public Graph Reread(long id, string text) { this.nodes[id] = this.nodes[id] with { Text = text }; return this; }
        public Graph Remove(long id) { this.nodes.Remove(id); return this; }
        public Graph Unreadable(long id) { this.nodes[id] = this.nodes[id] with { Broken = true }; return this; }
        public Graph Inside(long part, long duct) { this.inside[part] = duct; return this; }

        public Graph Move(long id, (double, double, double) to) {
            var n = this.nodes[id];
            this.nodes[id] = n with { Ports = n.Ports.Select(p => p with { At = to }).ToList() };
            return this;
        }

        public Graph Repeer(long id, int index, long[] peers) {
            var n = this.nodes[id];
            this.nodes[id] = n with { Ports = n.Ports.Select(p => p.Index == index ? p with { Peers = peers } : p).ToList() };
            return this;
        }

        public Graph Flow(long id, int index, string? flow) {
            var n = this.nodes[id];
            this.nodes[id] = n with { Ports = n.Ports.Select(p => p.Index == index ? p with { Flow = flow } : p).ToList() };
            return this;
        }

        /// <summary>The system of the connector joined to a port, as the Revit reading binds it: null is a partner in no system; failing is Revit refusing to say.</summary>
        public Graph PartnerSystem(long id, int index, long? system, bool failing = false) {
            var n = this.nodes[id];
            this.nodes[id] = n with { Ports = n.Ports.Select(p => p.Index == index ? p with { Partners = $"@{system}", Broken = failing } : p).ToList() };
            return this;
        }

        public DuctEvidenceElement? Element(long id) =>
            !this.nodes.TryGetValue(id, out var n)
                ? null
                : new DuctEvidenceElement(id, n.Passes, n.Type, n.Cohort,
                    n.Broken ? DuctReading.Failed("Revit refused the read") : DuctReading.Value(n.Text),
                    n.Ports.Select(p => new DuctEvidencePort(p.Index,
                        p.Broken ? DuctReading.Failed("Revit could not say which system a partner connector is in")
                            : DuctReading.Value($"{p.At}/{string.Join("|", p.Peers)}/{p.System}/partners={p.Partners}"),
                        p.Flow is null ? DuctReading.Withhold("network-based calculations") : DuctReading.Value(p.Flow),
                        p.Peers, p.System, Vacant: p.Peers.Length == 0)).ToList(),
                    this.slots.Select(slot => new DuctEvidenceDestination(slot, this.Destination(id, slot)!)).ToList());

        public DuctReading? Destination(long id, string slot) =>
            !this.nodes.ContainsKey(id) ? null : DuctReading.Value(this.destinations.TryGetValue((id, slot), out var d) ? d : "none");

        public IReadOnlyDictionary<DuctEnd, DuctEvidenceNear> Near(IReadOnlyCollection<DuctEnd> ends, double envelopeIn) {
            var reach = envelopeIn / 12;
            static double Dist((double X, double Y, double Z) a, (double X, double Y, double Z) b) =>
                Math.Sqrt(Math.Pow(a.X - b.X, 2) + Math.Pow(a.Y - b.Y, 2) + Math.Pow(a.Z - b.Z, 2));
            return ends.ToDictionary(end => end, end => {
                var at = this.nodes[end.Element].Ports.Single(p => p.Index == end.Connector).At;
                var hits = this.nodes.Values.Where(n => n.Ports.Any(p => Dist(p.At, at) <= reach + 1)).Select(n => n.Id).ToList();
                return new DuctEvidenceNear(hits);
            });
        }

        /// <summary>Type 800 is the duct type: each walked duct lists the floating parts inside it.</summary>
        public IReadOnlyDictionary<long, IReadOnlyList<long>?> Inline(IReadOnlyCollection<long> walked) =>
            walked.Where(id => this.nodes.TryGetValue(id, out var n) && n.Type == 800).ToDictionary(id => id,
                id => (IReadOnlyList<long>?)this.inside.Where(kv => kv.Value == id).Select(kv => kv.Key).ToList());

        public DuctReading? System(long id) => this.systems.TryGetValue(id, out var s) ? DuctReading.Value(s) : null;

        public DuctReading? Type(long id) => this.types.TryGetValue(id, out var t) ? DuctReading.Value(t) : null;

        public IReadOnlyList<long>? Cohort(long typeId) =>
            this.nodes.Values.Where(n => n.Cohort == typeId).Select(n => n.Id).OrderBy(id => id).ToList();
    }
}
