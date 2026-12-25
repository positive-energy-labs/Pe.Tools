using Pe.Revit.Extensions.FamDocument;
using Autodesk.Revit.DB.Structure;
using Pe.Revit.Global.Lib.Mep;
using Pe.Shared.RevitData.Ducts;

namespace Pe.Revit.Tests;

[TestFixture]
public sealed class DuctTypeFootprintTests {
    private const string TypeStatic = "PE_M_Fan_ExternalStaticPressure";
    private const string InstanceStatic = "PE_Test_InstanceStatic";

    [Test]
    public void Type_owned_static_refuses_an_unnamed_peer_and_writes_nothing_while_instance_statics_write(UIApplication uiApplication) {
        using var homes = Pe.Shared.Product.HomeDoor.Enter("test", ["ductLosses", "ductLossResults", "specificCoefficient", "specificLoss"]);
        var application = uiApplication.Application;
        var family = RevitFamilyFixtureHarness.CreateFamilyDocument(application, BuiltInCategory.OST_MechanicalEquipment, "PeTypeFootprintFan");
        var project = RevitFamilyFixtureHarness.CreateProjectDocument(application);
        try {
            using (var t = new Transaction(family, "Fan statics")) {
                t.Start();
                family.FamilyManager.AddParameter(TypeStatic, GroupTypeId.Mechanical, SpecTypeId.HvacPressure, false);
                family.FamilyManager.AddParameter(InstanceStatic, GroupTypeId.Mechanical, SpecTypeId.HvacPressure, true);
                Assert.That(t.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }
            var loaded = family.LoadFamily(project, new DefaultFamilyLoadOptions());
            FamilyInstance one, two;
            FamilySymbol type;
            using (var t = new Transaction(project, "Two units of one type")) {
                t.Start();
                type = (FamilySymbol)project.GetElement(loaded.GetFamilySymbolIds().First());
                type.Activate();
                var level = new FilteredElementCollector(project).OfClass(typeof(Level)).Cast<Level>().FirstOrDefault()
                            ?? Level.Create(project, 0);
                one = project.Create.NewFamilyInstance(XYZ.Zero, type, level, StructuralType.NonStructural);
                two = project.Create.NewFamilyInstance(new XYZ(10, 0, 0), type, level, StructuralType.NonStructural);
                Assert.That(t.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }
            double TypeValue() => type.LookupParameter(TypeStatic).AsDouble();
            var before = TypeValue();
            var cohort = DuctApplier.ParameterCohort(project, one.Id.Value(), TypeStatic, "snapshot:1")!;
            var instanceCohort = DuctApplier.ParameterCohort(project, one.Id.Value(), InstanceStatic, "snapshot:1")!;
            Assert.Multiple(() => {
                Assert.That(cohort.Complete, Is.True);
                Assert.That(cohort.Owner, Is.EqualTo(new DuctParameterOwner(DuctParameterOwnerKind.Type, type.Id.Value())));
                Assert.That(cohort.Members.Select(m => m.ElementId), Is.EquivalentTo(new[] { one.Id.Value(), two.Id.Value() }), "includes the off-walk peer");
                Assert.That(cohort.Members.Select(m => m.UniqueId), Is.EquivalentTo(new[] { one.UniqueId, two.UniqueId }));
                Assert.That(instanceCohort.Members, Has.Count.EqualTo(1));
                Assert.That(instanceCohort.Owner.Kind, Is.EqualTo(DuctParameterOwnerKind.Instance));
            });
            var store = new DuctLossStore { Version = DuctLossStore.CurrentVersion };
            DuctApplyRequest Ask(DuctParameterSlotOverrides? slots, params DuctEquipmentWrite[] writes) =>
                new(slots, [], [], [], writes, [], [], store);

            var none = ObservedDuctWrites.Apply(project, Ask(new(RequiredEsp: ""), new DuctEquipmentWrite(one.Id.Value(), 0.8)), true);
            Assert.That(none.Writes.Where(w => w.Kind == "equipment"), Is.Empty);
            Assert.Throws<ArgumentException>(() => ObservedDuctWrites.Apply(project,
                Ask(new(RequiredEsp: TypeStatic, RatedEsp: TypeStatic.ToLowerInvariant()), new DuctEquipmentWrite(one.Id.Value(), 0.8)), true));

            var request = Ask(null, new DuctEquipmentWrite(one.Id.Value(), 2.6581));
            foreach (var preview in new[] { true, false }) {
                var result = ObservedDuctWrites.Apply(project, request, preview);
                var row = result.Writes.Single(w => w.Kind == "equipment");
                Assert.Multiple(() => {
                    Assert.That(row.Outcome, Is.EqualTo("refused"), $"preview={preview}");
                    Assert.That(row.Reason, Does.Contain(type.Name).And.Contain(two.Id.Value().ToString()), "names the type and the unrequested peer");
                    Assert.That(result.Writes.Where(w => w.Outcome == "planned" || w.Outcome == "written"), Is.Empty, "nothing else lands beside it");
                });
            }
            Assert.Multiple(() => {
                Assert.That(TypeValue(), Is.EqualTo(before), "the shared type is unchanged for both units");
                Assert.That(DuctApplier.ReadStore(project).Store, Is.Null, "no store transaction ran");
            });

            Assert.That(ObservedDuctWrites.Apply(project, Ask(null, new(one.Id.Value(), 2.6581), new(two.Id.Value(), 2.6581)), true)
                .Writes.Single(w => w.Kind == "equipment" && w.Id == one.Id.Value()).Outcome, Is.EqualTo("planned"));
            Assert.That(ObservedDuctWrites.Apply(project, Ask(null, new(one.Id.Value(), 1), new(two.Id.Value(), 2)), true)
                .Writes.Where(w => w.Kind == "equipment").Select(w => w.Outcome), Is.All.EqualTo("refused"));

            foreach (var preview in new[] { true, false }) {
                var refusedPeer = ObservedDuctWrites.Apply(project, Ask(null, new(one.Id.Value(), 1), new(two.Id.Value(), -1)), preview);
                Assert.Multiple(() => {
                    Assert.That(refusedPeer.Writes.Where(w => w.Kind == "equipment").Select(w => w.Outcome), Is.All.EqualTo("refused"));
                    Assert.That(refusedPeer.Writes.Single(w => w.Kind == "equipment" && w.Id == one.Id.Value()).Reason,
                        Does.Contain("different").And.Contain(two.Id.Value().ToString()));
                    Assert.That(two.Symbol.LookupParameter(TypeStatic).AsDouble(), Is.EqualTo(before), "B's shared static must not move when B=-1 refuses");
                    Assert.That(DuctApplier.ReadStore(project).Store, Is.Null);
                });
            }

            var espOnly = Ask(new DuctParameterSlotOverrides(RequiredEsp: InstanceStatic), new DuctEquipmentWrite(one.Id.Value(), 0.8));
            Assert.That(espOnly.TerminalFlows, Is.Empty);
            Assert.That(espOnly.EquipmentFlows, Is.Empty);
            var control = ObservedDuctWrites.Apply(project, espOnly, false);
            Assert.Multiple(() => {
                Assert.That(control.Writes.Single(w => w.Kind == "equipment").Outcome, Is.EqualTo("written"));
                Assert.That(one.LookupParameter(InstanceStatic).AsDouble(), Is.Not.EqualTo(0));
                Assert.That(two.LookupParameter(InstanceStatic).AsDouble(), Is.EqualTo(0));
                Assert.That(TypeValue(), Is.EqualTo(before));
                Assert.That(UnitUtils.ConvertFromInternalUnits(one.LookupParameter(InstanceStatic).AsDouble(), UnitTypeId.InchesOfWater60DegreesFahrenheit), Is.EqualTo(0.8).Within(1e-6));
            });

            var saved = DuctApplier.ReadStore(project).Store!;
            foreach (var preview in new[] { true, false }) {
                var repeated = ObservedDuctWrites.Apply(project, espOnly with { Store = saved }, preview);
                Assert.Multiple(() => {
                    Assert.That(repeated.Writes.Select(w => w.Outcome), Is.All.EqualTo("unchanged"));
                    Assert.That(repeated.Writes.Single(w => w.Kind == "store").After, Is.EqualTo($"revision {saved.WorkRevision}"));
                    Assert.That(DuctApplier.ReadStore(project).Store!.WorkRevision, Is.EqualTo(saved.WorkRevision));
                });
            }
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(family);
            RevitFamilyFixtureHarness.CloseDocument(project);
        }
    }

    [Test]
    public void Each_fan_reports_whether_its_static_can_be_written(UIApplication uiApplication) {
        const string driven = "PE_Test_FormulaStatic", flow = "PE_Test_Flow";
        var application = uiApplication.Application;
        var family = RevitFamilyFixtureHarness.CreateFamilyDocument(application, BuiltInCategory.OST_MechanicalEquipment, "PeWriteTargetFan");
        var project = RevitFamilyFixtureHarness.CreateProjectDocument(application);
        try {
            using (var t = new Transaction(family, "Fan statics")) {
                t.Start();
                RevitFamilyFixtureHarness.SetCurrentType(family, "Fan");
                var manager = family.FamilyManager;
                manager.AddParameter(TypeStatic, GroupTypeId.Mechanical, SpecTypeId.HvacPressure, false);
                manager.AddParameter(InstanceStatic, GroupTypeId.Mechanical, SpecTypeId.HvacPressure, true);
                manager.AddParameter(flow, GroupTypeId.Mechanical, SpecTypeId.AirFlow, true);
                manager.SetFormula(manager.AddParameter(driven, GroupTypeId.Mechanical, SpecTypeId.HvacPressure, true), InstanceStatic);
                Assert.That(t.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }
            var loaded = family.LoadFamily(project, new DefaultFamilyLoadOptions());
            var type = (FamilySymbol)project.GetElement(loaded.GetFamilySymbolIds().First());
            FamilyInstance Place(double x) {
                using var t = new Transaction(project, "Place a unit");
                t.Start();
                type.Activate();
                var level = new FilteredElementCollector(project).OfClass(typeof(Level)).Cast<Level>().FirstOrDefault() ?? Level.Create(project, 0);
                var unit = project.Create.NewFamilyInstance(new XYZ(x, 0, 0), type, level, StructuralType.NonStructural);
                Assert.That(t.Commit(), Is.EqualTo(TransactionStatus.Committed));
                return unit;
            }
            var one = Place(0);
            DuctWriteTargetState State(string? parameter) => DuctSnapshots.Snapshot(project, new(RequiredEsp: parameter),
                new DuctSnapshotSelector(DuctSelectorKind.Ids, [one.Id.Value()])).RequiredEspTargets!.Single(t => t.ElementId == one.Id.Value()).State;
            Assert.Multiple(() => {
                Assert.That(State(InstanceStatic), Is.EqualTo(DuctWriteTargetState.Present));
                Assert.That(State(TypeStatic), Is.EqualTo(DuctWriteTargetState.Present), "a type with one unit writes like an instance");
                Assert.That(State("No Such Static"), Is.EqualTo(DuctWriteTargetState.Missing));
                Assert.That(State(flow), Is.EqualTo(DuctWriteTargetState.WrongKind));
                Assert.That(State(driven), Is.EqualTo(DuctWriteTargetState.ReadOnly));
                Assert.That(State(""), Is.EqualTo(DuctWriteTargetState.Unset));
            });
            Place(10);
            Assert.That(State(TypeStatic), Is.EqualTo(DuctWriteTargetState.SharedType), "the second unit is outside the read and still counts");
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(family);
            RevitFamilyFixtureHarness.CloseDocument(project);
        }
    }
}
