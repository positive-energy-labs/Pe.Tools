using System.Reflection;
using Newtonsoft.Json;
using Pe.Revit.Global.Lib.Mep;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.RevitData.Ducts;

namespace Pe.Revit.Tests;

[TestFixture]
public sealed class DuctSlotChainTests {
    /// <summary>
    ///     What the early door check prevents: the store stage keeps a recovery file and posts a notice before the
    ///     fitting stage meets the door, and the group's rollback undoes neither.
    /// </summary>
    [Test]
    public void An_apply_refused_at_the_write_door_keeps_no_recovery_file_and_posts_no_notice(UIApplication uiApplication) {
        var app = uiApplication.Application;
        RevitTestFailureGuard.EnsureInstalled(app);
        PeLossServer.Register();
        var document = app.NewProjectDocument(Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData),
            $"Autodesk\\RVT {app.VersionNumber}\\Templates\\English-Imperial\\Mechanical-Default.rte"));
        try {
            _ = Proofs.DuctHealPinnedProofTests.Ring(document);
            var elbow = new FilteredElementCollector(document).OfCategory(BuiltInCategory.OST_DuctFitting)
                .WhereElementIsNotElementType().First();
            var owner = DuctLossStore.Owner;
            var raw = $$$"""{"owner":"duct-losses","version":2,"data":{"roles":{"42":{"role":"fan"}},"test":"{{{Guid.NewGuid():N}}}"}}""";
            using (var plant = new Transaction(document, "Plant an unreadable duct store")) {
                _ = plant.Start();
                _ = SharedParameterBinder.EnsureProjectBinding(document, OwnerBlobStore.Spec(owner), [BuiltInCategory.OST_ProjectInformation]);
                document.Regenerate();
                Assert.That(document.ProjectInformation.get_Parameter(owner.Guid).Set(raw), Is.True);
                Assert.That(plant.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }
            var method = elbow.get_Parameter(BuiltInParameter.RBS_DUCT_FITTING_LOSS_METHOD_SERVER_PARAM).AsString();
            using var isolated = new OwnerBlobRecoveryFixture();
            var request = new DuctApplyRequest(null,
                [new DuctFittingWrite(elbow.Id.Value(), DuctFittingMethod.PeServer, 0, null, null, null, [new DuctLossResult(0.1, 0.5)])],
                [], [], [], [], [], new DuctLossStore {
                    Roles = new() { [document.ProjectInformation.UniqueId] = new DuctRoleRecord("passive", DateTimeOffset.UnixEpoch) }
                });

            // The store's home is declared and the fitting's entity home is not.
            using var homes = Pe.Shared.Product.HomeDoor.Enter("x", ["ductLosses"]);
            var preview = ObservedDuctWrites.Apply(document, request, true);
            Assert.That(preview.Writes.Where(w => w.Kind is "store" or "fitting").Select(w => $"{w.Kind} {w.Outcome} {w.Reason}".Trim()),
                Is.EquivalentTo(new[] { "store planned", "fitting planned" }), "both writes must reach the stages");
            Assert.That(preview.Replacement, Is.Not.Null);

            Assert.That(() => ObservedDuctWrites.Apply(document, request with { Replacement = preview.Replacement }, false),
                Throws.InvalidOperationException.With.Message.Contains("'x'").And.Message.Contains($"'entity:{DuctLossResult.Owner.Guid:D}'"));
            Assert.Multiple(() => {
                Assert.That(Directory.GetFileSystemEntries(isolated.Root), Is.Empty, "no recovery file and no notice");
                Assert.That(document.ProjectInformation.get_Parameter(owner.Guid).AsString(), Is.EqualTo(raw));
                Assert.That(elbow.get_Parameter(BuiltInParameter.RBS_DUCT_FITTING_LOSS_METHOD_SERVER_PARAM).AsString(), Is.EqualTo(method));
            });
        } finally {
            _ = document.Close(false);
        }
    }

    [Test]
    public void Null_snapshot_overrides_use_defaults_instead_of_stored_slot_receipts(UIApplication uiApplication) {
        // No operation runs in a test, so it names the homes it writes for the write door.
        using var homes = Pe.Shared.Product.HomeDoor.Enter("test", ["ductLosses", "ductLossResults", "specificCoefficient", "specificLoss"]);
        var document = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            Assert.That(document.IsWorkshared, Is.False);
            using var group = new TransactionGroup(document, "Snapshot stored slot receipt and revert");
            group.Start();
            var slots = new DuctParameterSlotOverrides { FanFlow = "Stored Fan Flow" };
            var request = new DuctApplyRequest(slots, [], [], [], [], [], [],
                new DuctLossStore { Version = DuctLossStore.CurrentVersion });
            var applied = ObservedDuctWrites.Apply(document, request, false);
            Assert.That(applied.Writes.Any(w => w.Kind == "store" && w.Outcome == "written"), Is.True);
            Assert.That(DuctApplier.ReadStore(document).Store!.Slots!.FanFlow, Is.EqualTo("Stored Fan Flow"));

            var snapshot = DuctSnapshots.Snapshot(document, overrides: null,
                selector: new DuctSnapshotSelector(Kind: DuctSelectorKind.Roster), metadataOnly: true);
            Assert.Multiple(() => {
                Assert.That(snapshot.Slots.FanFlow, Is.EqualTo(new DuctParameterSlotOverrides().Resolve().FanFlow));
                Assert.That(snapshot.Store!.Slots!.FanFlow, Is.EqualTo("Stored Fan Flow"));
            });
            group.RollBack();
            Assert.That(DuctApplier.ReadStore(document).Store, Is.Null);
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(document);
        }
    }

    [Test]
    public void Applied_slot_receipts_do_not_override_next_request_defaults(UIApplication uiApplication) {
        // No operation runs in a test, so it names the homes it writes for the write door.
        using var homes = Pe.Shared.Product.HomeDoor.Enter("test", ["ductLosses", "ductLossResults", "specificCoefficient", "specificLoss"]);
        var document = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            Assert.That(document.IsWorkshared, Is.False, "Writes require a disposable non-workshared document");
            Assert.That(DuctApplier.ReadStore(document).Store, Is.Null);
            using var group = new TransactionGroup(document, "CL protocol apply and revert");
            group.Start();
            var settings = (JsonSerializerSettings)typeof(Op)
                .GetField("JsonSettings", BindingFlags.NonPublic | BindingFlags.Static)!.GetValue(null)!;
            DuctParameterSlotOverrides Decode(string json) => JsonConvert.DeserializeObject<DuctParameterSlotOverrides>(json, settings)!;
            var slots = Decode("""{"fanFlow":"PE_M_Fan_AirFlow","terminalFlow":"revit:Flow"}""");
            var initial = new DuctApplyRequest(slots, [], [], [], [], [], [],
                new DuctLossStore { Version = DuctLossStore.CurrentVersion });
            var applied = ObservedDuctWrites.Apply(document, initial, false);
            Assert.That(applied.Writes.Any(w => w.Kind == "store" && w.Outcome == "written"), Is.True);

            // The store is a receipt; omitted request slots use the C# defaults.
            var inputs = DuctSnapshots.Snapshot(document, Decode("{}"),
                selector: new DuctSnapshotSelector(Kind: DuctSelectorKind.Roster), metadataOnly: true);
            Assert.Multiple(() => {
                Assert.That(inputs.Slots, Is.EqualTo(new DuctParameterSlotOverrides().Resolve()));
                Assert.That(inputs.Store!.Slots!.FanFlow, Is.EqualTo("PE_M_Fan_AirFlow"));
                Assert.That(inputs.Store.Slots.TerminalFlow, Is.EqualTo("revit:Flow"));
            });
            var next = initial with { Slots = Decode("{}"), Store = inputs.Store! };
            var preview = ObservedDuctWrites.Apply(document, next, true);
            Assert.That(preview.Writes.Where(w => w.Kind == "slot").Select(w => w.Key),
                Is.EquivalentTo(new[] { "fanFlow", "terminalFlow" }), "the receipt reports the names this request would write");
            var partial = DuctSnapshots.Snapshot(document, Decode("""{"componentDrop":"Damper Drop"}"""),
                selector: new DuctSnapshotSelector(Kind: DuctSelectorKind.Roster), metadataOnly: true);
            Assert.Multiple(() => {
                Assert.That(partial.Slots.ComponentDrop, Is.EqualTo("Damper Drop"));
                Assert.That(partial.Slots.FanFlow, Is.EqualTo(inputs.Slots.FanFlow));
                Assert.That(partial.Slots.TerminalFlow, Is.EqualTo(inputs.Slots.TerminalFlow));
            });
            group.RollBack();
            Assert.That(DuctApplier.ReadStore(document).Store, Is.Null, "Independent readback after revert");
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(document);
        }
    }
}
