using Autodesk.Revit.DB.Mechanical;
using Autodesk.Revit.DB.Structure;
using Pe.Revit.Extensions.FamDocument;
using Pe.Revit.Global.Lib.Mep;
using Pe.Shared.RevitData.Ducts;

namespace Pe.Revit.Tests.Proofs;

/// <summary>
///     The native duct write guard on a real document (raze MAP R4). An expectation is taken over the coverage the door
///     derives itself, the model is changed by hand, and the original expectation is sent: the door refuses every write,
///     names the element and the part that moved, and leaves the document as it was. An expectation that leaves out an
///     input the door derives is refused as uncovered. The same request with an expectation of the model as it now is
///     passes the guard and changes nothing it does not name. The fixture is the pinned-heal ring built in code from the
///     year's Mechanical-Default template (five ducts and four elbows, open at one gap), so it needs no saved model.
/// </summary>
[TestFixture]
public sealed class DuctWriteGuardProofTests {
    private static readonly string[] Homes = ["ductLosses", "ductLossResults", "specificCoefficient", "specificLoss"];

    [Test]
    public void A_moved_fitting_refuses_the_whole_apply_and_a_fresh_expectation_writes_only_its_target(UIApplication uiapp) {
        // No operation runs in a test, so it names the homes it writes for the write door.
        using var homes = Pe.Shared.Product.HomeDoor.Enter("test", Homes);
        var doc = Project(uiapp.Application);
        try {
            _ = DuctHealPinnedProofTests.Ring(doc);
            var elbow = Elbow(doc);
            var request = Coefficient(doc, elbow, 0.37);
            var proposed = DuctWriteGuards.Observed(doc, request);
            Assert.That(proposed.Expect!.Targets.Select(t => t.Id), Is.EquivalentTo(Ducts(doc).Select(e => e.Id.Value())),
                "the elbow's whole walk is covered: every duct and elbow of the ring");

            Edit(doc, "move the elbow by hand", () => ElementTransformUtils.MoveElement(doc, elbow.Id, new XYZ(0, 0, 0.5)));
            var moved = State(doc);
            foreach (var preview in new[] { true, false }) {
                var refused = DuctApplier.Apply(doc, proposed, preview);
                Assert.Multiple(() => {
                    Assert.That(refused.Writes, Is.Not.Empty);
                    Assert.That(refused.Writes.Select(w => w.Outcome), Is.All.EqualTo("refused"), "the store and the fitting are refused together");
                    Assert.That(refused.Writes.First().Reason,
                        Does.Contain($"[target-evidence-stale] element {elbow.Id.Value()} changed since the proposal (location or type"));
                    Assert.That(State(doc), Is.EqualTo(moved), $"a refused {(preview ? "plan" : "apply")} changed the document");
                });
            }

            var others = Authored(doc, elbow.Id);
            var applied = DuctApplier.Apply(doc, DuctWriteGuards.Observed(doc, request), false);
            Assert.Multiple(() => {
                Assert.That(applied.Writes.Single(w => w.Kind == "fitting").Outcome, Is.EqualTo("written"),
                    applied.Writes.Single(w => w.Kind == "fitting").Reason);
                // Revit's computed values may follow the new coefficient; nothing a person or a write sets may.
                Assert.That(Authored(doc, elbow.Id), Is.EqualTo(others), "an element the write does not name changed");
            });
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(doc);
        }
    }

    [Test]
    public void A_changed_shared_type_value_or_written_value_refuses_and_an_omitted_distant_input_is_uncovered(UIApplication uiapp) {
        using var homes = Pe.Shared.Product.HomeDoor.Enter("test", Homes);
        var doc = Project(uiapp.Application);
        try {
            _ = DuctHealPinnedProofTests.Ring(doc);
            var elbow = Elbow(doc);
            var first = DuctApplier.Apply(doc, DuctWriteGuards.Observed(doc, Coefficient(doc, elbow, 0.2)), false);
            Assert.That(first.Writes.Single(w => w.Kind == "fitting").Outcome, Is.EqualTo("written"), first.Writes.Single(w => w.Kind == "fitting").Reason);

            // A type value shared by every elbow of the type, changed after the proposal.
            var proposed = DuctWriteGuards.Observed(doc, Coefficient(doc, elbow, 0.37));
            Edit(doc, "edit the elbow type's comment by hand", () =>
                Assert.That(doc.GetElement(elbow.GetTypeId()).get_Parameter(BuiltInParameter.ALL_MODEL_TYPE_COMMENTS).Set("edited"), Is.True));
            Refused(doc, proposed, $"[target-evidence-stale] element {elbow.Id.Value()} changed since the proposal (parameter values");

            // The value the write overwrites, changed by another write after the proposal.
            proposed = DuctWriteGuards.Observed(doc, Coefficient(doc, elbow, 0.37));
            var other = DuctApplier.Apply(doc, DuctWriteGuards.Observed(doc, Coefficient(doc, elbow, 0.25)), false);
            Assert.That(other.Writes.Single(w => w.Kind == "fitting").Outcome, Is.EqualTo("written"));
            Refused(doc, proposed, $"[target-evidence-stale] element {elbow.Id.Value()} changed since the proposal (loss method");

            // A duct two elbows away is in the elbow's walk: an expectation that leaves it out does not cover the write.
            proposed = DuctWriteGuards.Observed(doc, Coefficient(doc, elbow, 0.37));
            var touching = DuctSnapshots.TouchCoverage(doc, [elbow.Id.Value()]).Required;
            var distant = proposed.Expect!.Targets.Select(t => t.Id).First(id => !touching.Contains(id));
            Refused(doc, proposed with { Expect = proposed.Expect with { Targets = proposed.Expect.Targets.Where(t => t.Id != distant).ToList() } },
                $"[target-uncovered] element {distant} is written or read by this write but has no expected state");
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(doc);
        }
    }

    [Test]
    public void A_changed_before_value_refuses_a_heal_before_any_group_runs(UIApplication uiapp) {
        var doc = Project(uiapp.Application);
        try {
            var (left, right) = DuctHealPinnedProofTests.Ring(doc);
            var (a, b) = (DuctHealPinnedProofTests.End(left, new XYZ(10, 0, 10)), DuctHealPinnedProofTests.End(right, new XYZ(10.2, 0, 10)));
            var request = new DuctHealRequest([
                new DuctHealGroup("ring", [new DuctHealItem("gap", DuctHealKind.Join, DuctHealPinnedProofTests.Key(a), DuctHealPinnedProofTests.Key(b))])
            ]);
            var proposed = DuctWriteGuards.Observed(doc, request);
            Edit(doc, "edit a comment by hand", () =>
                Assert.That(left.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS).Set("edited after the proposal"), Is.True));
            var edited = State(doc);
            foreach (var preview in new[] { true, false }) {
                var refused = DuctHealer.Heal(doc, proposed, preview).Groups.Single();
                Assert.Multiple(() => {
                    Assert.That(refused.Outcome, Is.EqualTo("refused"));
                    Assert.That(refused.Reason, Does.Contain($"[target-evidence-stale] element {left.Id.Value()} changed since the proposal (parameter values)"));
                    Assert.That(State(doc), Is.EqualTo(edited), $"a refused heal {(preview ? "preview" : "apply")} changed the document");
                });
            }
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(doc);
        }
    }

    [Test]
    public void A_fan_assignment_covers_the_unit_port_partner_and_refuses_when_it_is_omitted_or_changed(UIApplication uiapp) {
        var doc = Project(uiapp.Application);
        try {
            var (unit, duct) = UnitWithDuct(uiapp, doc);
            var system = duct.MEPSystem as MechanicalSystem ?? throw new AssertionException("the unit's duct has no duct system");
            var request = new DuctAssignFanRequest(system.Id.Value(), unit.Id.Value());
            var proposed = DuctWriteGuards.Observed(doc, request);
            Assert.That(proposed.Expect!.Targets.Select(t => t.Id), Is.SupersetOf(new[] { system.Id.Value(), unit.Id.Value(), duct.Id.Value() }),
                "the system, the unit and the duct whose membership picks the port are covered");
            var before = State(doc) + "\nbase " + system.BaseEquipment?.Id.Value();

            var omitted = proposed with { Expect = proposed.Expect with { Targets = proposed.Expect.Targets.Where(t => t.Id != duct.Id.Value()).ToList() } };
            Edit(doc, "edit the partner duct's comment by hand", () =>
                Assert.That(duct.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS).Set("edited after the proposal"), Is.True));
            var edited = State(doc) + "\nbase " + system.BaseEquipment?.Id.Value();
            Assert.That(edited, Is.Not.EqualTo(before));
            foreach (var preview in new[] { true, false }) {
                var uncovered = DuctFanAssigner.Assign(doc, omitted, preview);
                var stale = DuctFanAssigner.Assign(doc, proposed, preview);
                Assert.Multiple(() => {
                    Assert.That(uncovered.Outcome, Is.EqualTo("refused"));
                    Assert.That(uncovered.Reason, Does.Contain($"[target-uncovered] element {duct.Id.Value()}"));
                    Assert.That(stale.Outcome, Is.EqualTo("refused"));
                    Assert.That(stale.Reason, Does.Contain($"[target-evidence-stale] element {duct.Id.Value()} changed since the proposal (parameter values)"));
                    Assert.That(State(doc) + "\nbase " + system.BaseEquipment?.Id.Value(), Is.EqualTo(edited), "a refused assignment changed the document");
                });
            }
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(doc);
        }
    }

    private static Document Project(Autodesk.Revit.ApplicationServices.Application app) {
        RevitTestFailureGuard.EnsureInstalled(app);
        return app.NewProjectDocument(Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData),
            $"Autodesk\\RVT {app.VersionNumber}\\Templates\\English-Imperial\\Mechanical-Default.rte"));
    }

    private static Element Elbow(Document doc) => new FilteredElementCollector(doc).OfCategory(BuiltInCategory.OST_DuctFitting)
        .WhereElementIsNotElementType().OrderBy(e => e.Id.Value()).First();

    private static DuctApplyRequest Coefficient(Document doc, Element fitting, double coefficient) => new(null,
        [new DuctFittingWrite(fitting.Id.Value(), DuctFittingMethod.SpecificCoefficient, coefficient, null, null, null)],
        [], [], [], [], [], DuctApplier.ReadStore(doc).Store ?? new DuctLossStore { Version = DuctLossStore.CurrentVersion });

    private static void Refused(Document doc, DuctApplyRequest proposed, string reason) {
        var before = State(doc);
        foreach (var preview in new[] { true, false }) {
            var refused = DuctApplier.Apply(doc, proposed, preview);
            Assert.Multiple(() => {
                Assert.That(refused.Writes.Select(w => w.Outcome), Is.All.EqualTo("refused"));
                Assert.That(refused.Writes.First().Reason, Does.Contain(reason));
                Assert.That(State(doc), Is.EqualTo(before), $"a refused {(preview ? "plan" : "apply")} changed the document");
            });
        }
    }

    private static void Edit(Document doc, string name, Action change) {
        using var t = new Transaction(doc, "duct write guard proof: " + name);
        _ = t.Start();
        change();
        Assert.That(t.Commit(), Is.EqualTo(TransactionStatus.Committed));
    }

    /// <summary>A one-port box unit (mechanical equipment) with a supply duct drawn straight up from its port.</summary>
    private static (FamilyInstance Unit, Duct Duct) UnitWithDuct(UIApplication ui, Document doc) {
        var family = RevitFamilyFixtureHarness.CreateFamilyDocument(ui.Application, BuiltInCategory.OST_MechanicalEquipment, "GuardProofUnit");
        Family loaded;
        try {
            using (var tx = new Transaction(family, "One-port unit")) {
                tx.Start();
                var plane = SketchPlane.Create(family, Plane.CreateByNormalAndOrigin(XYZ.BasisZ, XYZ.Zero));
                XYZ[] corners = [new(-1, -1, 0), new(1, -1, 0), new(1, 1, 0), new(-1, 1, 0)];
                var profile = new CurveArray();
                for (var i = 0; i < 4; i++) profile.Append(Line.CreateBound(corners[i], corners[(i + 1) % 4]));
                var loops = new CurveArrArray();
                loops.Append(profile);
                var box = family.FamilyCreate.NewExtrusion(true, loops, plane, 1);
                family.Regenerate();
                var face = box.get_Geometry(new Options { ComputeReferences = true }).OfType<Solid>()
                    .SelectMany(s => s.Faces.OfType<PlanarFace>()).Single(p => p.FaceNormal.Z > 0.99);
                var port = ConnectorElement.CreateDuctConnector(family, DuctSystemType.SupplyAir, ConnectorProfileType.Round, face.Reference);
                port.get_Parameter(BuiltInParameter.CONNECTOR_DIAMETER).Set(1.0);
                port.get_Parameter(BuiltInParameter.RBS_DUCT_FLOW_DIRECTION_PARAM).Set((int)FlowDirectionType.Out);
                Assert.That(tx.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }
            loaded = family.LoadFamily(doc, new DefaultFamilyLoadOptions());
        } finally { family.Close(false); }
        FamilyInstance unit = null!;
        Duct duct = null!;
        Edit(doc, "place the unit and its duct", () => {
            var symbol = (FamilySymbol)doc.GetElement(loaded.GetFamilySymbolIds().Single());
            if (!symbol.IsActive) symbol.Activate();
            var level = new FilteredElementCollector(doc).OfClass(typeof(Level)).Cast<Level>().OrderBy(l => l.Elevation).First();
            unit = doc.Create.NewFamilyInstance(new XYZ(40, 0, 0), symbol, level, StructuralType.NonStructural);
            doc.Regenerate();
            var port = DuctSnapshots.HvacConnectors(unit).Single();
            var type = new FilteredElementCollector(doc).OfClass(typeof(DuctType)).Cast<DuctType>().First(d => d.Shape == ConnectorProfileType.Round).Id;
            duct = Duct.Create(doc, type, level.Id, port, port.Origin + new XYZ(0, 0, 8));
        });
        Assert.That(DuctSnapshots.HvacConnectors(unit).Single().IsConnected, Is.True, "the unit's port joins its duct");
        return (unit, duct);
    }

    /// <summary>Every duct and duct fitting by its measured guard state, and the duct store's fingerprint.</summary>
    private static string State(Document doc) =>
        string.Join("\n", Ducts(doc).Concat(new FilteredElementCollector(doc).OfClass(typeof(MechanicalSystem)).ToElements()).Concat(
                new FilteredElementCollector(doc).OfCategory(BuiltInCategory.OST_MechanicalEquipment).WhereElementIsNotElementType().ToElements())
            .Select(e => $"{e.Id.Value()} {DuctSnapshots.TargetState(e, DuctSnapshots.LossSchemas())}")
            .Append("store " + DuctWriteState.Store(OwnerBlobStore.Read(doc, DuctLossStore.Owner).Raw)));

    /// <summary>Every duct and fitting but one by the parts of its state a person or a write sets (all but read-only values).</summary>
    private static string Authored(Document doc, ElementId except) =>
        string.Join("\n", Ducts(doc).Where(e => e.Id != except)
            .Select(e => $"{e.Id.Value()} {string.Join(".", DuctSnapshots.TargetState(e, DuctSnapshots.LossSchemas()).Split('.').Take(4))}"));

    private static IEnumerable<Element> Ducts(Document doc) =>
        new FilteredElementCollector(doc).WherePasses(new ElementMulticategoryFilter(new List<BuiltInCategory> {
            BuiltInCategory.OST_DuctCurves, BuiltInCategory.OST_DuctFitting
        })).WhereElementIsNotElementType().ToElements().OrderBy(e => e.Id.Value());
}
