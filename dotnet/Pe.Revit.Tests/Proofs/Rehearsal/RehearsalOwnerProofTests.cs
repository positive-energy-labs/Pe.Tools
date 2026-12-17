using System.IO;
using Autodesk.Revit.DB.Mechanical;
using Pe.Revit.Global.Lib.Mep;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Rehearsal;
using Pe.Revit.Space;
using Pe.Revit.Tests.Proofs;
using Pe.Shared.RevitData.Ducts;
using Pe.Shared.RevitData.Rehearsal;
using Pe.Shared.RevitData.Space;

namespace Pe.Revit.Tests.Rehearsal;

/// <summary>
///     J9 native rehearsal owner proofs (compile-verified on Linux; owed for post-restoration R25 execution).
///     Exercises the single Stage B owner (<see cref="RehearsalRunner" />) directly:
///     (1) in-place rehearsal materializes edits, collects named system readings + Space staging inside the group,
///         rolls back, verifies restoration, and records a conservative rehearsal epoch;
///     (2) legality gate refuses existing-element edits on a file-central local before opening any transaction (0 borrowed);
///     (3) purely additive duct rehearsal on a file-central local succeeds in place with 0 borrowed (J1 arm 2);
///     (4) cooperative cancellation mid-recipe stops before step 2, rolls back step 1, and returns Cancelled with restoration proof.
/// </summary>
[TestFixture]
public sealed class RehearsalOwnerProofTests {
    [Test]
    public void In_place_rehearsal_restores_and_captures_systems_region_and_epoch(UIApplication ui) {
        var app = ui.Application;
        RevitTestFailureGuard.EnsureInstalled(app);
        var stagingRoot = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory("rehearsal-owner-staging");
        var prevStaging = SpaceStaging.RootOverride;
        SpaceStaging.RootOverride = stagingRoot;
        var doc = app.NewProjectDocument(Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData),
            $"Autodesk\\RVT {app.VersionNumber}\\Templates\\English-Imperial\\Mechanical-Default.rte"));
        try {
            var (left, right) = DuctHealPinnedProofTests.Ring(doc);
            var savePath = Path.Combine(stagingRoot, "ring.rvt");
            doc.SaveAs(savePath);
            Assert.That(doc.IsModified, Is.False);

            var (a, b) = (
                DuctHealPinnedProofTests.End(left, new XYZ(10, 0, 10)),
                DuctHealPinnedProofTests.End(right, new XYZ(10 + 2.0 / 12, 0, 10)));
            var request = new DuctHealRequest([
                new DuctHealGroup("ring", [
                    new DuctHealItem("gap", DuctHealKind.Join, DuctHealPinnedProofTests.Key(a), DuctHealPinnedProofTests.Key(b))
                ])
            ]);
            var spec = new RehearsalRunSpec(
                Name: "j9-in-place-heal",
                MutatesExistingElements: true,
                Alternative: new RehearsalAlternativeRef("alt-j9", 1),
                TrackElementIds: [left.Id.Value(), right.Id.Value()]);

            var exec = DuctHealer.Rehearse(
                doc,
                request,
                spec,
                captureRegion: (ctx, _) => {
                    var created = ctx.CollectCreatedUniqueIds();
                    Assert.That(created, Is.Not.Empty, "union fitting must exist before rollback");
                    using var staging = SpaceStaging.Begin();
                    return Scene.Capture(doc, new SceneRequest(UniqueIds: created, FocusOnly: true, ContextRepresentation: SceneContextRepresentation.None),
                        ctx.CancellationToken, staging).Artifact.Evidence.Staging;
                });

            var outcome = exec.Outcome;
            var latestEpoch = RehearsalEpochLog.Latest(outcome.OpeningFence);
            Assert.Multiple(() => {
                Assert.That(outcome.State, Is.EqualTo(RehearsalState.Confirmed), outcome.Reason);
                Assert.That(outcome.Method, Is.EqualTo(RehearsalMethod.InPlace));
                Assert.That(outcome.Restoration.Confirmed, Is.True);
                Assert.That(outcome.Restoration.RollbackSucceeded, Is.True);
                Assert.That(outcome.Restoration.Residue, Is.Empty);
                Assert.That(outcome.Restoration.RevisionAfter, Is.GreaterThan(outcome.Restoration.RevisionBefore));
                Assert.That(outcome.Restoration.Opaque, Is.True);
                Assert.That(outcome.CreatedUniqueIds, Is.Not.Empty);
                Assert.That(outcome.Systems, Is.Not.Empty);
                Assert.That(outcome.Region, Is.Not.Null);
                Assert.That(outcome.Region!.Snapshot, Is.Not.Null);
                Assert.That(outcome.Epoch, Is.Not.Null);
                Assert.That(outcome.Epoch!.ConservativeCacheInvalidationPreserved, Is.True);
                Assert.That(latestEpoch, Is.EqualTo(outcome.Epoch));
                Assert.That(doc.IsModified, Is.False);
                foreach (var uid in outcome.CreatedUniqueIds)
                    Assert.That(doc.GetElement(uid), Is.Null, "rehearsal-created element must not survive rollback");
            });
        } finally {
            SpaceStaging.RootOverride = prevStaging;
            _ = doc.Close(false);
            if (Directory.Exists(stagingRoot)) Directory.Delete(stagingRoot, true);
        }
    }

    [Test]
    public void Gate_refuses_existing_element_edit_on_file_central_and_admits_purely_additive_with_zero_borrowed(UIApplication ui) {
        var app = ui.Application;
        RevitTestFailureGuard.EnsureInstalled(app);
        var dir = Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), $"pe-j9-ws-{Guid.NewGuid():N}")).FullName;
        var central = Path.Combine(dir, "central.rvt");
        var local = Path.Combine(dir, "local.rvt");
        Document? doc = null;
        try {
            var seed = app.NewProjectDocument(Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData),
                $"Autodesk\\RVT {app.VersionNumber}\\Templates\\English-Imperial\\Mechanical-Default.rte"));
            var (left, _) = DuctHealPinnedProofTests.Ring(seed);
            var existingDuctId = left.Id;
            seed.EnableWorksharing("Shared Levels and Grids", "Workset1");
            var save = new SaveAsOptions { OverwriteExistingFile = true, MaximumBackups = 1 };
            save.SetWorksharingOptions(new WorksharingSaveAsOptions { SaveAsCentral = true });
            seed.SaveAs(central, save);
            _ = seed.Close(false);

            WorksharingUtils.CreateNewLocal(
                ModelPathUtils.ConvertUserVisiblePathToModelPath(central),
                ModelPathUtils.ConvertUserVisiblePathToModelPath(local));
            doc = app.OpenDocumentFile(ModelPathUtils.ConvertUserVisiblePathToModelPath(local), new OpenOptions());
            WorksharingUtils.RelinquishOwnership(doc, new RelinquishOptions(true), new TransactWithCentralOptions());

            // 1. Existing-element edit must be refused before opening any transaction.
            var executedExisting = false;
            var refused = RehearsalRunner.RunInPlace(
                doc,
                new RehearsalRunSpec("j9-ws-existing", MutatesExistingElements: true, WorkerAvailable: false),
                _ => { executedExisting = true; return true; }).Outcome;

            // 2. Purely additive duct on file central is legal (J1 arm 2) and must borrow 0 elements.
            var systemType = Rehearse.First<MechanicalSystemType>(doc, t => t.SystemClassification == MEPSystemClassification.SupplyAir).Id;
            var ductType = Rehearse.First<DuctType>(doc, t => t.Shape == ConnectorProfileType.Round).Id;
            var levelId = new FilteredElementCollector(doc).OfClass(typeof(Level)).Cast<Level>().OrderBy(l => l.ProjectElevation).First().Id;
            var additive = RehearsalRunner.RunInPlace(
                doc,
                new RehearsalRunSpec("j9-ws-additive", MutatesExistingElements: false, WorkerAvailable: false),
                ctx => ctx.CommitStep("add-duct", () =>
                    Duct.Create(ctx.Document, systemType, ductType, levelId, new XYZ(0, 30, 10), new XYZ(10, 30, 10)).UniqueId)).Outcome;

            var ownedAfter = Ownership.Take(doc).Owned;
            Assert.Multiple(() => {
                Assert.That(executedExisting, Is.False);
                Assert.That(refused.State, Is.EqualTo(RehearsalState.Refused));
                Assert.That(refused.Route.Kind, Is.EqualTo(RehearsalRouteKind.Refused));
                Assert.That(refused.Route.Reason, Is.EqualTo(RehearsalRouteReason.WorksharedExistingElementEdit));
                Assert.That(refused.Restoration.RevisionAfter, Is.EqualTo(refused.Restoration.RevisionBefore));

                Assert.That(additive.State, Is.EqualTo(RehearsalState.Confirmed), additive.Reason);
                Assert.That(additive.Restoration.Confirmed, Is.True);
                Assert.That(additive.Restoration.Residue, Is.Empty);
                Assert.That(additive.CreatedUniqueIds, Is.Not.Empty);
                Assert.That(ownedAfter, Is.Empty, "neither refused edit nor additive rehearsal may borrow elements");
                Assert.That(WorksharingUtils.GetCheckoutStatus(doc, existingDuctId), Is.EqualTo(CheckoutStatus.NotOwned));
            });
        } finally {
            if (doc is { IsValidObject: true }) {
                try { WorksharingUtils.RelinquishOwnership(doc, new RelinquishOptions(true), new TransactWithCentralOptions()); } catch { }
                _ = doc.Close(false);
            }
            if (Directory.Exists(dir)) Directory.Delete(dir, true);
        }
    }

    [Test]
    public void Cooperative_cancel_mid_recipe_rolls_back_and_reports_cancelled_with_restoration_proof(UIApplication ui) {
        var app = ui.Application;
        RevitTestFailureGuard.EnsureInstalled(app);
        var dir = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory("rehearsal-cancel");
        var doc = app.NewProjectDocument(Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData),
            $"Autodesk\\RVT {app.VersionNumber}\\Templates\\English-Imperial\\Mechanical-Default.rte"));
        try {
            doc.SaveAs(Path.Combine(dir, "cancel.rvt"));
            var systemType = Rehearse.First<MechanicalSystemType>(doc, t => t.SystemClassification == MEPSystemClassification.SupplyAir).Id;
            var ductType = Rehearse.First<DuctType>(doc, t => t.Shape == ConnectorProfileType.Round).Id;
            var levelId = new FilteredElementCollector(doc).OfClass(typeof(Level)).Cast<Level>().OrderBy(l => l.ProjectElevation).First().Id;

            using var cts = new CancellationTokenSource();
            string? step1Uid = null;
            var step2Ran = false;
            var readsRan = false;

            var exec = RehearsalRunner.RunInPlace<string?>(
                doc,
                new RehearsalRunSpec("j9-cancel-mid-recipe", MutatesExistingElements: false, CancellationToken: cts.Token),
                executeSteps: ctx => {
                    step1Uid = ctx.CommitStep("step-1-duct", () =>
                        Duct.Create(ctx.Document, systemType, ductType, levelId, new XYZ(0, 0, 10), new XYZ(10, 0, 10)).UniqueId);
                    cts.Cancel();
                    ctx.ThrowIfCancellationRequested();
                    step2Ran = true;
                    return step1Uid;
                },
                readAfterCommit: (_, val) => {
                    readsRan = true;
                    return new RehearsalReadings<string?>(val);
                });

            Assert.Multiple(() => {
                Assert.That(step1Uid, Is.Not.Null.And.Not.Empty);
                Assert.That(step2Ran, Is.False);
                Assert.That(readsRan, Is.False);
                Assert.That(exec.Value, Is.Null);
                Assert.That(exec.Outcome.State, Is.EqualTo(RehearsalState.Cancelled));
                Assert.That(exec.Outcome.Restoration.Confirmed, Is.True);
                Assert.That(exec.Outcome.Restoration.RollbackSucceeded, Is.True);
                Assert.That(exec.Outcome.Restoration.Residue, Is.Empty);
                Assert.That(doc.GetElement(step1Uid!), Is.Null, "step 1 duct must be rolled back on cancellation");
                Assert.That(doc.IsModified, Is.False);
            });
        } finally {
            _ = doc.Close(false);
            if (Directory.Exists(dir)) Directory.Delete(dir, true);
        }
    }
}
