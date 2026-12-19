using System.Text.RegularExpressions;
using Autodesk.Revit.DB.Mechanical;
using Autodesk.Revit.DB.Structure;
using Pe.Revit.Extensions.FamDocument;
using Pe.Revit.Global.Lib.Mep;
using Pe.Shared.RevitData.Ducts;

namespace Pe.Revit.Tests.Proofs;

/// <summary>
///     The native duct write preflight on a real document (raze MAP R4, wave/R4/decision.md). Each proposal is a real
///     `ducts.snapshot` read of the kind the product makes (`from` for a fan, `systems` for a heal or an assignment);
///     the door derives its own scope from the request and the live model and refuses, before any change, a scope the
///     proposal did not measure or measured differently. Every refusal is checked for zero mutation in plan and apply.
///     A <see cref="Restamp" />ed proposal keeps its old measurements under the opening the model has now: the opening
///     and revision fence (the dispatcher's, repeated natively) then passes, so only the measured comparison can refuse.
///     That is how a change the revision does not see is stood in for, and how the native leg is proven apart from the
///     dispatcher's. The fixtures are built in code from the year's Mechanical-Default template.
/// </summary>
[TestFixture]
public sealed class DuctWriteGuardProofTests {
    private const string TypeStatic = "PE_M_Fan_ExternalStaticPressure";
    private const string InstanceStatic = "PE_Test_InstanceStatic";
    private const string OtherInstanceStatic = "PE_Test_InstanceStaticB";
    private static readonly string[] Homes = ["ductLosses", "ductLossResults", "specificCoefficient", "specificLoss"];

    [Test]
    public void A_near_fan_write_refuses_until_its_proposal_measured_the_disconnected_far_side_and_then_writes(UIApplication uiapp) {
        // No operation runs in a test, so it names the homes it writes for the write door.
        using var homes = Pe.Shared.Product.HomeDoor.Enter("test", Homes);
        var doc = Project(uiapp.Application);
        try {
            var f = Build(uiapp, doc);
            var request = Static(doc, InstanceStatic, (f.One, 0.8));
            // A caller that lists every element connected to the fan, and no bridge or far target.
            var near = Read(doc, new DuctSnapshotSelector(DuctSelectorKind.Ids, Ids: [f.One.Id.Value(), f.Duct.Id.Value()]), request.Slots);
            Assert.That(near.Opening, Is.Not.Null, "the SDK identifies a new project document; every leg below rests on it");
            Assert.That(near.Facts.Select(x => x.Subject), Has.None.StartsWith($"element:{f.Far.Id.Value()}"));
            RefusedApply(doc, request with { Expect = new DuctWriteExpect([near]) }, $"[scope-uncovered] element:{f.Far.Id.Value()}:");

            // The fan's own `from` read reaches the far duct through its open end, with no caller list.
            var clean = Read(doc, new DuctSnapshotSelector(DuctSelectorKind.From, UnitId: f.One.Id.Value()), request.Slots);
            Assert.That(clean.Facts.Select(x => x.Subject), Contains.Item($"element:{f.Far.Id.Value()}"));
            Assert.That(clean.Omissions, Is.Empty);
            var written = DuctApplier.Apply(doc, request with { Expect = new DuctWriteExpect([clean]) }, false).Writes.Single(w => w.Kind == "equipment");
            Assert.That(written.Outcome, Is.EqualTo("written"), written.Reason);
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(doc);
        }
    }

    [Test]
    public void A_far_side_change_refuses_by_the_native_comparison_alone_and_the_change_survives(UIApplication uiapp) {
        using var homes = Pe.Shared.Product.HomeDoor.Enter("test", Homes);
        var doc = Project(uiapp.Application);
        try {
            var f = Build(uiapp, doc);
            var request = Static(doc, InstanceStatic, (f.One, 0.8));
            var proposed = Read(doc, new DuctSnapshotSelector(DuctSelectorKind.From, UnitId: f.One.Id.Value()), request.Slots);
            Edit(doc, "move the far duct by hand", () => ElementTransformUtils.MoveElement(doc, f.Far.Id, new XYZ(0.1, 0, 0)));

            // As sent: the native fence repeats the dispatcher's opening and revision check, when the revision moved.
            var plain = DuctApplier.Apply(doc, request with { Expect = new DuctWriteExpect([proposed]) }, true).Writes.First();
            var now = Restamp(proposed, doc);
            TestContext.Out.WriteLine($"revision {proposed.Opening!.Revision} -> {now.Opening!.Revision}: {plain.Reason}");
            Assert.That(plain.Outcome, Is.EqualTo("refused"));
            if (now.Opening.Revision != proposed.Opening.Revision) Assert.That(plain.Reason, Does.Contain("[document-changed]"));

            // Restamped: only the far duct's measured state refuses; the hand move is kept and nothing else changes.
            var reason = RefusedApply(doc, request with { Expect = new DuctWriteExpect([now]) }, $"[evidence-stale] element:{f.Far.Id.Value()}:");
            Assert.That(reason, Does.Not.Contain("[document-changed]"));
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(doc);
        }
    }

    [Test]
    public void Dropping_one_measured_fact_from_clean_matching_evidence_refuses_that_fact_alone(UIApplication uiapp) {
        using var homes = Pe.Shared.Product.HomeDoor.Enter("test", Homes);
        var doc = Project(uiapp.Application);
        try {
            var f = Build(uiapp, doc);
            var request = Static(doc, InstanceStatic, (f.One, 0.8));
            var clean = Read(doc, new DuctSnapshotSelector(DuctSelectorKind.From, UnitId: f.One.Id.Value()), request.Slots);
            Assert.That(DuctWritePreflight.Refusal(doc, request with { Expect = new DuctWriteExpect([clean]) }), Is.Null,
                "N1 starts from evidence the preflight accepts");
            var subject = $"flow:{f.Far.Id.Value()}:{DuctSnapshots.HvacConnectors(f.Far).OrderBy(c => c.Id).First().Id}";
            var facts = clean.Facts.Where(x => x.Subject != subject).ToDictionary(x => x.Subject, x => x.State);
            Assert.That(facts, Has.Count.EqualTo(clean.Facts.Count - 1), $"the clean read measured {subject}");
            var dropped = DuctEvidence.Seal(clean.Opening, clean.Store, clean.Bounds, clean.Roots, facts, clean.Omissions);
            var reason = RefusedApply(doc, request with { Expect = new DuctWriteExpect([dropped]) }, $"[scope-uncovered] {subject}:");
            Assert.That(Regex.Matches(reason, @"\[[a-z-]+\] ").Count, Is.EqualTo(1), reason);
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(doc);
        }
    }

    [Test]
    public void A_moved_target_refuses_natively_with_the_current_opening_and_its_neighbours_stay(UIApplication uiapp) {
        using var homes = Pe.Shared.Product.HomeDoor.Enter("test", Homes);
        var doc = Project(uiapp.Application);
        try {
            var f = Build(uiapp, doc);
            var request = Static(doc, InstanceStatic, (f.One, 0.8));
            var proposed = Read(doc, new DuctSnapshotSelector(DuctSelectorKind.From, UnitId: f.One.Id.Value()), request.Slots);
            Edit(doc, "rotate the written unit by hand", () =>
                ElementTransformUtils.RotateElement(doc, f.One.Id, Line.CreateBound(new XYZ(40, 0, 0), new XYZ(40, 0, 1)), 0.01));
            var reason = RefusedApply(doc, request with { Expect = new DuctWriteExpect([Restamp(proposed, doc)]) },
                $"[evidence-stale] element:{f.One.Id.Value()}:");
            Assert.That(reason, Does.Not.Contain("[document-changed]"));
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(doc);
        }
    }

    /// <summary>
    ///     review-3 S3: the unit carries two valid instance statics. A proposal read and priced one; a write that names the
    ///     other on the same unit meets a destination the proposal never read. Reading under the other slot passes.
    /// </summary>
    [Test]
    public void A_write_naming_another_valid_static_slot_refuses_until_a_read_resolved_that_slot(UIApplication uiapp) {
        using var homes = Pe.Shared.Product.HomeDoor.Enter("test", Homes);
        var doc = Project(uiapp.Application);
        try {
            var f = Build(uiapp, doc);
            var priced = Static(doc, InstanceStatic, (f.One, 0.8));
            var proposed = Read(doc, new DuctSnapshotSelector(DuctSelectorKind.From, UnitId: f.One.Id.Value()), priced.Slots);
            Assert.That(proposed.Facts.Select(x => x.Subject), Contains.Item($"dest:{f.One.Id.Value()}:{InstanceStatic}"));
            Assert.That(DuctWritePreflight.Refusal(doc, priced with { Expect = new DuctWriteExpect([proposed]) }), Is.Null, "control: the priced slot passes");
            var switched = Static(doc, OtherInstanceStatic, (f.One, 0.8));
            var reason = RefusedApply(doc, switched with { Expect = new DuctWriteExpect([proposed]) }, $"[scope-uncovered] dest:{f.One.Id.Value()}:{OtherInstanceStatic}:");
            Assert.That(Regex.Matches(reason, @"\[[a-z-]+\] ").Count, Is.EqualTo(1), reason);
            var reread = Read(doc, new DuctSnapshotSelector(DuctSelectorKind.From, UnitId: f.One.Id.Value()), switched.Slots);
            Assert.That(DuctWritePreflight.Refusal(doc, switched with { Expect = new DuctWriteExpect([reread]) }), Is.Null, "a read under the written slot passes");
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(doc);
        }
    }

    [Test]
    public void A_type_owned_static_needs_every_peer_measured_and_a_new_peer_refuses(UIApplication uiapp) {
        using var homes = Pe.Shared.Product.HomeDoor.Enter("test", Homes);
        var doc = Project(uiapp.Application);
        try {
            var f = Build(uiapp, doc);
            var request = Static(doc, TypeStatic, (f.One, 0.9), (f.Peer, 0.9));
            var own = Read(doc, new DuctSnapshotSelector(DuctSelectorKind.From, UnitId: f.One.Id.Value()), request.Slots);
            Assert.That(own.Facts.Select(x => x.Subject), Contains.Item($"cohort:{f.Type.Id.Value()}"), "a unit's read measures who shares its type");
            RefusedApply(doc, request with { Expect = new DuctWriteExpect([own]) }, $"[scope-uncovered] element:{f.Peer.Id.Value()}:");

            // The product's shape: the fan's read and each peer's own `from` read.
            var peer = Read(doc, new DuctSnapshotSelector(DuctSelectorKind.From, UnitId: f.Peer.Id.Value()), request.Slots);
            Assert.That(DuctWritePreflight.Refusal(doc, request with { Expect = new DuctWriteExpect([own, peer]) }), Is.Null);

            FamilyInstance third = null!;
            Edit(doc, "place a third unit of the type", () =>
                third = doc.Create.NewFamilyInstance(new XYZ(200, 0, 0), f.Type, Level(doc), StructuralType.NonStructural));
            RefusedApply(doc, request with { Expect = new DuctWriteExpect([Restamp(own, doc), Restamp(peer, doc)]) },
                $"[evidence-stale] cohort:{f.Type.Id.Value()}:");

            // Clean control: every unit of the type named, each read by its own `from` read.
            var all = Static(doc, TypeStatic, (f.One, 0.9), (f.Peer, 0.9), (third, 0.9));
            var reads = new[] { f.One, f.Peer, third }.Select(u => Read(doc, new DuctSnapshotSelector(DuctSelectorKind.From, UnitId: u.Id.Value()), all.Slots)).ToList();
            var planned = DuctApplier.Apply(doc, all with { Expect = new DuctWriteExpect(reads) }, true).Writes.Where(w => w.Kind == "equipment").ToList();
            Assert.That(planned.Select(w => w.Outcome), Is.All.EqualTo("planned"), string.Join("; ", planned.Select(w => w.Reason)));
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(doc);
        }
    }

    [Test]
    public void An_assignment_passes_an_unrelated_port_change_and_refuses_a_change_to_its_own_port(UIApplication uiapp) {
        var doc = Project(uiapp.Application);
        try {
            var f = Build(uiapp, doc);
            var system = f.Duct.MEPSystem as MechanicalSystem ?? throw new AssertionException("the unit's duct has no duct system");
            var request = new DuctAssignFanRequest(system.Id.Value(), f.One.Id.Value());
            var proposed = Read(doc, new DuctSnapshotSelector(DuctSelectorKind.Systems, SystemIds: [system.Id.Value()]));
            var planned = DuctFanAssigner.Assign(doc, request with { Expect = new DuctWriteExpect([proposed]) }, true);
            Assert.That(planned.Outcome, Is.EqualTo("planned"), planned.Reason);

            var back = Port(f.One, DuctSystemType.ReturnAir);
            Edit(doc, "connect a return duct to the unit's other port", () =>
                Duct.Create(doc, RoundType(doc), Level(doc).Id, back, back.Origin + new XYZ(8, 0, 0)));
            var unrelated = DuctFanAssigner.Assign(doc, request with { Expect = new DuctWriteExpect([Restamp(proposed, doc)]) }, true);
            Assert.That(unrelated.Outcome, Is.EqualTo("planned"), unrelated.Reason);

            var fresh = Read(doc, new DuctSnapshotSelector(DuctSelectorKind.Systems, SystemIds: [system.Id.Value()]));
            var assigned = DuctFanAssigner.Assign(doc, request with { Expect = new DuctWriteExpect([fresh]) }, false);
            Assert.That(assigned.Outcome, Is.EqualTo("assigned"), assigned.Reason);

            var after = Read(doc, new DuctSnapshotSelector(DuctSelectorKind.Systems, SystemIds: [system.Id.Value()]));
            var supply = Port(f.One, DuctSystemType.SupplyAir);
            Edit(doc, "disconnect the unit's supply port by hand", () => {
                foreach (var peer in MepConnectors.Peers(supply, Domain.DomainHvac).ToList()) supply.DisconnectFrom(peer);
            });
            var before = State(doc);
            foreach (var preview in new[] { true, false }) {
                var refused = DuctFanAssigner.Assign(doc, request with { Expect = new DuctWriteExpect([Restamp(after, doc)]) }, preview);
                Assert.Multiple(() => {
                    Assert.That(refused.Outcome, Is.EqualTo("refused"));
                    Assert.That(refused.Reason, Does.Contain($"[evidence-stale] port:{f.One.Id.Value()}:{supply.Id}:"));
                    Assert.That(State(doc), Is.EqualTo(before), $"a refused assignment {(preview ? "preview" : "apply")} changed the document");
                });
            }
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(doc);
        }
    }

    /// <summary>
    ///     The assigner picks a unit port that is in no system by the system of each connector joined to it. Here the
    ///     unit's +X port is joined to a two-port partner unit whose -X connector is the system's and whose +X connector
    ///     is another's; the unit's -X port (same class) runs to an unrelated system's duct. Swapping which of the
    ///     partner's connectors is in the system keeps every element id, every peer id and the system's member set the
    ///     same, yet changes the port the assigner would pick: the bound partner membership refuses it.
    /// </summary>
    [Test]
    public void An_assignment_refuses_a_membership_only_change_on_a_multiport_partner_and_a_clean_unrelated_partner_does_not_block(UIApplication uiapp) {
        var doc = Project(uiapp.Application);
        try {
            var twin = UnitType(uiapp, doc, "GuardProofTwin", false,
                (p => p.FaceNormal.X > 0.99, DuctSystemType.SupplyAir, FlowDirectionType.Out),
                (p => p.FaceNormal.X < -0.99, DuctSystemType.SupplyAir, FlowDirectionType.Out));
            FamilyInstance unit = null!, partner = null!;
            MechanicalSystem system = null!, onward = null!;
            Connector Facing(Element e, double x) => DuctSnapshots.HvacConnectors(e).Single(c => c.CoordinateSystem.BasisZ.X * x > 0.99);
            Edit(doc, "join the unit to a two-port partner and give each side a system", () => {
                unit = doc.Create.NewFamilyInstance(XYZ.Zero, twin, Level(doc), StructuralType.NonStructural);
                partner = doc.Create.NewFamilyInstance(new XYZ(2, 0, 0), twin, Level(doc), StructuralType.NonStructural);
                doc.Regenerate();
                Facing(unit, 1).ConnectTo(Facing(partner, -1));
                var back = Facing(unit, -1);
                _ = Duct.Create(doc, RoundType(doc), Level(doc).Id, back, back.Origin + new XYZ(-8, 0, 0));
                var ahead = Facing(partner, 1);
                _ = Duct.Create(doc, RoundType(doc), Level(doc).Id, ahead, ahead.Origin + new XYZ(8, 0, 0));
                doc.Regenerate();
                onward = (MechanicalSystem)Facing(partner, 1).MEPSystem;
                var joined = Facing(partner, -1);
                if (joined.MEPSystem is MechanicalSystem held) held.Remove(Set(joined));
                system = doc.Create.NewMechanicalSystem(null, Set(joined), DuctSystemType.SupplyAir);
                if (Facing(unit, 1).MEPSystem is MechanicalSystem own) own.Remove(Set(Facing(unit, 1)));
            });
            long? SystemOf(Connector c) => DuctFanAssigner.SystemOf(c);
            var (port, other) = (Facing(unit, 1), Facing(unit, -1));
            Assert.Multiple(() => {
                Assert.That(SystemOf(port), Is.Null, "fixture premise: the unit's +X port is in no system");
                Assert.That(SystemOf(Facing(partner, -1)), Is.EqualTo(system.Id.Value()), "fixture premise: the partner's joined connector is the system's");
                Assert.That(SystemOf(Facing(partner, 1)), Is.EqualTo(onward.Id.Value()), "fixture premise: the partner's other connector is another system's");
                Assert.That(DuctFanAssigner.Partners(other).Select(SystemOf), Has.None.EqualTo(system.Id.Value()), "fixture premise: the same-class -X partner is unrelated");
            });
            var request = new DuctAssignFanRequest(system.Id.Value(), unit.Id.Value());
            // The system's own read, and a read of the unit (the system's members are the partner alone).
            DuctEvidence[] Reads() => [
                Read(doc, new DuctSnapshotSelector(DuctSelectorKind.Systems, SystemIds: [system.Id.Value()])),
                Read(doc, new DuctSnapshotSelector(DuctSelectorKind.Ids, Ids: [unit.Id.Value()]))
            ];
            var proposed = Reads();
            var planned = DuctFanAssigner.Assign(doc, request with { Expect = new DuctWriteExpect(proposed) }, true);
            Assert.That(planned.Outcome, Is.EqualTo("planned"), "the clean unrelated same-class partner does not block: " + planned.Reason);
            Assert.That(planned.Connector, Is.EqualTo(port.Id));

            string Members(MechanicalSystem m) => string.Join(",", m.Elements.Cast<Element>().Select(e => e.Id.Value()).OrderBy(i => i));
            string Peers() => string.Join(",", DuctSnapshots.HvacConnectors(unit).SelectMany(c => MepConnectors.Peers(c, Domain.DomainHvac)).Select(c => c.Owner.Id.Value()).OrderBy(i => i));
            var (members, peers) = (Members(system), Peers());
            Edit(doc, "swap which partner connector is in the system", () => {
                var (joined, ahead) = (Facing(partner, -1), Facing(partner, 1));
                onward.Remove(Set(ahead));
                system.Add(Set(ahead));
                system.Remove(Set(joined));
                onward.Add(Set(joined));
            });
            Assert.Multiple(() => {
                Assert.That(SystemOf(Facing(partner, 1)), Is.EqualTo(system.Id.Value()), "fixture premise: the membership swapped");
                Assert.That(Members(system), Is.EqualTo(members), "fixture premise: the system's member set is unchanged");
                Assert.That(Peers(), Is.EqualTo(peers), "fixture premise: the unit's physical partners are unchanged");
                Assert.That(SystemOf(port), Is.Null, "fixture premise: the unit's own port is still in no system");
            });
            var before = State(doc);
            foreach (var preview in new[] { true, false }) {
                var refused = DuctFanAssigner.Assign(doc, request with { Expect = new DuctWriteExpect(proposed.Select(r => Restamp(r, doc)).ToList()) }, preview);
                Assert.Multiple(() => {
                    Assert.That(refused.Outcome, Is.EqualTo("refused"));
                    Assert.That(refused.Reason, Does.Contain($"[evidence-stale] port:{unit.Id.Value()}:{port.Id}:"));
                    Assert.That(refused.Reason, Does.Not.Contain($"port:{unit.Id.Value()}:{other.Id}:"), "the unrelated partner's port is unchanged");
                    Assert.That(State(doc), Is.EqualTo(before), $"a refused assignment {(preview ? "preview" : "apply")} changed the document");
                });
            }
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(doc);
        }
    }

    private static ConnectorSet Set(Connector c) {
        var set = new ConnectorSet();
        set.Insert(c);
        return set;
    }

    [Test]
    public void A_heal_refuses_a_changed_facing_neighbour_and_caps_only_on_a_measured_flow_and_a_local_rule(UIApplication uiapp) {
        var doc = Project(uiapp.Application);
        try {
            var (left, right) = DuctHealPinnedProofTests.Ring(doc);
            // A loose stub facing the gap, connected to nothing: the heal's neighbourhood, not its walk.
            Duct stub = null!;
            Edit(doc, "draw a loose stub by the gap", () =>
                stub = Duct.Create(doc, left.MEPSystem!.GetTypeId(), left.GetTypeId(), Level(doc).Id, new XYZ(10.1, 1.5, 10), new XYZ(10.1, 4, 10)));
            var (a, b) = (DuctHealPinnedProofTests.End(left, new XYZ(10, 0, 10)), DuctHealPinnedProofTests.End(right, new XYZ(10.2, 0, 10)));
            var join = new DuctHealRequest([
                new DuctHealGroup("ring", [new DuctHealItem("gap", DuctHealKind.Join, DuctHealPinnedProofTests.Key(a), DuctHealPinnedProofTests.Key(b))])
            ]);
            var systemId = left.MEPSystem!.Id.Value();
            DuctEvidence Ring() => Read(doc, new DuctSnapshotSelector(DuctSelectorKind.Systems, SystemIds: [systemId]));
            var proposed = Ring();
            Assert.That(DuctWritePreflight.Refusal(doc, join with { Expect = new DuctWriteExpect([proposed]) }), Is.Null, "the systems read covers the heal");
            Assert.That(proposed.Facts.Select(x => x.Subject), Contains.Item($"element:{stub.Id.Value()}"), "the stub is measured as the gap's neighbour");

            Edit(doc, "move the stub by hand", () => ElementTransformUtils.MoveElement(doc, stub.Id, new XYZ(0, 0.2, 0)));
            RefusedHeal(doc, join with { Expect = new DuctWriteExpect([Restamp(proposed, doc)]) }, $"[evidence-stale] element:{stub.Id.Value()}:");

            var capKey = DuctHealPinnedProofTests.Key(a);
            var cap = new DuctHealRequest([new DuctHealGroup("ring", [new DuctHealItem("cap", DuctHealKind.Cap, capKey)])]);
            // The healer parses `0<id>:<connector>` to the same connector, so the guard measures the same canonical flow.
            var padded = new DuctHealRequest([new DuctHealGroup("ring", [new DuctHealItem("cap", DuctHealKind.Cap, "0" + capKey)])]);
            Assert.That(DuctWritePreflight.EndKey("0" + capKey), Is.EqualTo(capKey));
            if (DuctSnapshots.NetworkCalculations(doc)) {
                // Network-based calculations make the end's flow unsafe to read, so it is withheld and cannot support a cap.
                RefusedHeal(doc, cap with { Expect = new DuctWriteExpect([Ring()]) }, $"[evidence-unusable] flow:{capKey}:");
                RefusedHeal(doc, padded with { Expect = new DuctWriteExpect([Ring()]) }, $"[evidence-unusable] flow:{capKey}:");
                return;
            }
            var type = (DuctType)doc.GetElement(left.GetTypeId());
            Assert.That(type.RoutingPreferenceManager.GetNumberOfRules(RoutingPreferenceRuleGroupType.Caps), Is.GreaterThan(0),
                "the template's round duct type carries a Caps rule");
            var capped = DuctHealer.Heal(doc, cap with { Expect = new DuctWriteExpect([Ring()]) }, true).Groups.Single();
            Assert.That(capped.Outcome, Is.EqualTo("planned"), capped.Reason ?? capped.Items.Single().Reason);
            var paddedPlan = DuctHealer.Heal(doc, padded with { Expect = new DuctWriteExpect([Ring()]) }, true).Groups.Single();
            Assert.That(paddedPlan.Outcome, Is.EqualTo("planned"), "the padded end's canonical flow is measured: " + (paddedPlan.Reason ?? paddedPlan.Items.Single().Reason));

            Edit(doc, "give the end's duct a type with no Caps rule", () => {
                var bare = (DuctType)type.Duplicate("Guard proof capless");
                while (bare.RoutingPreferenceManager.GetNumberOfRules(RoutingPreferenceRuleGroupType.Caps) > 0)
                    bare.RoutingPreferenceManager.RemoveRule(RoutingPreferenceRuleGroupType.Caps, 0);
                left.ChangeTypeId(bare.Id);
            });
            var before = State(doc);
            var refused = DuctHealer.Heal(doc, cap with { Expect = new DuctWriteExpect([Ring()]) }, true).Groups.Single();
            Assert.Multiple(() => {
                // Every item refused its own check, so the group is empty (DuctHealer: "no item passed its checks").
                Assert.That(refused.Outcome, Is.EqualTo("empty"));
                Assert.That(refused.Items.Single().Outcome, Is.EqualTo("refused"));
                Assert.That(refused.Items.Single().Reason, Does.Contain("carries a Caps routing rule; a person picks the cap"));
                Assert.That(State(doc), Is.EqualTo(before));
            });
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(doc);
        }
    }

    /// <summary>A unit with a supply duct up from it and a disconnected far duct two inches past that duct's top; a peer unit of the same type far off, with its own duct.</summary>
    private sealed record Fans(FamilyInstance One, Duct Duct, Duct Far, FamilyInstance Peer, FamilySymbol Type);

    private static Fans Build(UIApplication ui, Document doc) {
        var symbol = UnitType(ui, doc, "GuardProofUnit", true,
            (p => p.FaceNormal.Z > 0.99, DuctSystemType.SupplyAir, FlowDirectionType.Out),
            (p => p.FaceNormal.X > 0.99, DuctSystemType.ReturnAir, FlowDirectionType.In));
        FamilyInstance one = null!, peer = null!;
        Duct duct = null!, far = null!;
        Edit(doc, "place the units and their ducts", () => {
            one = doc.Create.NewFamilyInstance(new XYZ(40, 0, 0), symbol, Level(doc), StructuralType.NonStructural);
            peer = doc.Create.NewFamilyInstance(new XYZ(120, 0, 0), symbol, Level(doc), StructuralType.NonStructural);
            doc.Regenerate();
            var port = Port(one, DuctSystemType.SupplyAir);
            duct = Duct.Create(doc, RoundType(doc), Level(doc).Id, port, port.Origin + new XYZ(0, 0, 8));
            var peerPort = Port(peer, DuctSystemType.SupplyAir);
            _ = Duct.Create(doc, RoundType(doc), Level(doc).Id, peerPort, peerPort.Origin + new XYZ(0, 0, 8));
            far = Duct.Create(doc, duct.MEPSystem!.GetTypeId(), RoundType(doc), Level(doc).Id,
                port.Origin + new XYZ(0, 0, 8 + 2.0 / 12), port.Origin + new XYZ(0, 0, 16));
        });
        Assert.That(Port(one, DuctSystemType.SupplyAir).IsConnected, Is.True, "the unit's supply port joins its duct");
        return new Fans(one, duct, far, peer, symbol);
    }

    /// <summary>A loaded, active box unit family type (2 ft square, 1 ft tall) with round 12 in duct ports on the faces named; with statics, the type-owned and instance fan static parameters.</summary>
    private static FamilySymbol UnitType(UIApplication ui, Document doc, string name, bool statics,
        params (Func<PlanarFace, bool> Face, DuctSystemType Kind, FlowDirectionType Direction)[] ports) {
        var family = RevitFamilyFixtureHarness.CreateFamilyDocument(ui.Application, BuiltInCategory.OST_MechanicalEquipment, name);
        Family loaded;
        try {
            using (var tx = new Transaction(family, "Box unit")) {
                _ = tx.Start();
                if (statics) {
                    _ = family.FamilyManager.AddParameter(TypeStatic, GroupTypeId.Mechanical, SpecTypeId.HvacPressure, false);
                    _ = family.FamilyManager.AddParameter(InstanceStatic, GroupTypeId.Mechanical, SpecTypeId.HvacPressure, true);
                    _ = family.FamilyManager.AddParameter(OtherInstanceStatic, GroupTypeId.Mechanical, SpecTypeId.HvacPressure, true);
                }
                var plane = SketchPlane.Create(family, Plane.CreateByNormalAndOrigin(XYZ.BasisZ, XYZ.Zero));
                XYZ[] corners = [new(-1, -1, 0), new(1, -1, 0), new(1, 1, 0), new(-1, 1, 0)];
                var profile = new CurveArray();
                for (var i = 0; i < 4; i++) profile.Append(Line.CreateBound(corners[i], corners[(i + 1) % 4]));
                var loops = new CurveArrArray();
                loops.Append(profile);
                var box = family.FamilyCreate.NewExtrusion(true, loops, plane, 1);
                family.Regenerate();
                var faces = box.get_Geometry(new Options { ComputeReferences = true }).OfType<Solid>().SelectMany(s => s.Faces.OfType<PlanarFace>()).ToList();
                foreach (var (face, kind, direction) in ports) {
                    var port = ConnectorElement.CreateDuctConnector(family, kind, ConnectorProfileType.Round, faces.Single(face).Reference);
                    _ = port.get_Parameter(BuiltInParameter.CONNECTOR_DIAMETER).Set(1.0);
                    _ = port.get_Parameter(BuiltInParameter.RBS_DUCT_FLOW_DIRECTION_PARAM).Set((int)direction);
                }
                Assert.That(tx.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }
            loaded = family.LoadFamily(doc, new DefaultFamilyLoadOptions());
        } finally { _ = family.Close(false); }
        FamilySymbol symbol = null!;
        Edit(doc, "activate " + name, () => {
            symbol = (FamilySymbol)doc.GetElement(loaded.GetFamilySymbolIds().Single());
            if (!symbol.IsActive) symbol.Activate();
        });
        return symbol;
    }

    private static Connector Port(Element unit, DuctSystemType kind) =>
        DuctSnapshots.HvacConnectors(unit).Single(c => c.DuctSystemType == kind);

    private static ElementId RoundType(Document doc) =>
        new FilteredElementCollector(doc).OfClass(typeof(DuctType)).Cast<DuctType>().First(d => d.Shape == ConnectorProfileType.Round).Id;

    private static Level Level(Document doc) =>
        new FilteredElementCollector(doc).OfClass(typeof(Level)).Cast<Level>().OrderBy(l => l.Elevation).First();

    private static Document Project(Autodesk.Revit.ApplicationServices.Application app) {
        RevitTestFailureGuard.EnsureInstalled(app);
        return app.NewProjectDocument(Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData),
            $"Autodesk\\RVT {app.VersionNumber}\\Templates\\English-Imperial\\Mechanical-Default.rte"));
    }

    /// <summary>A real snapshot read's evidence, as the product forwards it, read under the slots the write resolves (the product reads and writes with one slot set).</summary>
    private static DuctEvidence Read(Document doc, DuctSnapshotSelector selector, DuctParameterSlotOverrides? slots = null) =>
        DuctSnapshots.Snapshot(doc, slots, selector: selector).Evidence ?? throw new AssertionException("the snapshot read carries no evidence");

    /// <summary>The proposal's measurements and store under the opening the model has now (see the fixture's summary).</summary>
    private static DuctEvidence Restamp(DuctEvidence proposed, Document doc) =>
        DuctEvidence.Seal(DuctWritePreflight.Read(doc, DuctEvidenceRoots.None).Opening, proposed.Store, proposed.Bounds, proposed.Roots,
            proposed.Facts.ToDictionary(x => x.Subject, x => x.State), proposed.Omissions);

    private static DuctApplyRequest Static(Document doc, string slot, params (FamilyInstance Unit, double InWg)[] writes) => new(
        new DuctParameterSlotOverrides(RequiredEsp: slot), [], [], [], writes.Select(w => new DuctEquipmentWrite(w.Unit.Id.Value(), w.InWg)).ToList(),
        [], [], DuctApplier.ReadStore(doc).Store ?? new DuctLossStore { Version = DuctLossStore.CurrentVersion });

    /// <summary>Plan and apply both refuse every row with <paramref name="finding" /> and change nothing; returns the reason.</summary>
    private static string RefusedApply(Document doc, DuctApplyRequest request, string finding) {
        var before = State(doc);
        var reason = "";
        foreach (var preview in new[] { true, false }) {
            var refused = DuctApplier.Apply(doc, request, preview);
            reason = refused.Writes.First().Reason ?? "";
            Assert.Multiple(() => {
                Assert.That(refused.Writes, Is.Not.Empty);
                Assert.That(refused.Writes.Select(w => w.Outcome), Is.All.EqualTo("refused"), "the store and every row are refused together");
                Assert.That(refused.Writes.First().Reason, Does.Contain("refused before any change").And.Contain(finding));
                Assert.That(State(doc), Is.EqualTo(before), $"a refused {(preview ? "plan" : "apply")} changed the document");
            });
        }
        return reason;
    }

    private static void RefusedHeal(Document doc, DuctHealRequest request, string finding) {
        var before = State(doc);
        foreach (var preview in new[] { true, false }) {
            var refused = DuctHealer.Heal(doc, request, preview).Groups.Single();
            Assert.Multiple(() => {
                Assert.That(refused.Outcome, Is.EqualTo("refused"));
                Assert.That(refused.Reason, Does.Contain("refused before any change").And.Contain(finding));
                Assert.That(State(doc), Is.EqualTo(before), $"a refused heal {(preview ? "preview" : "apply")} changed the document");
            });
        }
    }

    private static void Edit(Document doc, string name, Action change) {
        using var t = new Transaction(doc, "duct write guard proof: " + name);
        _ = t.Start();
        change();
        Assert.That(t.Commit(), Is.EqualTo(TransactionStatus.Committed));
    }

    /// <summary>Every duct element and system by the guard's own measurement, and the store's fingerprint.</summary>
    private static string State(Document doc) {
        var ids = new FilteredElementCollector(doc).WherePasses(new ElementMulticategoryFilter(new List<BuiltInCategory> {
                BuiltInCategory.OST_DuctCurves, BuiltInCategory.OST_FlexDuctCurves, BuiltInCategory.OST_DuctFitting,
                BuiltInCategory.OST_DuctAccessory, BuiltInCategory.OST_DuctTerminal, BuiltInCategory.OST_MechanicalEquipment
            })).WhereElementIsNotElementType().ToElementIds().Select(id => id.Value()).OrderBy(id => id).ToList();
        var systems = new FilteredElementCollector(doc).OfClass(typeof(MechanicalSystem)).ToElementIds().Select(id => id.Value()).OrderBy(id => id).ToList();
        var e = DuctWritePreflight.Read(doc, new DuctEvidenceRoots([], ids, systems, [], Walk: false, Continue: false));
        return string.Join("\n", e.Facts.Select(x => $"{x.Subject} {x.State}").Append("store " + e.Store));
    }
}
