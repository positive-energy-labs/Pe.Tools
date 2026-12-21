using Autodesk.Revit.DB.Mechanical;
using Autodesk.Revit.DB.Structure;
using Pe.Revit.Extensions.FamDocument;
using Pe.Revit.Global.Lib.Mep;
using Pe.Shared.RevitData.Ducts;

namespace Pe.Revit.Tests.Proofs;

/// <summary>
///     The native duct write preflight on a real document. Each proposal is a real `ducts.snapshot` read of the kind the
///     product makes (`from` for a fan, `systems` for a heal or an assignment); the door measures the elements it writes
///     and refuses, before any change, one that reads differently now. Every refusal is checked for zero mutation in plan
///     and apply. A <see cref="Restamp" />ed proposal keeps its old measurements under the opening the model has now, so
///     only the measured comparison can refuse. The fixtures are built in code from the year's Mechanical-Default template.
/// </summary>
[TestFixture]
public sealed class DuctWriteGuardProofTests {
    private const string InstanceStatic = "PE_Test_InstanceStatic";
    private static readonly string[] Homes = ["ductLosses", "ductLossResults", "specificCoefficient", "specificLoss"];

    [Test]
    public void A_moved_target_refuses_natively_with_the_current_opening(UIApplication uiapp) {
        using var homes = Pe.Shared.Product.HomeDoor.Enter("test", Homes);
        var doc = Project(uiapp.Application);
        try {
            var f = Build(uiapp, doc);
            var request = Static(doc, InstanceStatic, (f.One, 0.8));
            var proposed = Read(doc, new DuctSnapshotSelector(DuctSelectorKind.From, UnitId: f.One.Id.Value()), request.Slots);
            Edit(doc, "rotate the written unit by hand", () =>
                ElementTransformUtils.RotateElement(doc, f.One.Id, Line.CreateBound(new XYZ(40, 0, 0), new XYZ(40, 0, 1)), 0.01));
            var reason = RefusedApply(doc, request with { Expect = new DuctWriteExpect([Restamp(proposed, doc)]) },
                $"element {f.One.Id.Value()}: it changed since the proposal read it");
            Assert.That(reason, Does.Not.Contain("revision"));
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(doc);
        }
    }

    [Test]
    public void An_assignment_refuses_a_hand_change_to_its_unit(UIApplication uiapp) {
        var doc = Project(uiapp.Application);
        try {
            var f = Build(uiapp, doc);
            var system = f.Duct.MEPSystem as MechanicalSystem ?? throw new AssertionException("the unit's duct has no duct system");
            var request = new DuctAssignFanRequest(system.Id.Value(), f.One.Id.Value());
            var proposed = Read(doc, new DuctSnapshotSelector(DuctSelectorKind.Systems, SystemIds: [system.Id.Value()]));
            var planned = DuctFanAssigner.Assign(doc, request with { Expect = new DuctWriteExpect([proposed]) }, true);
            Assert.That(planned.Outcome, Is.EqualTo("planned"), planned.Reason);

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
                    Assert.That(refused.Reason, Does.Contain($"element {f.One.Id.Value()}: it changed since the proposal read it"));
                    Assert.That(State(doc), Is.EqualTo(before), $"a refused assignment {(preview ? "preview" : "apply")} changed the document");
                });
            }
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(doc);
        }
    }

    [Test]
    public void A_heal_refuses_a_hand_edited_end_and_caps_only_on_a_local_rule(UIApplication uiapp) {
        var doc = Project(uiapp.Application);
        try {
            var (left, right) = DuctHealPinnedProofTests.Ring(doc);
            var (a, b) = (DuctHealPinnedProofTests.End(left, new XYZ(10, 0, 10)), DuctHealPinnedProofTests.End(right, new XYZ(10.2, 0, 10)));
            var join = new DuctHealRequest([
                new DuctHealGroup("ring", [new DuctHealItem("gap", DuctHealKind.Join, DuctHealPinnedProofTests.Key(a), DuctHealPinnedProofTests.Key(b))])
            ]);
            var systemId = left.MEPSystem!.Id.Value();
            DuctEvidence Ring() => Read(doc, new DuctSnapshotSelector(DuctSelectorKind.Systems, SystemIds: [systemId]));
            var proposed = Ring();
            Assert.That(DuctWritePreflight.Refusal(doc, join with { Expect = new DuctWriteExpect([proposed]) }), Is.Null, "the systems read covers the heal");

            Edit(doc, "comment the left duct by hand", () => left.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS).Set("hand edit"));
            RefusedHeal(doc, join with { Expect = new DuctWriteExpect([Restamp(proposed, doc)]) }, $"element {left.Id.Value()}: it changed since the proposal read it");

            var capKey = DuctHealPinnedProofTests.Key(a);
            var cap = new DuctHealRequest([new DuctHealGroup("ring", [new DuctHealItem("cap", DuctHealKind.Cap, capKey)])]);
            // The healer parses `0<id>:<connector>` to the same connector.
            var padded = new DuctHealRequest([new DuctHealGroup("ring", [new DuctHealItem("cap", DuctHealKind.Cap, "0" + capKey)])]);
            if (DuctSnapshots.NetworkCalculations(doc)) return;
            var type = (DuctType)doc.GetElement(left.GetTypeId());
            Assert.That(type.RoutingPreferenceManager.GetNumberOfRules(RoutingPreferenceRuleGroupType.Caps), Is.GreaterThan(0),
                "the template's round duct type carries a Caps rule");
            var capped = DuctHealer.Heal(doc, cap with { Expect = new DuctWriteExpect([Ring()]) }, true).Groups.Single();
            Assert.That(capped.Outcome, Is.EqualTo("planned"), capped.Reason ?? capped.Items.Single().Reason);
            var paddedPlan = DuctHealer.Heal(doc, padded with { Expect = new DuctWriteExpect([Ring()]) }, true).Groups.Single();
            Assert.That(paddedPlan.Outcome, Is.EqualTo("planned"), paddedPlan.Reason ?? paddedPlan.Items.Single().Reason);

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

    /// <summary>A unit with a supply duct up from it.</summary>
    internal sealed record Fans(FamilyInstance One, Duct Duct);

    internal static Fans Build(UIApplication ui, Document doc) {
        var symbol = UnitType(ui, doc, "GuardProofUnit",
            (p => p.FaceNormal.Z > 0.99, DuctSystemType.SupplyAir, FlowDirectionType.Out),
            (p => p.FaceNormal.X > 0.99, DuctSystemType.ReturnAir, FlowDirectionType.In));
        FamilyInstance one = null!;
        Duct duct = null!;
        Edit(doc, "place the unit and its duct", () => {
            one = doc.Create.NewFamilyInstance(new XYZ(40, 0, 0), symbol, Level(doc), StructuralType.NonStructural);
            doc.Regenerate();
            var port = Port(one, DuctSystemType.SupplyAir);
            duct = Duct.Create(doc, RoundType(doc), Level(doc).Id, port, port.Origin + new XYZ(0, 0, 8));
        });
        Assert.That(Port(one, DuctSystemType.SupplyAir).IsConnected, Is.True, "the unit's supply port joins its duct");
        return new Fans(one, duct);
    }

    /// <summary>A loaded, active box unit family type (2 ft square, 1 ft tall) with round 12 in duct ports on the faces named and an instance fan static parameter.</summary>
    private static FamilySymbol UnitType(UIApplication ui, Document doc, string name,
        params (Func<PlanarFace, bool> Face, DuctSystemType Kind, FlowDirectionType Direction)[] ports) {
        var family = RevitFamilyFixtureHarness.CreateFamilyDocument(ui.Application, BuiltInCategory.OST_MechanicalEquipment, name);
        Family loaded;
        try {
            using (var tx = new Transaction(family, "Box unit")) {
                _ = tx.Start();
                _ = family.FamilyManager.AddParameter(InstanceStatic, GroupTypeId.Mechanical, SpecTypeId.HvacPressure, true);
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

    internal static Document Project(Autodesk.Revit.ApplicationServices.Application app) {
        RevitTestFailureGuard.EnsureInstalled(app);
        return app.NewProjectDocument(Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData),
            $"Autodesk\\RVT {app.VersionNumber}\\Templates\\English-Imperial\\Mechanical-Default.rte"));
    }

    /// <summary>A real snapshot read's evidence, as the product forwards it, read under the slots the write resolves (the product reads and writes with one slot set).</summary>
    private static DuctEvidence Read(Document doc, DuctSnapshotSelector selector, DuctParameterSlotOverrides? slots = null) =>
        DuctSnapshots.Snapshot(doc, slots, selector: selector).Evidence ?? throw new AssertionException("the snapshot read carries no evidence");

    /// <summary>The proposal's measurements under the opening the model has now (see the fixture's summary).</summary>
    private static DuctEvidence Restamp(DuctEvidence proposed, Document doc) => proposed with { Opening = DuctWritePreflight.Read(doc, []).Opening };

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

    /// <summary>Every duct element and system by the guard's own measurement, and the store's bytes.</summary>
    private static string State(Document doc) {
        var ids = new FilteredElementCollector(doc).WherePasses(new ElementMulticategoryFilter(new List<BuiltInCategory> {
                BuiltInCategory.OST_DuctCurves, BuiltInCategory.OST_FlexDuctCurves, BuiltInCategory.OST_DuctFitting,
                BuiltInCategory.OST_DuctAccessory, BuiltInCategory.OST_DuctTerminal, BuiltInCategory.OST_MechanicalEquipment
            })).WhereElementIsNotElementType().ToElementIds().Select(id => id.Value()).OrderBy(id => id).ToList();
        var systems = new FilteredElementCollector(doc).OfClass(typeof(MechanicalSystem)).ToElementIds().Select(id => id.Value()).OrderBy(id => id).ToList();
        var e = DuctWritePreflight.Read(doc, ids.Concat(systems));
        return string.Join("\n", e.Facts.Select(x => $"{x.Element} {x.State}").Append("store " + Pe.Revit.Parameters.OwnerBlobStore.Read(doc, DuctLossStore.Owner).Raw));
    }
}
