using Autodesk.Revit.DB.Mechanical;
using Newtonsoft.Json;
using Pe.Revit.Global.Lib.Mep;
using Pe.Shared.RevitData.Ducts;

namespace Pe.Revit.Tests.Proofs;

[TestFixture]
public sealed class DuctFirmNamesProofTests {
    private const string Static = "PE_Test_InstanceStatic";
    private static readonly DuctParameterSlotOverrides Own = new("", null, "Design Flow", "Loss", "Grille Loss", "C", "revit:Flow", "Comments");

    [Test]
    public void A_firm_with_its_own_names_reads_assigns_and_writes_without_ours(UIApplication uiapp) {
        using var homes = Pe.Shared.Product.HomeDoor.Enter("test", ["ductLosses", "ductLossResults", "specificCoefficient", "specificLoss"]);
        var doc = DuctWriteGuardProofTests.Project(uiapp.Application);
        try {
            var f = DuctWriteGuardProofTests.Build(uiapp, doc);
            var unit = f.One.Id.Value();
            using (var t = new Transaction(doc, "name the unit")) {
                _ = t.Start();
                Assert.That(f.One.get_Parameter(BuiltInParameter.ALL_MODEL_MARK).Set("MARK-7"), Is.True);
                Assert.That(f.One.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS).Set("OWN-7"), Is.True);
                Assert.That(t.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }
            var system = f.Duct.MEPSystem as MechanicalSystem ?? throw new AssertionException("the unit's duct has no duct system");
            var selector = new DuctSnapshotSelector(DuctSelectorKind.Systems, SystemIds: [system.Id.Value()]);
            DuctSnapshotData Read(DuctParameterSlotOverrides? slots) => DuctSnapshots.Snapshot(doc, slots, selector);
            DuctNode Named(DuctParameterSlotOverrides? slots) => Read(slots).Nodes.Single(n => n.Id == unit);
            string? Mark(DuctNode node) => node.Facts.Single(x => x.Key == "mark").Text;
            DuctAssignFanResult Plan(DuctParameterSlotOverrides? slots) => DuctFanAssigner.Assign(doc,
                new DuctAssignFanRequest(system.Id.Value(), unit, new DuctWriteExpect([Read(slots).Evidence!]), slots), true);
            DuctWrite Planned(string parameter, string? label) {
                var applied = ObservedDuctWrites.Apply(doc, new DuctApplyRequest(Own with { RequiredEsp = parameter, Label = label }, [], [], [],
                    [new DuctEquipmentWrite(unit, 0.8)], [], [], new DuctLossStore()), true);
                return applied.Writes.Single(w => w.Kind == "equipment");
            }

            var own = Read(Own);
            Assert.Multiple(() => {
                Assert.That(Named(Own).Label, Is.EqualTo("OWN-7"));
                Assert.That(Mark(Named(Own)), Is.EqualTo("OWN-7"), "the configured parameter beats Mark");
                Assert.That(Named(Own with { Label = "Mark" }).Label, Is.EqualTo("MARK-7"));
                Assert.That(Plan(Own).Check, Does.Contain($"base equipment OWN-7 ({unit})"));
                Assert.That(Planned(Static, "Comments").ElementLabel, Is.EqualTo("OWN-7"));
                Assert.That(Planned(Static, "Comments").Changes!.Single().Was!.ElementLabel, Is.EqualTo("OWN-7"));
                Assert.That(JsonConvert.SerializeObject(new { own.Slots, own.Nodes, own.Layers, Check = Plan(Own) }),
                    Does.Not.Contain("PE_G_").And.Not.Contain("PE_M_"));
            });
            foreach (var absent in new[] { null, "No Such Label" })
                Assert.Multiple(() => {
                    var slots = Own with { Label = absent };
                    Assert.That(Named(slots).Label, Is.Null, "an absent parameter is no label");
                    Assert.That(Mark(Named(slots)), Is.EqualTo("MARK-7"), "an absent label falls back to Mark");
                    Assert.That(Plan(slots).Check, Does.Contain($"base equipment MARK-7 ({unit})"));
                    Assert.That(Planned(Static, absent).ElementLabel, Is.EqualTo("MARK-7"));
                });
            var missing = Planned("No Such Static", "Comments");
            Assert.That(missing.Outcome, Is.EqualTo("refused"));
            Assert.That(missing.Reason, Is.EqualTo("neither the instance nor its type has 'No Such Static'"));
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(doc);
        }
    }
}
