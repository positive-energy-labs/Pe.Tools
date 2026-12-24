using Autodesk.Revit.DB.Structure;
using Pe.Revit.Extensions.FamDocument;
using Pe.Revit.DocumentData.Parameters;
using Pe.Revit.Global.Lib.Mep;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Ducts;

namespace Pe.Revit.Tests.Proofs;

[TestFixture, NonParallelizable]
public sealed class DuctPutBackProofTests {
    private static readonly ForgeTypeId Pressure = UnitTypeId.InchesOfWater60DegreesFahrenheit;
    private static readonly ForgeTypeId Flow = UnitTypeId.CubicFeetPerMinute;

    [Test]
    public void Put_back_restores_a_type_value_and_refuses_the_one_changed_by_hand(UIApplication ui) {
        using var homes = Pe.Shared.Product.HomeDoor.Enter("test", ["ductLosses"]);
        var family = RevitFamilyFixtureHarness.CreateFamilyDocument(ui.Application, BuiltInCategory.OST_MechanicalEquipment, "PutBackFan");
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(ui.Application);
        try {
            Commit(family, () => {
                RevitFamilyFixtureHarness.SetCurrentType(family, "Proof");
                var pressure = family.FamilyManager.AddParameter("FanStatic", GroupTypeId.Mechanical, SpecTypeId.HvacPressure, true);
                var flow = family.FamilyManager.AddParameter("FanFlow", GroupTypeId.Mechanical, SpecTypeId.AirFlow, false);
                family.FamilyManager.Set(pressure, UnitUtils.ConvertToInternalUnits(0.1, Pressure));
                family.FamilyManager.Set(flow, UnitUtils.ConvertToInternalUnits(880.3, Flow));
            });
            var loaded = family.LoadFamily(doc, new DefaultFamilyLoadOptions());
            var fans = new List<FamilyInstance>();
            Commit(doc, () => {
                var symbol = loaded.GetFamilySymbolIds().Select(id => (FamilySymbol)doc.GetElement(id)).Single(s => s.Name == "Proof");
                symbol.Activate();
                var level = new FilteredElementCollector(doc).OfClass(typeof(Level)).Cast<Level>().FirstOrDefault() ?? Level.Create(doc, 0);
                foreach (var x in new[] { 0, 20 })
                    fans.Add(doc.Create.NewFamilyInstance(new XYZ(x, 0, 0), symbol, level, StructuralType.NonStructural));
            });
            double Static(int fan) => fans[fan].LookupParameter("FanStatic").AsDouble();
            double TypeFlow() => fans[0].Symbol.LookupParameter("FanFlow").AsDouble();
            void SetStatic(double raw) => Commit(doc, () => Assert.That(fans[0].LookupParameter("FanStatic").Set(raw), Is.True));
            var staticBefore = Static(0);
            var flowBefore = TypeFlow();
            var request = new DuctApplyRequest(new DuctParameterSlotOverrides(RequiredEsp: "FanStatic", FanFlow: "FanFlow"), [], [], [],
                fans.Select(fan => new DuctEquipmentWrite(fan.Id.Value(), 0.3)).ToList(), [],
                fans.Select(fan => new DuctFlowWrite(fan.Id.Value(), 1000, "proof")).ToList(),
                DuctApplier.ReadStore(doc).Store ?? new DuctLossStore());

            var plan = ObservedDuctWrites.Apply(doc, request, true).Writes.Where(w => w.Kind is "equipment" or "equipment-flow").ToList();
            Assert.That(plan.Select(w => w.Changes!.Single().Was!.HasValue), Is.All.True, "the plan says what can be put back");
            Assert.That(plan.Select(w => w.Changes!.Single().Wrote), Is.All.Null, "a plan wrote nothing");

            var applied = ObservedDuctWrites.Apply(doc, request, false).Writes.Where(w => w.Kind is "equipment" or "equipment-flow").ToList();
            Assert.That(applied.Select(w => w.Outcome), Is.All.EqualTo("written"), string.Join("; ", applied.Select(w => w.Reason)));
            Assert.That(DuctApplier.ReadStore(doc).Store!.EquipmentFlows.Keys, Is.EquivalentTo(fans.Select(f => f.UniqueId)));
            DuctPutBackValue Value(string kind, FamilyInstance fan) {
                var change = applied.Single(w => w.Kind == kind && w.UniqueId == fan.UniqueId).Changes!.Single();
                return new DuctPutBackValue(kind, change.Was!, change.Wrote!);
            }
            var staticValue = Value("equipment", fans[0]);
            var flowValue = Value("equipment-flow", fans[0]);
            Assert.That(flowValue.Wrote.UniqueId, Is.EqualTo(fans[0].Symbol.UniqueId), "a type value names the type");
            var written = Static(0);

            var byHand = UnitUtils.ConvertToInternalUnits(0.4, Pressure);
            SetStatic(byHand);
            var both = DuctPutBack.Run(doc, new DuctPutBackRequest([staticValue, flowValue])).Values;
            Assert.Multiple(() => {
                Assert.That(both.Select(v => v.PutBack), Is.EqualTo(new[] { false, true }), string.Join("; ", both.Select(v => v.Reason)));
                Assert.That(Static(0), Is.EqualTo(byHand), "the hand edit stays");
                Assert.That(double.Parse(both[0].Current!.RawValue!, System.Globalization.CultureInfo.InvariantCulture), Is.EqualTo(byHand));
                Assert.That(TypeFlow(), Is.EqualTo(flowBefore), "the exact double goes back");
                Assert.That(DuctApplier.ReadStore(doc).Store!.EquipmentFlows, Is.Empty, "no fan of the type keeps Pe's claim");
            });

            SetStatic(written);
            var again = DuctPutBack.Run(doc, new DuctPutBackRequest([staticValue, flowValue])).Values;
            Assert.Multiple(() => {
                Assert.That(again.Select(v => v.PutBack), Is.EqualTo(new[] { true, false }), "content decides, not the document revision");
                Assert.That(Static(0), Is.EqualTo(staticBefore));
                Assert.That(Static(1), Is.EqualTo(written), "the other fan keeps its own value");
            });

            ParameterTarget Mark(int fan) => ParameterTargets.Read(fans[fan], fans[fan].get_Parameter(BuiltInParameter.ALL_MODEL_MARK));
            void SetMark(int fan, string mark) => Commit(doc, () => Assert.That(fans[fan].get_Parameter(BuiltInParameter.ALL_MODEL_MARK).Set(mark), Is.True));
            SetMark(0, "EF-1");
            var mark = Mark(0);
            SetMark(0, "EF-2");
            SetMark(1, "EF-1");
            var warned = DuctPutBack.Run(doc, new DuctPutBackRequest([new DuctPutBackValue("equipment", mark, Mark(0))]));
            Assert.Multiple(() => {
                Assert.That(warned.Values.Single().PutBack, Is.True, warned.Values.Single().Reason);
                Assert.That(warned.Warnings, Has.Some.Contains("Mark"), "Revit's duplicate-mark warning reaches the caller");
            });
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(family);
            RevitFamilyFixtureHarness.CloseDocument(doc);
        }
    }

    private static void Commit(Document doc, Action write) {
        using var transaction = new Transaction(doc, "Put back fixture");
        transaction.Start();
        write();
        Assert.That(transaction.Commit(), Is.EqualTo(TransactionStatus.Committed));
    }
}
