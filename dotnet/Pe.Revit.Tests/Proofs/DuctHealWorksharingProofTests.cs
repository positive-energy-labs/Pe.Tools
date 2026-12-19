using Autodesk.Revit.DB.Mechanical;
using Pe.Revit.Global.Lib.Mep;
using Pe.Shared.RevitData.Ducts;

namespace Pe.Revit.Tests.Proofs;

/// <summary>
///     Documents how the single native rehearsal owner (<c>RehearsalRunner</c>) gates a <c>ducts.heal</c> preview
///     on a workshared model (J1 arm 2 / D8 drive 2026-10-30). The fixture is the pinned proof's ring, made a
///     file-based central in a temp folder and opened as a new local that owns nothing; a join preview across the
///     ring's gap mutates two existing ducts, so the portable legality gate refuses it before opening any transaction
///     and leaves zero elements borrowed. A join rather than a cap: a cap rests on its end's measured flow, which the
///     native preflight withholds under network-based calculations, and that refusal would mask this gate on any
///     template using them (raze MAP R4). The join's evidence reads no flow, so the witness holds under either engine.
/// </summary>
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
            // The central keeps its creator's worksets editable; give everything back so the local starts owning nothing.
            WorksharingUtils.RelinquishOwnership(doc, new RelinquishOptions(true), new TransactWithCentralOptions());
            // RelinquishOwnership marks the local dirty in R25; save local so the test starts clean before the refused preview.
            doc.Save();
            Assert.That(doc.IsModified, Is.False, "relinquished local must start clean before refused preview");
            var (end, facing) = (DuctHealPinnedProofTests.End(doc.GetElement(duct), new XYZ(10, 0, 10)),
                DuctHealPinnedProofTests.End(doc.GetElement(other), new XYZ(10 + 2.0 / 12, 0, 10)));
            // A join mutates both ducts, so both must start and stay unowned.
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
