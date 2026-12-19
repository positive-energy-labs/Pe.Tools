using Autodesk.Revit.DB.Mechanical;
using Pe.Revit.Global.Lib.Mep;
using Pe.Shared.RevitData.Ducts;

namespace Pe.Revit.Tests.Proofs;

/// <summary>
///     The native duct write guard on a real document (raze MAP R4). An expectation is taken, the model is changed by
///     hand, and the original expectation is sent: the door refuses every write, names the element and the part that
///     moved, and leaves the document as it was. The same request with an expectation of the model as it now is passes
///     the guard and changes nothing it does not name. The fixture is the pinned-heal ring built in code from the year's
///     Mechanical-Default template, so it needs no saved model.
/// </summary>
[TestFixture]
public sealed class DuctWriteGuardProofTests {
    [Test]
    public void A_moved_fitting_refuses_the_whole_apply_and_a_fresh_expectation_writes_only_its_target(UIApplication uiapp) {
        // No operation runs in a test, so it names the homes it writes for the write door.
        using var homes = Pe.Shared.Product.HomeDoor.Enter("test", ["ductLosses", "ductLossResults", "specificCoefficient", "specificLoss"]);
        var doc = Project(uiapp.Application);
        try {
            _ = DuctHealPinnedProofTests.Ring(doc);
            var elbow = new FilteredElementCollector(doc).OfCategory(BuiltInCategory.OST_DuctFitting)
                .WhereElementIsNotElementType().OrderBy(e => e.Id.Value()).First();
            var request = new DuctApplyRequest(null,
                [new DuctFittingWrite(elbow.Id.Value(), DuctFittingMethod.SpecificCoefficient, 0.37, null, null, null)],
                [], [], [], [], [], DuctApplier.ReadStore(doc).Store ?? new DuctLossStore { Version = DuctLossStore.CurrentVersion });
            var proposed = DuctWriteGuards.Observed(doc, request);
            Assert.That(proposed.Expect!.Targets.Select(t => t.Id), Has.Member(elbow.Id.Value()).And.Count.EqualTo(3),
                "the elbow and the two ducts it joins are covered");

            using (var t = new Transaction(doc, "duct write guard proof: move the elbow by hand")) {
                _ = t.Start();
                ElementTransformUtils.MoveElement(doc, elbow.Id, new XYZ(0, 0, 0.5));
                _ = t.Commit();
            }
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

            var others = Others(doc, elbow.Id);
            var applied = DuctApplier.Apply(doc, DuctWriteGuards.Observed(doc, request), false);
            Assert.Multiple(() => {
                Assert.That(applied.Writes.Single(w => w.Kind == "fitting").Outcome, Is.EqualTo("written"),
                    applied.Writes.Single(w => w.Kind == "fitting").Reason);
                Assert.That(Others(doc, elbow.Id), Is.EqualTo(others), "an element the write does not name changed");
            });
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

            using (var t = new Transaction(doc, "duct write guard proof: edit a comment by hand")) {
                _ = t.Start();
                Assert.That(left.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS).Set("edited after the proposal"), Is.True);
                _ = t.Commit();
            }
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

    private static Document Project(Autodesk.Revit.ApplicationServices.Application app) {
        RevitTestFailureGuard.EnsureInstalled(app);
        return app.NewProjectDocument(Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData),
            $"Autodesk\\RVT {app.VersionNumber}\\Templates\\English-Imperial\\Mechanical-Default.rte"));
    }

    /// <summary>Every duct and duct fitting by its measured guard state, and the duct store's fingerprint.</summary>
    private static string State(Document doc) =>
        string.Join("\n", Ducts(doc).Select(e => $"{e.Id.Value()} {DuctSnapshots.TargetState(e, DuctSnapshots.LossSchemas())}")
            .Append("store " + DuctWriteState.Store(OwnerBlobStore.Read(doc, DuctLossStore.Owner).Raw)));

    private static string Others(Document doc, ElementId target) =>
        string.Join("\n", Ducts(doc).Where(e => e.Id != target).Select(e => $"{e.Id.Value()} {DuctSnapshots.TargetState(e, DuctSnapshots.LossSchemas())}"));

    private static IEnumerable<Element> Ducts(Document doc) =>
        new FilteredElementCollector(doc).WherePasses(new ElementMulticategoryFilter(new List<BuiltInCategory> {
            BuiltInCategory.OST_DuctCurves, BuiltInCategory.OST_DuctFitting
        })).WhereElementIsNotElementType().ToElements().OrderBy(e => e.Id.Value());
}
