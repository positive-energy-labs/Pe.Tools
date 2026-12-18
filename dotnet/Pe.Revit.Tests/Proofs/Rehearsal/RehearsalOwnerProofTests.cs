using System.IO;
using Autodesk.Revit.DB.Mechanical;
using Pe.App.Host;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Global.Lib.Mep;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Placement;
using Pe.Revit.Rehearsal;
using Pe.Revit.Space;
using Pe.Revit.Tests.Proofs;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Ducts;
using Pe.Shared.RevitData.Placement;
using Pe.Shared.RevitData.Rehearsal;
using Pe.Shared.RevitData.Space;

namespace Pe.Revit.Tests.Rehearsal;

/// <summary>
///     J9 native rehearsal owner proofs (compile-verified on Linux; owed for post-restoration R25 execution).
///     Exercises the single Stage B owner (<see cref="RehearsalRunner" />) and <see cref="RehearsalBridgeOps" />:
///     (1) in-place duct-heal rehearsal materializes edits, collects named system readings + Space staging inside the
///         group, rolls back, verifies restoration (including modified-element content digests), and emits epoch data;
///     (2) in-place placement-commit rehearsal runs Solve/Commit via CommitStep, reads merged system, and restores;
///     (3) legality gate refuses file-central workshared docs before opening any transaction (0 borrowed, unopened stamp);
///     (4) dirty document edited twice before rehearsal (unchanged VersionGuid) verifies modified-element content digests;
///     (5) cooperative cancellation mid-recipe stops before step 2, rolls back step 1, and returns Cancelled with proof;
///     (6) rehearsal.run refuses a caller-supplied recipeSha256 that disagrees with the canonical recipe hash.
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
            // Use an open round Supply Air duct (with a Caps routing rule) and cap one open end while leaving the
            // other open. Closing an equipment-less, terminal-less 5-duct ring into a closed loop dissolves Revit's
            // auto-generated MechanicalSystem at commit; capping one end of an open run keeps the MechanicalSystem
            // intact so Stage B captures real post-commit system readings before rollback.
            Duct duct;
            using (var tx = new Transaction(doc, "rehearsal owner proof: open supply duct")) {
                _ = tx.Start();
                var systemType = Rehearse.First<MechanicalSystemType>(doc,
                    t => t.SystemClassification == MEPSystemClassification.SupplyAir).Id;
                var ductType = Rehearse.First<DuctType>(doc, d => d.Shape == ConnectorProfileType.Round
                    && d.RoutingPreferenceManager.GetNumberOfRules(RoutingPreferenceRuleGroupType.Caps) > 0).Id;
                var levelId = new FilteredElementCollector(doc).OfClass(typeof(Level)).Cast<Level>()
                    .OrderBy(l => l.Elevation).First().Id;
                duct = Duct.Create(doc, systemType, ductType, levelId, new XYZ(0, 0, 10), new XYZ(10, 0, 10));
                _ = duct.get_Parameter(BuiltInParameter.RBS_CURVE_DIAMETER_PARAM).Set(8d / 12);
                _ = tx.Commit();
            }

            var savePath = Path.Combine(stagingRoot, "open-duct.rvt");
            doc.SaveAs(savePath);
            Assert.That(doc.IsModified, Is.False);
            var expectedSystemId = (duct.MEPSystem as MechanicalSystem)?.Id.Value();
            Assert.That(expectedSystemId, Is.Not.Null, "open duct must belong to a MechanicalSystem before rehearsal");

            var openEnd = DuctHealPinnedProofTests.End(duct, new XYZ(10, 0, 10));
            var request = new DuctHealRequest([
                new DuctHealGroup("open-duct", [
                    new DuctHealItem("cap", DuctHealKind.Cap, DuctHealPinnedProofTests.Key(openEnd), null)
                ])
            ]);
            var expectedSha = DuctHealer.ComputeRecipeSha(request);
            var spec = new RehearsalRunSpec(
                Name: "j9-in-place-heal",
                RecipeKind: RehearsalRecipeKind.DuctHeal,
                RecipeSha256: expectedSha,
                Alternative: new RehearsalAlternativeRef("alt-j9", 1),
                TrackElementIds: [duct.Id.Value()]);

            var exec = DuctHealer.Rehearse(
                doc,
                request,
                spec,
                captureRegion: (ctx, _) => {
                    var created = ctx.CollectCreatedUniqueIds();
                    Assert.That(created, Is.Not.Empty, "cap fitting must exist before rollback");
                    using var staging = SpaceStaging.Begin();
                    return Scene.Capture(doc, new SceneRequest(UniqueIds: created, FocusOnly: true, ContextRepresentation: SceneContextRepresentation.None),
                        ctx.CancellationToken, staging).Artifact.Evidence.Staging;
                });

            var outcome = exec.Outcome;
            var group = exec.Value?.Groups.SingleOrDefault();
            Assert.Multiple(() => {
                Assert.That(outcome.State, Is.EqualTo(RehearsalState.Confirmed), outcome.Reason);
                Assert.That(group?.Outcome, Is.EqualTo("planned"), group?.Reason);
                Assert.That(outcome.Method, Is.EqualTo(RehearsalMethod.InPlace));
                Assert.That(outcome.RecipeSha256, Is.EqualTo(expectedSha));
                Assert.That(outcome.Restoration.Opened, Is.True);
                Assert.That(outcome.Restoration.Confirmed, Is.True);
                Assert.That(outcome.Restoration.RollbackSucceeded, Is.True);
                Assert.That(outcome.Restoration.Residue, Is.Empty);
                Assert.That(outcome.Restoration.ChecksPerformed, Does.Contain("modified-element-geometry"));
                Assert.That(outcome.Restoration.ChecksPerformed, Does.Contain("tracked-parameter-digests"));
                Assert.That(outcome.Restoration.RevisionAfter, Is.GreaterThan(outcome.Restoration.RevisionBefore));
                Assert.That(outcome.Restoration.Opaque, Is.True);
                Assert.That(outcome.CreatedUniqueIds, Is.Not.Empty, "created unique ids must be recorded");
                Assert.That(outcome.Systems, Is.Not.Empty,
                    $"touched mechanical systems must be captured (group={group?.Outcome}, before={group?.SystemsBefore.Count}, after={group?.SystemsAfter.Count})");
                Assert.That(outcome.Systems.Any(s => s.Id == expectedSystemId), Is.True,
                    $"healed duct's mechanical system {expectedSystemId} must be captured");
                Assert.That(outcome.Region, Is.Not.Null);
                Assert.That(outcome.Region!.Snapshot, Is.Not.Null);
                Assert.That(outcome.Epoch, Is.Not.Null);
                Assert.That(outcome.Epoch!.RevisionAfter, Is.EqualTo(outcome.Restoration.RevisionAfter));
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
    public void Placement_conversion_rehearses_reads_merged_system_and_restores(UIApplication ui) {
        var root = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory("rehearsal-placement");
        try {
            using var f = new PlacementFixture(ui, root);
            var terminal = f.Terminal();
            long systemId = 0;
            f.Edit(() => {
                var port = f.Port(terminal);
                var system = MechanicalSystem.Create(f.Doc, Rehearse.First<MechanicalSystemType>(f.Doc,
                    t => t.SystemClassification == MEPSystemClassification.SupplyAir).Id, "PE Rehearsal SA");
                var set = new ConnectorSet();
                set.Insert(port);
                system.Add(set);
                systemId = system.Id.Value();
            });
            // Save before Solve so DraftIdentity binds the saved file key (SaveAs intentionally re-keys and invalidates drafts).
            f.Doc.SaveAs(Path.Combine(root, "placement.rvt"));
            _ = f.Solve(f.Intent(terminals: [terminal]));
            f.Doc.Save();
            var beforeSnap = f.Snapshot();
            Assert.That(f.Placeholders.Length, Is.GreaterThan(0));
            Assert.That(f.Real.Length, Is.Zero);

            var outcome = RehearsalBridgeOps.Execute(
                f.Doc,
                new RehearsalRunRequest(
                    Kind: RehearsalRecipeKind.PlacementCommit,
                    Alternative: new RehearsalAlternativeRef("alt-place", 1),
                    Placement: new PlacementRehearsalRecipe(f.Level.Name, IntentJson: null, ConvertDraft: true),
                    SystemIds: [systemId]));

            Assert.Multiple(() => {
                Assert.That(outcome.State, Is.EqualTo(RehearsalState.Confirmed), outcome.Reason);
                Assert.That(outcome.Method, Is.EqualTo(RehearsalMethod.InPlace));
                Assert.That(outcome.PlacementReport, Does.Contain("COMMITTED."));
                Assert.That(outcome.Systems.Any(s => s.Name == "PE Rehearsal SA" && s.Sections.Count > 0), Is.True,
                    "Stage B inner commit must merge converted ducts into PE Rehearsal SA");
                Assert.That(outcome.CreatedUniqueIds, Is.Not.Empty);
                Assert.That(outcome.Restoration.Opened, Is.True);
                Assert.That(outcome.Restoration.Confirmed, Is.True);
                Assert.That(outcome.Restoration.Residue, Is.Empty);
                Assert.That(f.Snapshot(), Is.EqualTo(beforeSnap), "placeholder draft must be restored verbatim");
                Assert.That(f.Real.Length, Is.Zero);
                Assert.That(f.Doc.IsModified, Is.False);
            });
        } finally {
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
    }

    // owner-preland-3: a rehearsal of "convert the current draft" records the draft it converted (generation and
    // content); a build pinned to it refuses a dragged draft under the same generation and a re-solved draft, and
    // converts exactly the rehearsed one.
    [Test]
    public void Convert_current_draft_rehearsal_pins_the_build_to_the_rehearsed_draft(UIApplication ui) {
        var root = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory("rehearsal-draft-pin");
        try {
            using var f = new PlacementFixture(ui, root);
            var terminal = f.Terminal();
            // Save before Solve so DraftIdentity binds the saved file key (SaveAs re-keys and invalidates drafts).
            f.Doc.SaveAs(Path.Combine(root, "pin.rvt"));
            var docKey = PeDocumentIdentity.KeyOf(f.Doc).Value;
            var levelKey = f.Level.Id.Value().ToString();
            PlacementDraftIdentity Rehearse() {
                var outcome = RehearsalBridgeOps.Execute(f.Doc, new RehearsalRunRequest(
                    Kind: RehearsalRecipeKind.PlacementCommit,
                    Alternative: new RehearsalAlternativeRef("alt-pin", 1),
                    Placement: new PlacementRehearsalRecipe(levelKey, IntentJson: null, ConvertDraft: true)));
                Assert.That(outcome.State, Is.EqualTo(RehearsalState.Confirmed), outcome.Reason);
                Assert.That(outcome.PlacementDraft, Is.Not.Null, "the run records the draft it converted");
                Assert.That(outcome.PlacementDraft, Is.EqualTo(DuctPlacer.CurrentDraft(f.Doc)), "restored to exactly that draft");
                Assert.That(outcome.PlacementDraft!.Generation, Is.EqualTo(f.Record!.Generation.ToString("D")));
                return outcome.PlacementDraft;
            }
            PlacementBuildOutcome Build(PlacementDraftIdentity pin) => PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
                PlacementBuildAction.Convert, levelKey, PlacementBuildMode.Manual, ExpectedDocumentKey: docKey,
                ExpectedGeneration: pin.Generation, ExpectedDraftDigest: pin.Digest));
            void Refused(PlacementDraftIdentity pin, string because) {
                var before = f.Snapshot();
                var outcome = Build(pin);
                Assert.That(outcome.State, Is.EqualTo(PlacementBuildState.Refused), because + ": " + outcome.Report);
                Assert.That(outcome.FailureKind, Is.EqualTo(PlacementFailureKind.StaleDraft), outcome.Reason);
                Assert.That((outcome.PlacedElementIds.Count, outcome.ResidueCount), Is.EqualTo((0, 0)));
                Assert.That(f.Snapshot(), Is.EqualTo(before), because + ": nothing converted");
                Assert.That(f.Real, Is.Empty);
            }

            f.Solve(f.Intent(terminals: [terminal]));
            var g1 = Rehearse();
            // The same generation, dragged after the rehearsal: new content.
            f.Edit(() => ElementTransformUtils.MoveElement(f.Doc, f.Placeholders.First().Id, new XYZ(0, 0.5, 0)));
            Assert.That(DuctPlacer.CurrentDraft(f.Doc)!.Generation, Is.EqualTo(g1.Generation));
            Assert.That(DuctPlacer.CurrentDraft(f.Doc)!.Digest, Is.Not.EqualTo(g1.Digest));
            Refused(g1, "dragged after the rehearsal");
            // Re-solved after the rehearsal: a new generation.
            f.Solve(f.Intent(terminals: [terminal]));
            Assert.That(f.Record!.Generation.ToString("D"), Is.Not.EqualTo(g1.Generation));
            Refused(g1, "re-solved after the rehearsal");
            // The rehearsed draft itself converts.
            var g2 = Rehearse();
            var converted = Build(g2);
            Assert.That(converted.State, Is.EqualTo(PlacementBuildState.Converted), converted.Report);
            Assert.That(converted.Generation, Is.EqualTo(g2.Generation));
        } finally {
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
    }

    [Test]
    public void Gate_refuses_file_central_before_opening_transaction_and_borrows_nothing(UIApplication ui) {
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
            // RelinquishOwnership marks the local dirty in R25; save local so the test starts clean before the refused call.
            doc.Save();
            Assert.That(doc.IsModified, Is.False, "relinquished local must start clean before refused rehearsal");

            var executed = false;
            var sha = DuctHealer.ComputeRecipeSha(new DuctHealRequest([]));
            var refused = RehearsalRunner.RunInPlace(
                doc,
                new RehearsalRunSpec("j9-ws-refused", RehearsalRecipeKind.DuctHeal, sha),
                _ => { executed = true; return true; }).Outcome;

            var ownedAfter = Ownership.Take(doc).Owned;
            Assert.Multiple(() => {
                Assert.That(executed, Is.False);
                Assert.That(refused.State, Is.EqualTo(RehearsalState.Refused));
                Assert.That(refused.Method, Is.Null);
                Assert.That(refused.Route.Kind, Is.EqualTo(RehearsalRouteKind.Refused));
                Assert.That(refused.Route.Reason, Is.EqualTo(RehearsalRouteReason.WorksharedFileCentral));
                Assert.That(refused.Restoration.Opened, Is.False);
                Assert.That(refused.Restoration.RollbackSucceeded, Is.Null);
                Assert.That(refused.Restoration.Confirmed, Is.False);
                Assert.That(refused.Restoration.RevisionAfter, Is.EqualTo(refused.Restoration.RevisionBefore));
                Assert.That(ownedAfter, Is.Empty, "refused rehearsal must borrow zero elements");
                Assert.That(WorksharingUtils.GetCheckoutStatus(doc, existingDuctId), Is.EqualTo(CheckoutStatus.NotOwned));
                Assert.That(doc.IsModified, Is.False);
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
    public void Dirty_document_edited_twice_before_rehearsal_verifies_modified_element_digests_and_restores(UIApplication ui) {
        var app = ui.Application;
        RevitTestFailureGuard.EnsureInstalled(app);
        var dir = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory("rehearsal-dirty-twice");
        var doc = app.NewProjectDocument(Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData),
            $"Autodesk\\RVT {app.VersionNumber}\\Templates\\English-Imperial\\Mechanical-Default.rte"));
        try {
            var (left, right) = DuctHealPinnedProofTests.Ring(doc);
            doc.SaveAs(Path.Combine(dir, "dirty-twice.rvt"));

            // Edit twice without saving so left's VersionGuid stops advancing (ElementVersionProofTests.cs:184-188).
            void EditComment(string text) {
                using var t = new Transaction(doc, "Dirty user edit");
                _ = t.Start();
                _ = left.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS).Set(text);
                _ = t.Commit();
            }
            EditComment("unsaved-edit-1");
            var versionAfterFirst = left.VersionGuid;
            EditComment("unsaved-edit-2");
            var versionAfterSecond = left.VersionGuid;
            Assert.That(versionAfterSecond, Is.EqualTo(versionAfterFirst), "second unsaved edit keeps the same VersionGuid");
            Assert.That(doc.IsModified, Is.True);

            var beforeLeftDigest = ElementVersionDigests.RowContentId(ElementVersionRowReader.ReadRow(left));
            var beforeLeftComment = left.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS).AsString();

            var (a, b) = (
                DuctHealPinnedProofTests.End(left, new XYZ(10, 0, 10)),
                DuctHealPinnedProofTests.End(right, new XYZ(10 + 2.0 / 12, 0, 10)));
            var request = new DuctHealRequest([
                new DuctHealGroup("ring", [
                    new DuctHealItem("gap", DuctHealKind.Join, DuctHealPinnedProofTests.Key(a), DuctHealPinnedProofTests.Key(b))
                ])
            ]);

            var outcome = DuctHealer.Rehearse(doc, request).Outcome;
            var afterLeftDigest = ElementVersionDigests.RowContentId(ElementVersionRowReader.ReadRow(left));
            var afterLeftComment = left.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS).AsString();

            Assert.Multiple(() => {
                Assert.That(outcome.State, Is.EqualTo(RehearsalState.Confirmed), outcome.Reason);
                Assert.That(outcome.Restoration.Opened, Is.True);
                Assert.That(outcome.Restoration.Confirmed, Is.True);
                Assert.That(outcome.Restoration.Residue, Is.Empty);
                Assert.That(outcome.Restoration.ChecksPerformed, Does.Contain("modified-element-geometry"));
                Assert.That(outcome.Restoration.ChecksPerformed, Does.Contain("tracked-parameter-digests"));
                Assert.That(afterLeftDigest, Is.EqualTo(beforeLeftDigest));
                Assert.That(afterLeftComment, Is.EqualTo(beforeLeftComment));
                Assert.That(doc.IsModified, Is.True, "pre-existing unsaved user edits must remain dirty");
            });
        } finally {
            _ = doc.Close(false);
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
            var sha = DuctHealer.ComputeRecipeSha(new DuctHealRequest([]));

            var exec = RehearsalRunner.RunInPlace<string?>(
                doc,
                new RehearsalRunSpec("j9-cancel-mid-recipe", RehearsalRecipeKind.DuctHeal, sha, CancellationToken: cts.Token),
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
                Assert.That(exec.Outcome.Restoration.Opened, Is.True);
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

    [Test]
    public void Bridge_op_refuses_mismatched_recipe_sha_before_opening_transaction(UIApplication ui) {
        var app = ui.Application;
        RevitTestFailureGuard.EnsureInstalled(app);
        var doc = app.NewProjectDocument(Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData),
            $"Autodesk\\RVT {app.VersionNumber}\\Templates\\English-Imperial\\Mechanical-Default.rte"));
        try {
            var revBefore = PeDocumentIdentity.Observe(doc).Revision;
            var ex = Assert.Throws<BridgeOperationException>(() =>
                RehearsalBridgeOps.Execute(doc, new RehearsalRunRequest(
                    Kind: RehearsalRecipeKind.DuctHeal,
                    RecipeSha256: "deadbeef",
                    DuctHeal: new DuctHealRequest([]))));
            Assert.Multiple(() => {
                Assert.That(ex!.Issues.Any(i => i.Code == RehearsalIdentityRules.RecipeShaMismatchCode), Is.True);
                Assert.That(PeDocumentIdentity.Observe(doc).Revision, Is.EqualTo(revBefore));
            });
        } finally {
            _ = doc.Close(false);
        }
    }
}
