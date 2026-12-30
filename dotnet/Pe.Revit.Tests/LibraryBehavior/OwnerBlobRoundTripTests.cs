using Pe.Revit.Rooms;
using Pe.Revit.Extensions.ProjDocument;
using Newtonsoft.Json.Linq;
using Pe.Revit.Ducts;
using Pe.App.Generation.ParameterLinks;
using Pe.Revit.Partition;
using Pe.Revit.Takeoff;
using Pe.Shared.Product;
using System.Text;
using Pe.Shared.RevitData.Ducts;
using Pe.Shared.RevitData.Serialization;
using Pe.Shared.RevitData.Takeoffs;
using PeSdk.Public.Db;
using PeSdk.Public.Identity;
using PeSdk.Public.Ui;

namespace Pe.Revit.Tests;

[TestFixture]
public sealed class OwnerBlobRoundTripTests {
    private static readonly OwnerDescriptor[] ProjectOwners = [
        ParameterLinkProfile.Owner, DuctLossStore.Owner, SystemRegistry.Owner,
        EnclosureDeclaration.Owner, ProjectHomePointer.Owner
    ];

    private static string? Raw(Document document, OwnerDescriptor owner) =>
        document.ProjectInformation.get_Parameter(owner.Guid)?.AsString();

    private static (Document Document, string Path) SaveCloseReopen(Application application, Document document) {
        var path = Path.Combine(Path.GetTempPath(), $"pe-owner-blob-{Guid.NewGuid():N}.rvt");
        document.SaveAs(path, new SaveAsOptions { OverwriteExistingFile = true });
        RevitFamilyFixtureHarness.CloseDocument(document);
        return (application.OpenDocumentFile(path), path);
    }

    [Test]
    public void Rooms_record_round_trips_on_Project_Information_after_save_and_reopen(UIApplication ui) {
        using var homes = Pe.Shared.Product.HomeDoor.Enter("test", ["ductLosses", "parameterLinks", "regionRecord", "takeoffRegistry", "partitionEnclosure", "runTraces"]);
        var document = RevitFamilyFixtureHarness.CreateProjectDocument(ui.Application);
        string? path = null;
        try {
            RoomsDrawResult room;
            string viewId;
            using (var tx = new Transaction(document, "Draw Rooms round trip")) {
                Assert.That(tx.Start(), Is.EqualTo(TransactionStatus.Started));
                var view = CreateRoomsView(document);
                viewId = view.UniqueId;
                room = RoomRegions.Draw(document, new(viewId, [[[0, 0], [10, 0], [10, 10], [0, 10]]], "Office"));
                Assert.That(tx.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }
            var raw = Raw(document, RoomsRegionRecord.Owner);
            var traceId = RoomsRegionRecord.Read(document).OrThrow()!.TraceId;

            (document, path) = SaveCloseReopen(ui.Application, document);

            Assert.That(Raw(document, RoomsRegionRecord.Owner), Is.EqualTo(raw).And.Not.Empty);
            Assert.That(RoomsRegionRecord.Read(document).OrThrow()!.TraceId, Is.EqualTo(traceId));
            var actual = RoomRegions.Snapshot(document, viewId).Regions.Single();
            Assert.That(actual.UniqueId, Is.EqualTo(room.UniqueId));
            Assert.That(actual.Name, Is.EqualTo("Office"));
            var region = (FilledRegion)document.GetElement(actual.UniqueId);
            Assert.That(region.get_Parameter(RoomsRegionRecord.Owner.Guid), Is.Null);
            using (var tx = new Transaction(document, "Delete the first room by hand")) {
                Assert.That(tx.Start(), Is.EqualTo(TransactionStatus.Started));
                document.Delete(region.Id);
                Assert.That(tx.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }
            using (var tx = new Transaction(document, "Draw after native deletion")) {
                Assert.That(tx.Start(), Is.EqualTo(TransactionStatus.Started));
                _ = RoomRegions.Draw(document, new(viewId, [[[0, 0], [10, 0], [10, 10], [0, 10]]], "Replacement"));
                Assert.That(tx.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }
            Assert.That(RoomsRegionRecord.Read(document).OrThrow()!.Regions.ContainsKey(room.UniqueId), Is.False);
            Assert.That(RoomRegions.Snapshot(document, viewId).Regions.Single().Name, Is.EqualTo("Replacement"));
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(document);
            if (path != null) File.Delete(path);
        }
    }

    [Test]
    public void Rooms_snapshot_without_a_view_reads_every_plan_as_the_one_plan_reads_do(UIApplication ui) {
        using var homes = Pe.Shared.Product.HomeDoor.Enter("test", ["ductLosses", "parameterLinks", "regionRecord", "takeoffRegistry", "partitionEnclosure", "runTraces"]);
        var document = RevitFamilyFixtureHarness.CreateProjectDocument(ui.Application);
        try {
            string[] views;
            using (var tx = new Transaction(document, "Draw a room on each of two plans")) {
                Assert.That(tx.Start(), Is.EqualTo(TransactionStatus.Started));
                views = [CreateRoomsView(document).UniqueId, CreateRoomsView(document).UniqueId];
                foreach (var (view, name) in views.Zip(new[] { "Kitchen", "Bedroom" }, (view, name) => (view, name)))
                    _ = RoomRegions.Draw(document, new(view, [[[0, 0], [10, 0], [10, 10], [0, 10]]], name));
                Assert.That(tx.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }

            var house = RoomRegions.Snapshot(document);

            Assert.That(house.Regions.Select(region => (region.View, region.Name)),
                Is.EquivalentTo(new[] { (views[0], "Kitchen"), (views[1], "Bedroom") }));
            Assert.That(house.Unreadable, Is.Empty);
            Assert.That(house.Levels.SelectMany(level => level.Views).Select(view => view.UniqueId), Is.SupersetOf(views));
            string Json(IEnumerable<RoomsRegion> regions) => JArray.FromObject(regions.OrderBy(region => region.ElementId)).ToString();
            Assert.That(Json(house.Regions), Is.EqualTo(Json(views.SelectMany(view => RoomRegions.Snapshot(document, view).Regions))));
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(document);
        }
    }

    [Test]
    public void Rooms_refuses_replacement_of_a_future_envelope_and_keeps_its_bytes(UIApplication ui) =>
        CheckUnreadableRoomsRecord(ui, newerEnvelope: true);

    [Test]
    public void Rooms_applies_replacement_of_malformed_owner_data_and_keeps_its_bytes(UIApplication ui) =>
        CheckUnreadableRoomsRecord(ui, newerEnvelope: false);

    private static void CheckUnreadableRoomsRecord(UIApplication ui, bool newerEnvelope) {
        using var homes = Pe.Shared.Product.HomeDoor.Enter("test", ["ductLosses", "parameterLinks", "regionRecord", "takeoffRegistry", "partitionEnclosure", "runTraces"]);
        var document = RevitFamilyFixtureHarness.CreateProjectDocument(ui.Application);
        string? path = null;
        var owner = RoomsRegionRecord.Owner;
        var planted = newerEnvelope
            ? $$$"""{"owner":"{{{owner.Owner}}}","version":{{{owner.Version + 1}}},"data":{}}"""
            : $$$"""{"owner":"{{{owner.Owner}}}","version":{{{owner.Version}}},"data":{"regions":[]}}""";
        try {
            string viewId;
            using (var tx = new Transaction(document, "Plant unreadable Rooms record")) {
                Assert.That(tx.Start(), Is.EqualTo(TransactionStatus.Started));
                viewId = CreateRoomsView(document).UniqueId;
                _ = SharedParameterBinder.EnsureProjectBinding(document, OwnerBlobStore.Spec(owner), [BuiltInCategory.OST_ProjectInformation]);
                document.Regenerate();
                Assert.That(document.ProjectInformation.get_Parameter(owner.Guid).Set(planted), Is.True);
                Assert.That(tx.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }

            (document, path) = SaveCloseReopen(ui.Application, document);

            var snapshot = RoomRegions.Snapshot(document, viewId);
            Assert.That(snapshot.Regions, Is.Empty);
            Assert.That(snapshot.Unreadable!.Single().Reason, Does.Contain(newerEnvelope ? "version" : "regions map"));
            Assert.That(Raw(document, owner), Is.EqualTo(planted));
            using var isolated = new OwnerBlobRecoveryFixture();
            var replacement = TakeoffRecords.Replacements(document).Regions;
            var reported = snapshot.Unreadable.Single().Reason;
            var draw = new RoomsDrawRequest(viewId, [[[0, 0], [10, 0], [10, 10], [0, 10]]], "Recovered");
            if (newerEnvelope) {
                Assert.That(replacement, Is.Null);
                Assert.That(reported, Does.Contain("a newer Pe wrote").And.Contain("update Pe").And.Not.Contain("rooms.draw"));
                void AssertRefused(TestDelegate action) =>
                    Assert.That(action, Throws.InvalidOperationException.With.Message.EqualTo(reported));
                AssertRefused(() => RoomRegions.Trace(document, new(viewId)));
                AssertRefused(() => RoomRegions.Partition(document, new(viewId)));
                AssertRefused(() => RoomRegions.Write(document, new([new("unavailable", Name: "Office")])));
                using (var tx = new Transaction(document, "Try to replace newer Rooms record")) {
                    Assert.That(tx.Start(), Is.EqualTo(TransactionStatus.Started));
                    AssertRefused(() => RoomRegions.Draw(document, draw));
                    Assert.That(tx.Commit(), Is.EqualTo(TransactionStatus.Committed));
                }
                Assert.That(Raw(document, owner), Is.EqualTo(planted));
                Assert.That(Directory.GetFileSystemEntries(isolated.Root), Is.Empty);
                return;
            }

            Assert.That(replacement, Is.Not.Null);
            var evidence = replacement!;
            Assert.That(reported, Does.StartWith(evidence.Reason).And.Contain("rooms.draw"));
            Assert.That(() => RoomRegions.Trace(document, new(viewId)), Throws.InvalidOperationException.With.Message.EqualTo(reported));
            Assert.That(Directory.GetFileSystemEntries(isolated.Root), Is.Empty);
            Assert.That(() => RoomRegions.Partition(document, new(viewId)),
                Throws.InvalidOperationException.With.Message.Contains(evidence.Reason));
            Assert.That(() => RoomRegions.Write(document, new([new("unavailable", Name: "Office")], evidence)),
                Throws.InvalidOperationException.With.Message.Contains(evidence.Reason).And.Message.Contains("rooms.draw"));

            using (var tx = new Transaction(document, "Apply the Rooms replacement preview")) {
                Assert.That(tx.Start(), Is.EqualTo(TransactionStatus.Started));
                Assert.That(() => RoomRegions.Draw(document, draw),
                    Throws.InvalidOperationException.With.Message.Contains("Preview before"));
                Assert.That(Raw(document, owner), Is.EqualTo(planted));
                _ = RoomRegions.Draw(document, draw with { Replacing = evidence });
                Assert.That(tx.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }

            Assert.That(TakeoffRecords.Replacements(document).Regions, Is.Null);
            Assert.That(RoomRegions.Snapshot(document, viewId).Regions.Single().Name, Is.EqualTo("Recovered"));
            var backup = Path.Combine(isolated.Root, "model-recovery", "owner-rooms-regions", evidence.RawUtf8Sha256 + ".txt");
            Assert.That(File.ReadAllBytes(backup), Is.EqualTo(Encoding.UTF8.GetBytes(planted)));
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(document);
            if (path != null) File.Delete(path);
        }
    }

    [Test]
    public void Takeoff_adopt_replaces_an_unreadable_registry_with_its_preview(UIApplication ui) {
        using var homes = Pe.Shared.Product.HomeDoor.Enter("test", ["ductLosses", "parameterLinks", "regionRecord", "takeoffRegistry", "partitionEnclosure", "runTraces"]);
        var document = RevitFamilyFixtureHarness.CreateProjectDocument(ui.Application);
        try {
            using var isolated = new OwnerBlobRecoveryFixture();
            var owner = SystemRegistry.Owner;
            const string raw = """{"owner":"takeoff-systems","version":1,"data":{"systems":{}}}""";
            TakeoffAdoptRequest request;
            using (var tx = new Transaction(document, "Create a zone and plant an unreadable registry")) {
                Assert.That(tx.Start(), Is.EqualTo(TransactionStatus.Started));
                var view = CreateRoomsView(document);
                var zone = RoomRegions.Draw(document, new(view.UniqueId, [[[0, 0], [10, 0], [10, 10], [0, 10]]], Role: "zone"));
                _ = SharedParameterBinder.EnsureProjectBinding(document, OwnerBlobStore.Spec(owner), [BuiltInCategory.OST_ProjectInformation]);
                Assert.That(document.ProjectInformation.get_Parameter(owner.Guid).Set(raw), Is.True);
                request = new(view.UniqueId, [new(zone.ElementId, zone.UniqueId, "North", "FC-8")]);
                Assert.That(tx.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }

            Assert.That(OwnerBlobStore.Read(document, owner).Status, Is.EqualTo(OwnerBlobStatus.Invalid));
            var evidence = TakeoffRecords.Replacements(document).Registry!;
            Assert.That(Directory.GetFileSystemEntries(isolated.Root), Is.Empty);
            using (var tx = new Transaction(document, "Apply adoption with registry replacement")) {
                Assert.That(tx.Start(), Is.EqualTo(TransactionStatus.Started));
                Assert.That(() => TakeoffAtlas.AdoptZones(document, request),
                    Throws.InvalidOperationException.With.Message.Contains("Preview before"));
                Assert.That(Raw(document, owner), Is.EqualTo(raw));
                Assert.That(TakeoffAtlas.AdoptZones(document, request with { ReplacingRegistry = evidence }).Adopted, Has.Count.EqualTo(1));
                Assert.That(tx.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }

            Assert.That(TakeoffRecords.ReadRegistry(document).Systems.Single().Tag, Is.EqualTo("FC-8"));
            var backup = Path.Combine(isolated.Root, "model-recovery", "owner-takeoff-systems", evidence.RawUtf8Sha256 + ".txt");
            Assert.That(File.ReadAllBytes(backup), Is.EqualTo(Encoding.UTF8.GetBytes(raw)));
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(document);
        }
    }

    private static Guid AdoptRegistry(Document document) {
        var view = CreateRoomsView(document);
        var zone = RoomRegions.Draw(document, new(view.UniqueId, [[[0, 0], [10, 0], [10, 10], [0, 10]]], Role: "zone"));
        _ = TakeoffAtlas.AdoptZones(document, new(view.UniqueId, [new(zone.ElementId, zone.UniqueId, "North", "FC-8")]));
        return TakeoffRecords.ReadRegistry(document).Systems.Single().Guid;
    }

    private static ViewPlan CreateRoomsView(Document document) {
        var level = Level.Create(document, 0);
        var planType = new FilteredElementCollector(document).OfClass(typeof(ViewFamilyType))
            .Cast<ViewFamilyType>().First(type => type.ViewFamily == ViewFamily.FloorPlan);
        return ViewPlan.Create(document, planType.Id, level.Id);
    }

    [Test]
    public void Every_owner_blob_round_trips_through_the_envelope_and_survives_save_and_reopen(UIApplication uiApplication) {
        using var homes = Pe.Shared.Product.HomeDoor.Enter("test", ["ductLosses", "parameterLinks", "regionRecord", "takeoffRegistry", "partitionEnclosure", "runTraces", "projectHome"]);
        var document = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        string? path = null;
        try {
            Assert.That(document.IsWorkshared, Is.False, "Writes require a disposable non-workshared document");
            var storage = new ParameterLinksProfileStorage();
            Guid system;
            var pointer = ProjectHomePointer.Create("Projects/2026-014 Chadds Ford").Pointer!;
            using (var transaction = new Transaction(document, "Write every owner blob")) {
                _ = transaction.Start();
                Assert.That(OwnerBlobStore.Write(document, DuctLossStore.Owner, new DuctLossStore { WorkRevision = 3 }.ToData()), Is.True);
                Assert.That(storage.Write(document, new ParameterLinkProfile { Definitions = [], Assignments = [] }), Is.True);
                system = AdoptRegistry(document);
                EnclosureDeclaration.Write(document, Enclosure.Default);
                Assert.That(OwnerBlobStore.Write(document, ProjectHomePointer.Owner, pointer.ToData()), Is.True);
                Assert.That(OwnerBlobStore.Write(document, ProjectHomePointer.Owner, pointer.ToData()), Is.False, "an unchanged value is a no-op");
                _ = transaction.Commit();
            }

            void Check(Document doc) {
                Assert.Multiple(() => {
                    foreach (var owner in ProjectOwners) {
                        Assert.That(Raw(doc, owner), Does.StartWith($$"""{"owner":"{{owner.Owner}}","version":{{owner.Version}},"data":{"""), owner.Name);
                        Assert.That(OwnerBlobStore.Read(doc, owner).Status, Is.EqualTo(OwnerBlobStatus.Ok), owner.Name);
                    }
                    var (store, storeError) = DuctApplier.ReadStore(doc);
                    Assert.That(storeError, Is.Null);
                    Assert.That(store!.WorkRevision, Is.EqualTo(3));
                    var profile = storage.Read(doc);
                    Assert.That(profile.Error, Is.Null);
                    Assert.That(profile.Profile!.FormatVersion, Is.EqualTo(ParameterLinkProfile.CurrentFormatVersion));
                    Assert.That(TakeoffRecords.ReadRegistry(doc).Systems.Single().Guid, Is.EqualTo(system));
                    Assert.That(EnclosureDeclaration.Read(doc).Source, Does.StartWith("declared"));
                    Assert.That(ProjectHomePointer.FromData(OwnerBlobStore.Read(doc, ProjectHomePointer.Owner).Data!).Pointer!.Path, Is.EqualTo(pointer.Path));
                });
            }

            Check(document);
            var before = ProjectOwners.ToDictionary(owner => owner.Name, owner => Raw(document, owner));
            (document, path) = SaveCloseReopen(uiApplication.Application, document);
            Check(document);
            Assert.That(ProjectOwners.ToDictionary(owner => owner.Name, owner => Raw(document, owner)), Is.EqualTo(before),
                "the stored bytes are the same after save, close and reopen");
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(document);
            if (path != null) File.Delete(path);
        }
    }

    [Test]
    public void A_newer_version_blob_refuses_replacement_and_keeps_the_bytes(UIApplication uiApplication) =>
        RefusesAndKeeps(uiApplication.Application, OwnerBlobStatus.UnknownVersion, newer: true, plant:
            owner => $$$"""{"owner":"{{{owner.Owner}}}","version":{{{owner.Version + 998}}},"data":{"fromTheFuture":true}}""");

    [Test]
    public void A_broken_envelope_opens_and_its_read_keeps_the_bytes(UIApplication uiApplication) =>
        RefusesAndKeeps(uiApplication.Application, OwnerBlobStatus.Invalid,
            owner => $$$"""{"owner":"{{{owner.Owner}}}","version":{{{owner.Version}}},"data":[]}""");

    [Test]
    public void An_old_unenveloped_blob_opens_reads_as_absent_and_the_first_write_overwrites_it(UIApplication uiApplication) {
        using var homes = Pe.Shared.Product.HomeDoor.Enter("test", ["ductLosses", "parameterLinks", "regionRecord", "takeoffRegistry", "partitionEnclosure", "runTraces", "projectHome"]);
        const string old = """{"version":1,"enabled":true,"workRevision":2,"Systems":[]}""";
        var document = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        string? path = null;
        try {
            Assert.That(document.IsWorkshared, Is.False, "Writes require a disposable non-workshared document");
            using (var transaction = new Transaction(document, "Plant old un-enveloped blobs")) {
                _ = transaction.Start();
                foreach (var owner in ProjectOwners)
                    _ = SharedParameterBinder.EnsureProjectBinding(document, OwnerBlobStore.Spec(owner), [BuiltInCategory.OST_ProjectInformation]);
                document.Regenerate();
                foreach (var owner in ProjectOwners)
                    Assert.That(document.ProjectInformation.get_Parameter(owner.Guid).Set(old), Is.True, owner.Name);
                _ = transaction.Commit();
            }

            (document, path) = SaveCloseReopen(uiApplication.Application, document);
            var storage = new ParameterLinksProfileStorage();

            Assert.Multiple(() => {
                foreach (var owner in ProjectOwners)
                    Assert.That(OwnerBlobStore.Read(document, owner).Status, Is.EqualTo(OwnerBlobStatus.Absent), owner.Name);
                Assert.That(DuctApplier.ReadStore(document), Is.EqualTo(((DuctLossStore?)null, (string?)null)));
                Assert.That(storage.Read(document), Is.EqualTo(new ProfileReadResult(null, false, null)));
                Assert.That(TakeoffRecords.ReadRegistry(document).Systems, Is.Empty);
                Assert.That(TakeoffAtlas.Snapshot(document, new TakeoffReadRequest()).Unreadable, Is.Empty, "an old shape is not listed as unreadable");
                Assert.That(EnclosureDeclaration.Read(document).Source, Does.StartWith("default:"));
            });

            using (var transaction = new Transaction(document, "First write over the old blobs")) {
                _ = transaction.Start();
                Assert.That(OwnerBlobStore.Write(document, DuctLossStore.Owner, new DuctLossStore { WorkRevision = 1 }.ToData()), Is.True);
                Assert.That(storage.Write(document, new ParameterLinkProfile { Definitions = [], Assignments = [] }), Is.True);
                _ = AdoptRegistry(document);
                EnclosureDeclaration.Write(document, Enclosure.Default);
                Assert.That(OwnerBlobStore.Write(document, ProjectHomePointer.Owner, ProjectHomePointer.Create("Projects/Chadds").Pointer!.ToData()), Is.True);
                _ = transaction.Commit();
            }

            Assert.Multiple(() => {
                foreach (var owner in ProjectOwners) {
                    Assert.That(Raw(document, owner), Does.StartWith($$"""{"owner":"{{owner.Owner}}","version":{{owner.Version}},"data":{"""), owner.Name);
                    Assert.That(OwnerBlobStore.Read(document, owner).Status, Is.EqualTo(OwnerBlobStatus.Ok), owner.Name);
                }
            });
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(document);
            if (path != null) File.Delete(path);
        }
    }

    [Test]
    public void An_operation_writes_only_a_record_it_declared_and_a_refusal_keeps_the_bytes_and_the_binding(UIApplication uiApplication) {
        using var homes = Pe.Shared.Product.HomeDoor.Enter("test", ["ductLosses", "parameterLinks", "regionRecord", "takeoffRegistry", "partitionEnclosure", "runTraces"]);
        var document = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            var owner = EnclosureDeclaration.Owner;
            void Transact(string name, Action work) {
                using var transaction = new Transaction(document, name);
                _ = transaction.Start();
                work();
                Assert.That(transaction.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }
            void Refused(Action write) {
                using var running = HomeDoor.Enter("rooms.draw", ["regionRecord"]);
                Assert.That(() => write(), Throws.InvalidOperationException
                    .With.Message.Contains("'rooms.draw'").And.Message.Contains($"'owner-blob:{owner.Guid:D}'"));
            }

            Transact("Undeclared first write", () => Refused(() => EnclosureDeclaration.WriteDefaultIfAbsent(document)));
            Assert.That(document.ProjectInformation.get_Parameter(owner.Guid), Is.Null, "a refused first write binds nothing");

            Transact("Declared write", () => {
                using var running = HomeDoor.Enter("takeoffs.adopt", ["partitionEnclosure"]);
                EnclosureDeclaration.WriteDefaultIfAbsent(document);
            });
            var stored = Raw(document, owner);
            Assert.That(OwnerBlobStore.Read(document, owner).Status, Is.EqualTo(OwnerBlobStatus.Ok));

            Transact("Undeclared overwrite", () => Refused(() => OwnerBlobStore.Write(document, owner, new JObject { ["other"] = 1 })));
            Assert.That(Raw(document, owner), Is.EqualTo(stored));
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(document);
        }
    }

    [Test]
    public void A_v2_duct_record_previews_without_writing_and_apply_keeps_one_copy(UIApplication uiApplication) {
        using var homes = Pe.Shared.Product.HomeDoor.Enter("test", ["ductLosses", "parameterLinks", "regionRecord", "takeoffRegistry", "partitionEnclosure", "runTraces"]);
        var document = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            var owner = DuctLossStore.Owner;
            var raw = $$$"""{"owner":"duct-losses","version":2,"data":{"roles":{"42":{"role":"fan"}},"test":"{{{Guid.NewGuid():N}}}"}}""";
            void Plant(Document model, string text) {
                using var transaction = new Transaction(model, "Plant v2 numeric duct store");
                _ = transaction.Start();
                _ = SharedParameterBinder.EnsureProjectBinding(model, OwnerBlobStore.Spec(owner), [BuiltInCategory.OST_ProjectInformation]);
                model.Regenerate();
                Assert.That(model.ProjectInformation.get_Parameter(owner.Guid).Set(text), Is.True);
                Assert.That(transaction.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }
            Plant(document, raw);

            using var isolated = new OwnerBlobRecoveryFixture();
            var state = isolated.Root;
            var replacement = OwnerBlob.Decode(owner, raw).Replacement!;
            var recovery = Path.Combine(state, "model-recovery", "owner-duct-losses");
            var backup = Path.Combine(recovery, replacement.RawUtf8Sha256 + ".txt");

            var request = new DuctApplyRequest(null, [], [], [], [], [], [], new DuctLossStore {
                Rules = new() { ["rule-n"] = new DuctRuleChoice("SR5-1") }
            });

            var preview = ObservedDuctWrites.Apply(document, request, true);
            Assert.Multiple(() => {
                Assert.That(preview.Replacement, Is.EqualTo(replacement));
                Assert.That(DuctApplier.ReadStore(document).Store, Is.Null);
                Assert.That(preview.Writes.Single(w => w.Kind == "store").Outcome, Is.EqualTo("planned"));
                Assert.That(Raw(document, owner), Is.EqualTo(raw));
                Assert.That(File.Exists(backup), Is.False);
            });

            Assert.That(ObservedDuctWrites.Apply(document, request, false).Writes.Single(w => w.Kind == "store").Reason,
                Does.Contain("Preview before"));
            var changed = raw.Replace("\"fan\"", "\"passive\"");
            Plant(document, changed);
            var sealedRequest = request with { Replacement = preview.Replacement };
            Assert.That(ObservedDuctWrites.Apply(document, sealedRequest, false).Writes.Single(w => w.Kind == "store").Outcome, Is.EqualTo("refused"));
            Assert.That(Raw(document, owner), Is.EqualTo(changed));
            Assert.That(Directory.GetFileSystemEntries(state), Is.Empty);
            Plant(document, raw);
            using (var transaction = new Transaction(document, "Keep a backup before replacement commits")) {
                _ = transaction.Start();
                Assert.That(OwnerBlobStore.Write(document, owner, request.Store.ToData(), replacement), Is.True);
                _ = transaction.RollBack();
            }
            Assert.That(Raw(document, owner), Is.EqualTo(raw));
            Assert.That(File.ReadAllBytes(backup), Is.EqualTo(Encoding.UTF8.GetBytes(raw)));

            foreach (var retry in new[] { false, true }) {
                if (retry) Plant(document, raw);
                var result = ObservedDuctWrites.Apply(document, sealedRequest, false);
                Assert.Multiple(() => {
                    Assert.That(result.Writes.Single(w => w.Kind == "store").Outcome, Is.EqualTo("written"));
                    Assert.That(result.Writes.Single(w => w.Kind == "store-rule").Key, Is.EqualTo("rule-n"));
                    Assert.That(DuctApplier.ReadStore(document).Store!.Rules.Keys, Is.EqualTo(new[] { "rule-n" }));
                    Assert.That(File.ReadAllBytes(backup), Is.EqualTo(Encoding.UTF8.GetBytes(raw)));
                    Assert.That(Directory.GetFiles(recovery, replacement.RawUtf8Sha256 + "*"), Is.EqualTo(new[] { backup }));
                });
            }
            var other = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
            try {
                Plant(other, raw);
                var otherRequest = request with { Store = new DuctLossStore() };
                var otherPreview = ObservedDuctWrites.Apply(other, otherRequest, true);
                var applied = ObservedDuctWrites.Apply(other, otherRequest with { Replacement = otherPreview.Replacement }, false);
                Assert.That(applied.Writes.Single(w => w.Kind == "store").Outcome, Is.EqualTo("written"));
                Assert.That(Directory.GetFiles(recovery), Is.EqualTo(new[] { backup }));
            } finally {
                RevitFamilyFixtureHarness.CloseDocument(other);
            }
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(document);
        }
    }

    [Test]
    public void A_save_without_preview_recovers_once_and_element_writes_enforce_the_seal(UIApplication uiApplication) {
        using var homes = Pe.Shared.Product.HomeDoor.Enter("test", ["ductLosses", "parameterLinks", "regionRecord", "takeoffRegistry", "partitionEnclosure", "runTraces"]);
        var document = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        using var isolated = new OwnerBlobRecoveryFixture();
        try {
            var owner = EnclosureDeclaration.Owner;
            var anchor = document.ProjectInformation;
            var raw = $$$"""{"owner":"{{{owner.Owner}}}","version":{{{owner.Version}}},"data":{"unknownEnclosureField":true}}""";
            OwnerBlobReplacement evidence;
            using (var transaction = new Transaction(document, "Plant an unreadable enclosure declaration")) {
                _ = transaction.Start();
                _ = SharedParameterBinder.EnsureProjectBinding(document, OwnerBlobStore.Spec(owner), [BuiltInCategory.OST_ProjectInformation]);
                document.Regenerate();
                Assert.That(anchor.get_Parameter(owner.Guid).Set(raw), Is.True);
                evidence = OwnerBlobStore.Read(anchor, owner).Replacement!;
                Assert.That(evidence, Is.Not.Null);
                Assert.That(() => OwnerBlobStore.Write(anchor, owner, new JObject()),
                    Throws.InvalidOperationException.With.Message.Contains("Preview before"));
                Assert.That(Raw(document, owner), Is.EqualTo(raw));
                Assert.That(Directory.GetFileSystemEntries(isolated.Root), Is.Empty);
                _ = transaction.Commit();
            }

            foreach (var attempt in new[] { "first", "second" }) {
                using var save = new Transaction(document, $"Save the enclosure declaration ({attempt})");
                _ = save.Start();
                EnclosureDeclaration.Write(document, Enclosure.Default);
                _ = save.Commit();
            }
            var recovery = Path.Combine(isolated.Root, "model-recovery", $"owner-{owner.Owner}");
            Assert.That(File.ReadAllBytes(Directory.GetFiles(recovery).Single()), Is.EqualTo(Encoding.UTF8.GetBytes(raw)));
            var readable = OwnerBlobStore.Read(anchor, owner);
            Assert.That(readable.Status, Is.EqualTo(OwnerBlobStatus.Ok));
            Assert.That(EnclosureDeclaration.Read(document).Source, Does.StartWith("declared"));
            var data = readable.Data!;

            using var edit = new Transaction(document, "Check the sealed element writer");
            _ = edit.Start();
            Assert.That(() => OwnerBlobStore.Write(anchor, owner, data,
                    OwnerBlob.Decode(owner with { Version = owner.Version + 1 }, readable.Raw).Replacement!),
                Throws.InvalidOperationException.With.Message.Contains("is readable"));
            Assert.That(anchor.get_Parameter(owner.Guid).Set(raw), Is.True);
            Assert.That(OwnerBlobStore.Write(anchor, owner, data, evidence), Is.True);
            _ = edit.RollBack();
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(document);
        }
    }

    private static void RefusesAndKeeps(Application application, OwnerBlobStatus expected, Func<OwnerDescriptor, string> plant, bool newer = false) {
        using var homes = Pe.Shared.Product.HomeDoor.Enter("test", ["ductLosses", "parameterLinks", "regionRecord", "takeoffRegistry", "partitionEnclosure", "runTraces", "projectHome"]);
        var document = RevitFamilyFixtureHarness.CreateProjectDocument(application);
        string? path = null;
        try {
            Assert.That(document.IsWorkshared, Is.False, "Writes require a disposable non-workshared document");
            using (var transaction = new Transaction(document, "Plant blobs this build cannot read")) {
                _ = transaction.Start();
                foreach (var owner in ProjectOwners)
                    _ = SharedParameterBinder.EnsureProjectBinding(document, OwnerBlobStore.Spec(owner), [BuiltInCategory.OST_ProjectInformation]);
                document.Regenerate();
                foreach (var owner in ProjectOwners)
                    Assert.That(document.ProjectInformation.get_Parameter(owner.Guid).Set(plant(owner)), Is.True, owner.Name);
                _ = transaction.Commit();
            }

            (document, path) = SaveCloseReopen(application, document);
            var storage = new ParameterLinksProfileStorage();

            Assert.Multiple(() => {
                foreach (var owner in ProjectOwners)
                    Assert.That(OwnerBlobStore.Read(document, owner), Has.Property("Status").EqualTo(expected).And.Property("Newer").EqualTo(newer), owner.Name);
                Assert.That(DuctApplier.ReadStore(document).Error, Is.Not.Null);
                Assert.That(storage.Read(document).Error, Is.Not.Null);
                Assert.That(() => TakeoffRecords.ReadRegistry(document), Throws.InvalidOperationException);
                Assert.That(EnclosureDeclaration.Read(document).Source, Does.StartWith("default:").And.Contain("unreadable"));
                Assert.That(TakeoffRecords.TryReadRegistry(document).Refusal, Does.Contain("unreadable"));
                Assert.That(() => TakeoffAtlas.Snapshot(document, new TakeoffReadRequest()).Unreadable!.Select(blob => blob.ElementId),
                    Is.EqualTo(new long?[] { null }), "the roster read reports the registry and does not throw");
            });

            if (newer) {
                using var isolated = new OwnerBlobRecoveryFixture();
                var request = new DuctApplyRequest(null, [], [], [], [], [], [], new DuctLossStore());
                foreach (var preview in new[] { true, false }) {
                    var result = ObservedDuctWrites.Apply(document, request, preview);
                    Assert.That(result.Replacement, Is.Null);
                    var store = result.Writes.Single(write => write.Kind == "store");
                    Assert.That(store.Outcome, Is.EqualTo("refused"));
                    Assert.That(store.Reason, Does.Contain("update Pe"));
                }
                using var transaction = new Transaction(document, "Try replacing newer records");
                _ = transaction.Start();
                foreach (var owner in ProjectOwners) {
                    Assert.That(OwnerBlobStore.Read(document, owner).Replacement, Is.Null, owner.Name);
                    Assert.That(() => OwnerBlobStore.Write(document, owner, new JObject()),
                        Throws.InvalidOperationException.With.Message.Contains("update Pe"), owner.Name);
                }
                Assert.That(transaction.Commit(), Is.EqualTo(TransactionStatus.Committed));
                Assert.That(Directory.GetFileSystemEntries(isolated.Root), Is.Empty);
            }

            Assert.Multiple(() => {
                foreach (var owner in ProjectOwners)
                    Assert.That(Raw(document, owner), Is.EqualTo(plant(owner)), $"{owner.Name} bytes are unchanged");
            });
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(document);
            if (path != null) File.Delete(path);
        }
    }
}

internal sealed class OwnerBlobRecoveryFixture : IDisposable {
    private readonly string? _previous = OwnerBlobStore.RecoveryStateOverride.Value;
    public string Root { get; } = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory("pe-revit-owner-recovery");

    public OwnerBlobRecoveryFixture() => OwnerBlobStore.RecoveryStateOverride.Value = this.Root;

    public void Dispose() {
        OwnerBlobStore.RecoveryStateOverride.Value = this._previous;
        Directory.Delete(this.Root, recursive: true);
    }
}
