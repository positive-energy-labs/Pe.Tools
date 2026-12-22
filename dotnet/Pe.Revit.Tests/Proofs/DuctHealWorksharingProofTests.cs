using Autodesk.Revit.DB.Mechanical;
using Pe.Revit.Global.Lib.Mep;
using Pe.Shared.RevitData.Ducts;

namespace Pe.Revit.Tests.Proofs;

[TestFixture]
public sealed class DuctHealWorksharingProofTests {
    [Test]
    public void A_workshared_heal_preview_refuses_before_opening_a_transaction_and_borrows_nothing(UIApplication uiapp) {
        var app = uiapp.Application;
        RevitTestFailureGuard.EnsureInstalled(app);
        var dir = Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), $"pe-heal-ws-{Guid.NewGuid():N}")).FullName;
        var central = Path.Combine(dir, "central.rvt");
        var local = Path.Combine(dir, "local.rvt");
        var seed = app.NewProjectDocument(Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData),
            $"Autodesk\\RVT {app.VersionNumber}\\Templates\\English-Imperial\\Mechanical-Default.rte"));
        var (left, right) = DuctHealPinnedProofTests.Ring(seed);
        var (duct, other) = (left.Id, right.Id);
        seed.EnableWorksharing("Shared Levels and Grids", "Workset1");
        var save = new SaveAsOptions { OverwriteExistingFile = true, MaximumBackups = 1 };
        save.SetWorksharingOptions(new WorksharingSaveAsOptions { SaveAsCentral = true });
        seed.SaveAs(central, save);
        _ = seed.Close(false);
        WorksharingUtils.CreateNewLocal(ModelPathUtils.ConvertUserVisiblePathToModelPath(central), ModelPathUtils.ConvertUserVisiblePathToModelPath(local));
        var doc = app.OpenDocumentFile(ModelPathUtils.ConvertUserVisiblePathToModelPath(local), new OpenOptions());
        try {
            WorksharingUtils.RelinquishOwnership(doc, new RelinquishOptions(true), new TransactWithCentralOptions());
            doc.Save();
            Assert.That(doc.IsModified, Is.False, "relinquished local must start clean before refused preview");
            var (end, facing) = (DuctHealPinnedProofTests.End(doc.GetElement(duct), new XYZ(10, 0, 10)),
                DuctHealPinnedProofTests.End(doc.GetElement(other), new XYZ(10 + 2.0 / 12, 0, 10)));
            CheckoutStatus[] Statuses() => [WorksharingUtils.GetCheckoutStatus(doc, duct), WorksharingUtils.GetCheckoutStatus(doc, other)];
            var before = Statuses();
            var request = new DuctHealRequest([
                new DuctHealGroup("ring", [new DuctHealItem("gap", DuctHealKind.Join, DuctHealPinnedProofTests.Key(end), DuctHealPinnedProofTests.Key(facing))])
            ]);
            var result = ObservedDuctWrites.Heal(doc, request, true).Groups.Single();
            var after = Statuses();
            TestContext.Out.WriteLine($"preview: {result.Outcome} / item {result.Items.Single().Outcome} {result.Items.Single().Reason}");
            TestContext.Out.WriteLine($"ducts {duct.Value()},{other.Value()} checkout before {string.Join(",", before)}, after {string.Join(",", after)}; modified {doc.IsModified}");
            Assert.Multiple(() => {
                Assert.That(before, Is.All.EqualTo(CheckoutStatus.NotOwned), "the fresh local must own neither target");
                Assert.That(result.Outcome, Is.EqualTo("refused"));
                Assert.That(result.Items.Single().Outcome, Is.EqualTo("refused"));
                Assert.That(result.Items.Single().Reason, Does.Contain("workshared"));
                Assert.That(after, Is.All.EqualTo(CheckoutStatus.NotOwned), "refused preview must leave neither target borrowed");
                Assert.That(doc.IsModified, Is.False);
            });
        } finally {
            Try(() => WorksharingUtils.RelinquishOwnership(doc, new RelinquishOptions(true), new TransactWithCentralOptions()));
            Try(() => doc.Close(false));
            Try(() => Directory.Delete(dir, true));
        }
    }

    private static void Try(Action act) {
        try {
            act();
        } catch (Exception ex) {
            TestContext.Out.WriteLine($"cleanup: {ex.Message}");
        }
    }
}
