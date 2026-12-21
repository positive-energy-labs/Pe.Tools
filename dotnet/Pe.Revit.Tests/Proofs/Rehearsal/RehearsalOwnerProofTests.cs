using System.IO;
using Autodesk.Revit.DB.Events;
using Autodesk.Revit.DB.Mechanical;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.Shared.HostContracts.Bridge;
using Pe.App.Host;
using Pe.Revit.Global.Services.Host;
using Pe.Revit.Operations;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Global.Lib.Mep;
using Pe.Revit.Loader;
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

[TestFixture]
public sealed class RehearsalOwnerProofTests {
    [OneTimeSetUp]
    public void Register(UIApplication ui) {
        OperationMonitor.Attach(ui.Application);
        _ = OpRegistry.RegisterFromLoadedPeAssemblies();
        _ = OpRegistry.RegisterFrom(typeof(RehearsalOwnerProofTests).Assembly, typeof(RehearsalBridgeOps).Assembly);
        _ = OpRegistry.Bind(new RevitDataRequestService());
    }

    private static OpRun Run(Document doc, string key, object request, string? via = null) {
        Assert.That(OpRegistry.TryGet(key, out var op), Is.True, key);
        return OpRunner.RunAsync(op!, JsonConvert.SerializeObject(request, SdkOperations.Json),
            new ProjectDocument(doc), CancellationToken.None, via).GetAwaiter().GetResult();
    }

    // Only the unsaved, inactive document created by ProveIncident may enter this deliberately broken recipe.
    private static Document? _isolated;
    private static RehearsalOutcome? _incident;

    private const string StepFailure = "Recipe interrupted after the level commit.";
    public sealed record IncidentRequest(bool ThrowAfterCommit);

    private static RehearsalExecution<DuctHealResult> LeaveTransactionOpen(Document doc, TransactRead scope, bool throwAfterCommit = false) {
        if (_isolated is null || !ReferenceEquals(_isolated, doc))
            throw new InvalidOperationException("The incident proof requires its own disposable document.");
        using var blocker = new Transaction(doc, "Leave the document modifiable");
        Assert.That((doc.IsModified, doc.IsModifiable, blocker.GetStatus()), Is.EqualTo((false, false, TransactionStatus.Uninitialized)));
        long id = 0;
        string uid = "";
        (bool Dirty, bool Modifiable, TransactionStatus Status, string? ById, long? ByUid) BeforeRollback() =>
            (doc.IsModified, doc.IsModifiable, blocker.GetStatus(),
                (doc.GetElement(id.ToElementId()) as Level)?.UniqueId, (doc.GetElement(uid) as Level)?.Id.Value());
        void CheckRemoved(bool modifiable, TransactionStatus status) {
            Assert.That((doc.IsModified, doc.IsModifiable, blocker.GetStatus()), Is.EqualTo((false, modifiable, status)));
            Assert.That(doc.GetElement(id.ToElementId()), Is.Null);
            Assert.That(doc.GetElement(uid), Is.Null);
        }

        var committed = default((bool, bool, TransactionStatus, string?, long?));
        try {
            var execution = RehearsalRunner.RunInPlace(doc, new("incident", DuctHealer.ComputeRecipeSha(new([])), Scope: scope), ctx => {
                (id, uid) = ctx.CommitStep("incident level", () => {
                    var level = Level.Create(doc, 42);
                    return (level.Id.Value(), level.UniqueId);
                });
                _ = blocker.Start();
                committed = BeforeRollback();
                if (throwAfterCommit) throw new InvalidOperationException(StepFailure);
                return new DuctHealResult(true, [], new(0, 0, 0));
            });
            Assert.That(committed, Is.EqualTo((true, true, TransactionStatus.Started, uid, (long?)id)));
            CheckRemoved(true, TransactionStatus.Started);
            _incident = execution.Outcome;
            Assert.That(_incident.CreatedElementIds, Is.EqualTo(new[] { id }));
            Assert.That(_incident.CreatedUniqueIds, Is.EqualTo(new[] { uid }));
            return execution;
        } finally {
            if (blocker.IsValidObject && blocker.GetStatus() == TransactionStatus.Started)
                Assert.That(blocker.RollBack(), Is.EqualTo(TransactionStatus.RolledBack));
            if (_incident != null) CheckRemoved(false, TransactionStatus.RolledBack);
        }
    }

    [Op("test.rehearsal.incident", OpSubject.None, OpTouches.Geometry, Does = "Leave a transaction open on a disposable project.",
        Actor = OpActor.Any, IsPublic = false, Thread = OpThread.Revit)]
    private static RehearsalOutcome Incident(IncidentRequest request, ProjectDocument doc, TransactRead scope) =>
        LeaveTransactionOpen(doc.Value, scope, request.ThrowAfterCommit).Outcome;

    [Op("test.rehearsal.preview", OpSubject.None, OpTouches.Geometry, Does = "Unwrap a duct preview with modifiable residue.",
        Actor = OpActor.Any, IsPublic = false, Thread = OpThread.Revit)]
    private static DuctHealResult PreviewIncident(NoRequest _, ProjectDocument doc, TransactRead scope) =>
        RevitDataRequestService.UnwrapRehearsalPreview(doc.Value, LeaveTransactionOpen(doc.Value, scope), [], CancellationToken.None);

    [Test]
    public void Open_transaction_after_group_rollback_reports_incident_and_removed_commit(UIApplication ui) => ProveIncident(ui, false);

    [Test]
    public void Open_transaction_after_group_rollback_preserves_recipe_error_and_removed_ids(UIApplication ui) =>
        ProveIncident(ui, preview: false, throwAfterCommit: true);

    [Test]
    public void Open_transaction_after_group_rollback_fails_duct_preview_and_reports_commit(UIApplication ui) => ProveIncident(ui, true);

    private static void ProveIncident(UIApplication ui, bool preview, bool throwAfterCommit = false) {
        var doc = DuctWriteGuardProofTests.Project(ui.Application);
        try {
            Assert.That(ui.ActiveUIDocument?.Document.Equals(doc), Is.Not.True);
            Assert.That(doc.PathName, Is.Empty);
            _isolated = doc;
            var run = preview
                ? Run(doc, "test.rehearsal.preview", new NoRequest())
                : Run(doc, "test.rehearsal.incident", new IncidentRequest(throwAfterCommit));
            var reply = SdkOperationReply.FromRun(run);
            Assert.That(_incident, Is.Not.Null, run.Error?.ToString());
            var outcome = _incident!;
            var residue = new RehearsalResidue(0, null, "modifiable", "A transaction remained open.");
            Assert.That(outcome.State, Is.EqualTo(RehearsalState.Incident));
            Assert.That(outcome.Restoration.Opened, Is.True);
            Assert.That(outcome.Restoration.RollbackSucceeded, Is.True);
            Assert.That(outcome.Restoration.Confirmed, Is.False);
            Assert.That(outcome.Restoration.Residue, Is.EqualTo(new[] { residue }));
            Assert.That(outcome.Reason, Is.EqualTo(throwAfterCommit ? $"{residue.Detail} {StepFailure}" : residue.Detail));
            // Wrote records the observed commit. Neither native lookup finds the level after rollback.
            Assert.That(run.Touched, Is.TypeOf<Touched.Wrote>(), run.Error?.Message);
            var effects = (Touched.Wrote)run.Touched;
            Assert.That(effects.Added, Is.EqualTo(1));
            Assert.That(effects.Transactions.Single(), Does.EndWith("incident level"));
            var touched = JObject.Parse(reply.TouchedJson!);
            Assert.That((string?)touched["kind"], Is.EqualTo("wrote"));
            Assert.That((int?)touched["added"], Is.EqualTo(1));
            Assert.That(touched["transactions"]!.Values<string>(), Is.EqualTo(effects.Transactions));
            if (preview) {
                Assert.That(run.Error, Is.TypeOf<BridgeOperationException>());
                Assert.That(reply.Verdict, Is.EqualTo(BridgeWire.Verdicts.Failed));
                Assert.That(reply.ResultJson, Is.Null);
                Assert.That(reply.Code, Is.EqualTo("RehearsalRestorationIncident"));
                Assert.That(reply.Message, Is.EqualTo(outcome.Reason));
                return;
            }
            Assert.That(run.Error, Is.Null);
            Assert.That(run.Response, Is.SameAs(outcome));
            Assert.That(reply.Verdict, Is.EqualTo(BridgeWire.Verdicts.Ok));
            var wire = JObject.Parse(reply.ResultJson!);
            Assert.That((string?)wire["state"], Is.EqualTo("incident"));
            Assert.That((bool?)wire["restoration"]!["confirmed"], Is.False);
            Assert.That((bool?)wire["restoration"]!["rollbackSucceeded"], Is.True);
            Assert.That((string?)wire["reason"], Is.EqualTo(outcome.Reason));
            Assert.That(wire["createdElementIds"]!.Values<long>(), Is.EqualTo(outcome.CreatedElementIds));
            Assert.That(wire["createdUniqueIds"]!.Values<string>(), Is.EqualTo(outcome.CreatedUniqueIds));
            var discrepancy = wire["restoration"]!["residue"]!.Single();
            Assert.That((string?)discrepancy["kind"], Is.EqualTo(residue.Kind));
            Assert.That((string?)discrepancy["detail"], Is.EqualTo(residue.Detail));
            Assert.That((long?)discrepancy["elementId"], Is.Zero);
            Assert.That((string?)discrepancy["uniqueId"], Is.Null);
        } finally {
            _isolated = null;
            _incident = null;
            Assert.That(doc.Close(false), Is.True);
        }
    }

    // A real, pending second edit tests a different proposition from a merely modifiable
    // document. Only a failed group AND a surviving first commit can satisfy this test.
    [Op("test.rehearsal.survivor", OpSubject.None, OpTouches.Geometry, Does = "Hold a pending edit after a disposable project commit.",
        Actor = OpActor.Any, IsPublic = false, Thread = OpThread.Revit)]
    private static RehearsalOutcome PendingEdit(NoRequest _, ProjectDocument project, TransactRead scope) {
        var doc = project.Value;
        if (_isolated is null || !ReferenceEquals(_isolated, doc))
            throw new InvalidOperationException("The survivor proof requires its own disposable document.");
        using var pending = new Transaction(doc, "Pending second level");
        long committedId = 0;
        string committedUid = "", pendingUid = "";
        RehearsalOutcome outcome;
        try {
            outcome = RehearsalRunner.RunInPlace<bool>(doc, new("survivor", DuctHealer.ComputeRecipeSha(new([])), Scope: scope), ctx => {
                (committedId, committedUid) = ctx.CommitStep("survivor level", () => {
                    var level = Level.Create(doc, 42);
                    return (level.Id.Value(), level.UniqueId);
                });
                if (pending.Start() != TransactionStatus.Started)
                    throw new InvalidOperationException("Could not start the pending edit.");
                pendingUid = Level.Create(doc, 84).UniqueId;
                throw new InvalidOperationException(StepFailure);
            }).Outcome;
        } finally {
            if (pending.IsValidObject && pending.GetStatus() == TransactionStatus.Started)
                Assert.That(pending.RollBack(), Is.EqualTo(TransactionStatus.RolledBack));
        }
        Assert.That(pendingUid, Is.Not.Empty);
        Assert.That(doc.GetElement(pendingUid), Is.Null);
        Assert.That(doc.IsModifiable, Is.False);
        Assert.That(outcome.CreatedElementIds, Is.EqualTo(new[] { committedId }));
        Assert.That(outcome.CreatedUniqueIds, Is.EqualTo(new[] { committedUid }));
        return outcome;
    }

    [Test]
    public void Failed_group_rollback_with_pending_edit_reports_surviving_level_and_recipe_error(UIApplication ui) {
        var doc = DuctWriteGuardProofTests.Project(ui.Application);
        try {
            Assert.That(ui.ActiveUIDocument?.Document.Equals(doc), Is.Not.True);
            Assert.That(doc.PathName, Is.Empty);
            Assert.That(doc.IsModified, Is.False);
            _isolated = doc;
            var run = Run(doc, "test.rehearsal.survivor", new NoRequest());
            Assert.That(run.Error, Is.Null, run.Error?.ToString());
            var reply = SdkOperationReply.FromRun(run);
            var outcome = (RehearsalOutcome)run.Response!;
            var id = outcome.CreatedElementIds.Single();
            var uid = outcome.CreatedUniqueIds.Single();
            var byId = doc.GetElement(id.ToElementId()) as Level;
            var byUid = doc.GetElement(uid) as Level;
            Assert.Multiple(() => {
                Assert.That(outcome.State, Is.EqualTo(RehearsalState.Incident));
                Assert.That(outcome.Restoration.Opened, Is.True);
                Assert.That(outcome.Restoration.RollbackSucceeded, Is.False, outcome.Reason);
                Assert.That(outcome.Restoration.Confirmed, Is.False);
                Assert.That(outcome.Restoration.Residue.Select(r => r.Kind), Does.Contain("rollback-failed"));
                Assert.That(outcome.Restoration.Residue.Any(r =>
                    r.Kind == "still-present" && r.ElementId == id && r.UniqueId == uid), Is.True);
                Assert.That(byId?.UniqueId, Is.EqualTo(uid));
                Assert.That(byUid?.Id.Value(), Is.EqualTo(id));
                Assert.That(doc.IsModified, Is.True);
            });
            var rollback = outcome.Restoration.Residue.Single(r => r.Kind == "rollback-failed");
            Assert.That(outcome.Reason, Does.Contain(StepFailure).And.Contain(rollback.Detail));
            Assert.That(run.Touched, Is.TypeOf<Touched.Wrote>());
            Assert.That(((Touched.Wrote)run.Touched).Transactions.Single(), Does.EndWith("survivor level"));
            Assert.That((string?)JObject.Parse(reply.TouchedJson!)["kind"], Is.EqualTo("wrote"));
            Assert.That(reply.Verdict, Is.EqualTo(BridgeWire.Verdicts.Ok));
            var wire = JObject.Parse(reply.ResultJson!);
            Assert.That((string?)wire["state"], Is.EqualTo("incident"));
            Assert.That((string?)wire["reason"], Is.EqualTo(outcome.Reason));
            Assert.That((bool?)wire["restoration"]!["rollbackSucceeded"], Is.False);
            Assert.That((bool?)wire["restoration"]!["confirmed"], Is.False);
            Assert.That(wire["createdElementIds"]!.Values<long>(), Does.Contain(id));
            Assert.That(wire["createdUniqueIds"]!.Values<string>(), Does.Contain(uid));
            Assert.That(wire["restoration"]!["residue"]!.Any(r =>
                (string?)r["kind"] == "still-present" && (long?)r["elementId"] == id &&
                (string?)r["uniqueId"] == uid), Is.True);
        } finally {
            _isolated = null;
            Assert.That(doc.Close(false), Is.True);
        }
    }

    private static RehearsalOutcome RehearseRecipe(Document doc, RehearsalRunRequest request) {
        var call = Run(doc, "rehearsal.native-run", request, "rehearsal.run");
        Assert.That(call.Error, Is.Null);
        Assert.That(call.Touched, Is.TypeOf<Touched.RolledBack>());
        var outcome = (RehearsalOutcome)call.Response!;
        Assert.Multiple(() => {
            Assert.That(outcome.State, Is.EqualTo(RehearsalState.Confirmed), outcome.Reason);
            Assert.That(outcome.Restoration.Confirmed, Is.True);
            Assert.That(outcome.Restoration.ChecksPerformed, Is.EquivalentTo(new[] {
                "rollback-status", "document-not-modifiable", "document-dirty-state", "added-absent", "deleted-present"
            }));
            Assert.That(outcome.Region?.Snapshot, Is.Not.Null);
            Assert.That(outcome.Systems, Is.Not.Empty);
            Assert.That(outcome.Restoration.Residue, Is.Empty);
            Assert.That(doc.IsModifiable, Is.False);
        });
        return outcome;
    }

    [Test]
    public void Fan_assignment_reads_base_equipment_and_region_then_restores(UIApplication ui) {
        var doc = DuctWriteGuardProofTests.Project(ui.Application);
        var root = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory("rehearsal-fan");
        var previous = SpaceStaging.RootOverride;
        SpaceStaging.RootOverride = root;
        try {
            var (unit, duct) = DuctWriteGuardProofTests.Build(ui, doc);
            doc.SaveAs(Path.Combine(root, "fan.rvt"));
            var id = duct.MEPSystem!.Id;
            var unitId = unit.Id.Value();
            Assert.That(((MechanicalSystem)doc.GetElement(id)).BaseEquipment, Is.Null);
            var outcome = RehearseRecipe(doc, new(RehearsalRecipeKind.DuctAssignFan,
                DuctAssignFan: new(id.Value(), unitId),
                RegionCapture: new(ElementIds: [unitId], FocusOnly: true, ContextRepresentation: SceneContextRepresentation.None)));
            Assert.Multiple(() => {
                Assert.That(outcome.DuctAssignFan?.Outcome, Is.EqualTo("planned"), outcome.DuctAssignFan?.Reason);
                Assert.That(outcome.Systems.Single(s => s.Id == id.Value()).BaseEquipmentId, Is.EqualTo(unitId));
                Assert.That(((MechanicalSystem)doc.GetElement(id)).BaseEquipment, Is.Null);
                Assert.That(doc.IsModified, Is.False);
            });
        } finally {
            SpaceStaging.RootOverride = previous;
            _ = doc.Close(false);
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
    }

    [Test]
    public void Flowing_supply_rehearsal_reads_native_sections_at_fan_commit_and_restores(UIApplication ui) {
        const double cfm = 444;
        var root = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory("rehearsal-sections");
        var previous = SpaceStaging.RootOverride;
        SpaceStaging.RootOverride = root;
        try {
            using var f = new PlacementFixture(ui, root);
            var doc = f.Doc;
            Assert.That(ui.ActiveUIDocument?.Document.Equals(doc), Is.Not.True);
            var (unit, duct) = DuctWriteGuardProofTests.Build(ui, doc);
            var end = Rehearse.Hvac(duct).Single(c => !c.IsConnected);
            var terminal = Rehearse.FlowPort(ui, doc, BuiltInCategory.OST_DuctTerminal, "FlowingSupply",
                DuctSystemType.SupplyAir, FlowDirectionType.In, cfm, end.Origin, end.Radius * 24, faceDown: true);
            f.Edit(() => {
                Rehearse.Hvac(duct).Single(c => !c.IsConnected).ConnectTo(Rehearse.Hvac(terminal).Single());
                doc.Regenerate();
                var type = (MechanicalSystemType)doc.GetElement(duct.MEPSystem!.GetTypeId());
                type.CalculationLevel = SystemCalculationLevel.All;
            });
            doc.SaveAs(Path.Combine(root, "supply.rvt"));
            var id = duct.MEPSystem!.Id;
            var ductId = duct.Id.Value();
            var unitId = unit.Id.Value();
            MechanicalSystem Supply() => (MechanicalSystem)doc.GetElement(id);
            void CheckSupply() {
                Assert.That(Supply().BaseEquipment, Is.Null);
                var inlet = Rehearse.Hvac(terminal).Single();
                Assert.That(inlet.MEPSystem?.Id, Is.EqualTo(id));
                Assert.That(Peers(inlet).Single().Owner.Id.Value(), Is.EqualTo(ductId));
                Assert.That(doc.IsModified, Is.False);
            }
            CheckSupply();

            // Index enumeration is independent of the recipe's sparse section-number lookup.
            var commits = new List<DuctSection[]>();
            Exception? readError = null;
            void Changed(object? sender, DocumentChangedEventArgs e) {
                try {
                    if (e.Operation != UndoOperation.TransactionCommitted || !doc.Equals(e.GetDocument())) return;
                    var system = Supply();
                    if (system.BaseEquipment?.Id.Value() != unitId) return;
                    commits.Add(Enumerable.Range(0, system.SectionsCount).Select(i => {
                        var section = system.GetSectionByIndex(i);
                        return new DuctSection(section.Number,
                            UnitUtils.ConvertFromInternalUnits(section.Flow, UnitTypeId.CubicFeetPerMinute),
                            null, section.GetElementIds().Select(element => element.Value()).ToArray());
                    }).ToArray());
                } catch (Exception ex) { readError = ex; }
            }
            RehearsalOutcome outcome;
            ui.Application.DocumentChanged += Changed;
            try {
                outcome = RehearseRecipe(doc, new(RehearsalRecipeKind.DuctAssignFan,
                    DuctAssignFan: new(id.Value(), unitId),
                    RegionCapture: new(ElementIds: [ductId], FocusOnly: true, ContextRepresentation: SceneContextRepresentation.None)));
            } finally {
                ui.Application.DocumentChanged -= Changed;
            }
            CheckSupply();
            Assert.That(readError, Is.Null);
            Assert.That(outcome.DuctAssignFan?.Outcome, Is.EqualTo("planned"), outcome.DuctAssignFan?.Reason);
            var reading = outcome.Systems.Single(s => s.Id == id.Value());
            Assert.That(reading.BaseEquipmentId, Is.EqualTo(unitId));
            var native = commits.Single();
            Assert.That(native, Is.Not.Empty, "No native section at the supply fan commit.");
            Assert.That(native.Single(s => s.ElementIds.Contains(ductId)).FlowCfm, Is.EqualTo(cfm).Within(0.1));
            Assert.That(reading.Sections.Select(s => s.Number), Is.EquivalentTo(native.Select(s => s.Number)));
            foreach (var section in native) {
                var captured = reading.Sections.Single(s => s.Number == section.Number);
                Assert.That(captured.ElementIds, Is.EquivalentTo(section.ElementIds));
                Assert.That(captured.FlowCfm, Is.EqualTo(section.FlowCfm).Within(0.051));
            }
        } finally {
            SpaceStaging.RootOverride = previous;
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
    }

    [Test]
    public void In_place_rehearsal_restores_and_captures_systems_region_and_revision(UIApplication ui) {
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
            var recipe = new RehearsalRunRequest(RehearsalRecipeKind.DuctHeal,
                Alternative: new("alt-j9", 1), DuctHeal: request,
                RegionCapture: new(FocusOnly: true, ContextRepresentation: SceneContextRepresentation.None));
            var expectedSha = RehearsalIdentityRules.ComputeRecipeSha256(recipe);
            var outcome = RehearseRecipe(doc, recipe);
            var group = outcome.DuctHeal?.Groups.SingleOrDefault();
            Assert.Multiple(() => {
                Assert.That(outcome.State, Is.EqualTo(RehearsalState.Confirmed), outcome.Reason);
                Assert.That(group?.Outcome, Is.EqualTo("planned"), group?.Reason);
                Assert.That(outcome.RecipeSha256, Is.EqualTo(expectedSha));
                Assert.That(outcome.Restoration.Opened, Is.True);
                Assert.That(outcome.Restoration.Confirmed, Is.True);
                Assert.That(outcome.Restoration.RollbackSucceeded, Is.True);
                Assert.That(outcome.Restoration.Residue, Is.Empty);
                Assert.That(outcome.Restoration.ChecksPerformed, Does.Contain("added-absent"));
                Assert.That(outcome.Restoration.ChecksPerformed, Does.Contain("deleted-present"));
                Assert.That(outcome.Restoration.RevisionAfter, Is.GreaterThan(outcome.Restoration.RevisionBefore));
                Assert.That(outcome.Restoration.Opaque, Is.True);
                Assert.That(outcome.CreatedUniqueIds, Is.Not.Empty, "created unique ids must be recorded");
                Assert.That(outcome.Systems, Is.Not.Empty,
                    $"touched mechanical systems must be captured (group={group?.Outcome}, before={group?.SystemsBefore.Count}, after={group?.SystemsAfter.Count})");
                Assert.That(outcome.Systems.Any(s => s.Id == expectedSystemId), Is.True,
                    $"healed duct's mechanical system {expectedSystemId} must be captured");
                Assert.That(outcome.Region, Is.Not.Null);
                Assert.That(outcome.Region!.Snapshot, Is.Not.Null);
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

    private static IEnumerable<Connector> Peers(Connector port) => port.AllRefs.Cast<Connector>()
        .Where(c => c.Owner.Id != port.Owner.Id && c.ConnectorType is ConnectorType.End or ConnectorType.Curve);

    private sealed record PlacementNetwork(long[] Ducts, long[] Fittings, long[] Members, long[] Network,
        long[] Reachable, long TerminalPeer, string Name, bool WellConnected);

    // Copy native facts inside DocumentChanged. The elements no longer exist when the recipe returns.
    private static PlacementNetwork ReadConversion(PlacementFixture f, long terminal, long systemId) {
        var system = (MechanicalSystem)f.Doc.GetElement(systemId.ToElementId());
        var ducts = f.Real;
        var port = f.Port(terminal);
        var terminalPeer = Peers(port).Single();
        if (!port.IsConnected || terminalPeer.Owner is not Duct || f.Placeholders.Length != 0)
            throw new InvalidOperationException("The terminal did not connect to a converted duct.");
        var edges = new List<(long From, long To)>();
        foreach (var duct in ducts) {
            if (duct.MEPSystem?.Id != system.Id)
                throw new InvalidOperationException($"Duct {duct.Id} did not join {system.Id}.");
            foreach (var end in Rehearse.Hvac(duct))
                foreach (var peer in Peers(end)) {
                    if (end.MEPSystem?.Id != system.Id || peer.MEPSystem?.Id != system.Id ||
                        !end.IsConnectedTo(peer) || !peer.IsConnectedTo(end))
                        throw new InvalidOperationException($"Invalid joint between {duct.Id} and {peer.Owner.Id}.");
                    edges.Add((duct.Id.Value(), peer.Owner.Id.Value()));
                    edges.Add((peer.Owner.Id.Value(), duct.Id.Value()));
                }
        }
        var reached = new HashSet<long> { terminal };
        var pending = new Queue<long>(reached);
        while (pending.Count > 0) {
            var id = pending.Dequeue();
            foreach (var edge in edges.Where(e => e.From == id))
                if (reached.Add(edge.To)) pending.Enqueue(edge.To);
        }
        return new(ducts.Select(d => d.Id.Value()).ToArray(), f.Fittings.Select(e => e.Id.Value()).ToArray(),
            system.Elements.Cast<Element>().Select(e => e.Id.Value()).ToArray(),
            system.DuctNetwork.Cast<Element>().Select(e => e.Id.Value()).ToArray(),
            reached.ToArray(), terminalPeer.Owner.Id.Value(), system.Name, system.IsWellConnected);
    }

    [Test]
    public void Placement_conversion_connects_the_named_network_at_commit_and_restores_the_draft(UIApplication ui) {
        var root = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory("rehearsal-placement");
        var previous = SpaceStaging.RootOverride;
        SpaceStaging.RootOverride = root;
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

            (long System, long Element)[] DraftNetwork() {
                var port = f.Port(terminal);
                Assert.That(port.IsConnected, Is.False);
                Assert.That(Peers(port), Is.Empty);
                Assert.That(port.MEPSystem?.Id.Value(), Is.EqualTo(systemId));
                Assert.That(f.Fittings, Is.Empty);
                var system = (MechanicalSystem)f.Doc.GetElement(systemId.ToElementId());
                Assert.That(system.Name, Is.EqualTo("PE Rehearsal SA"));
                Assert.That(system.DuctNetwork.Cast<Element>().Select(e => e.Id.Value()), Is.EqualTo(new[] { terminal }));
                return new FilteredElementCollector(f.Doc).OfClass(typeof(MechanicalSystem)).Cast<MechanicalSystem>()
                    .SelectMany(m => m.DuctNetwork.Cast<Element>().Select(e => (m.Id.Value(), e.Id.Value()))).ToArray();
            }
            var beforeNetwork = DraftNetwork();
            var commits = new List<PlacementNetwork>();
            Exception? readError = null;
            void Changed(object? sender, DocumentChangedEventArgs e) {
                try {
                    if (e.Operation == UndoOperation.TransactionCommitted && f.Doc.Equals(e.GetDocument()) &&
                        e.GetTransactionNames().Any(n => n.EndsWith("Pe Rehearsal Placement Commit", StringComparison.Ordinal)))
                        commits.Add(ReadConversion(f, terminal, systemId));
                } catch (Exception ex) { readError = ex; }
            }
            RehearsalOutcome outcome;
            ui.Application.DocumentChanged += Changed;
            try {
                outcome = RehearseRecipe(f.Doc, new RehearsalRunRequest(
                    Kind: RehearsalRecipeKind.PlacementCommit,
                    Alternative: new RehearsalAlternativeRef("alt-place", 1),
                    Placement: new PlacementRehearsalRecipe(f.Level.Name, IntentJson: null, ConvertDraft: true),
                    RegionCapture: new(FocusOnly: true, ContextRepresentation: SceneContextRepresentation.None),
                    SystemIds: [systemId]));
            } finally {
                ui.Application.DocumentChanged -= Changed;
            }
            Assert.That(readError, Is.Null);
            var commit = commits.Single();
            var placed = commit.Ducts.Concat(commit.Fittings).ToArray();
            var reading = outcome.Systems.Single(s => s.Id == systemId);
            Assert.That(DraftNetwork(), Is.EquivalentTo(beforeNetwork));
            Assert.Multiple(() => {
                Assert.That(commit.Name, Is.EqualTo("PE Rehearsal SA"));
                Assert.That(commit.Members, Is.EqualTo(new[] { terminal }));
                Assert.That(commit.Ducts, Does.Contain(commit.TerminalPeer));
                Assert.That(commit.Fittings, Is.Not.Empty);
                Assert.That(commit.Network, Is.EquivalentTo(placed.Append(terminal)));
                Assert.That(commit.Reachable, Is.EquivalentTo(commit.Network));
                Assert.That(commit.WellConnected, Is.True);
                Assert.That(reading.Name, Is.EqualTo(commit.Name));
                Assert.That(reading.IsWellConnected, Is.EqualTo(commit.WellConnected));
                Assert.That(outcome.State, Is.EqualTo(RehearsalState.Confirmed), outcome.Reason);
                Assert.That(outcome.PlacementReport, Does.Contain("COMMITTED."));
                Assert.That(placed, Is.SubsetOf(outcome.CreatedElementIds));
                foreach (var id in placed) Assert.That(f.Doc.GetElement(id.ToElementId()), Is.Null);
                Assert.That(outcome.Restoration.RollbackSucceeded, Is.True);
                Assert.That(outcome.CreatedUniqueIds, Is.Not.Empty);
                Assert.That(outcome.Restoration.Opened, Is.True);
                Assert.That(outcome.Restoration.Confirmed, Is.True);
                Assert.That(outcome.Restoration.Residue, Is.Empty);
                Assert.That(f.Snapshot(), Is.EqualTo(beforeSnap), "placeholder draft must be restored verbatim");
                Assert.That(f.Real.Length, Is.Zero);
                Assert.That(f.Doc.IsModified, Is.False);
            });
        } finally {
            SpaceStaging.RootOverride = previous;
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
        Document? seed = null;
        try {
            seed = DuctWriteGuardProofTests.Project(app);
            var (left, right) = DuctHealPinnedProofTests.Ring(seed);
            var (existingDuctId, otherId) = (left.Id, right.Id);
            var (unit, supply) = DuctWriteGuardProofTests.Build(ui, seed);
            var (unitId, supplyId) = (unit.Id, supply.Id);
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

            var before = Rehearse.Census(doc);
            var executed = false;
            var sha = DuctHealer.ComputeRecipeSha(new DuctHealRequest([]));
            var refused = RehearsalRunner.RunInPlace(
                doc,
                new RehearsalRunSpec("j9-ws-refused", sha),
                _ => { executed = true; return true; }).Outcome;

            Assert.That(doc.IsWorkshared, Is.True);
            void CheckPreview(string key, object request, params ElementId[] targets) {
                var call = Run(doc, key, request);
                Assert.That(call.Error, Is.InstanceOf<BridgeOperationException>(), key);
                var error = (BridgeOperationException)call.Error!;
                Assert.That(error.Issues.Any(i => i.Code == "DuctsRehearsalWouldBorrow"), Is.True, error.Message);
                foreach (var id in targets) {
                    Assert.That(error.Message, Does.Contain($"{id.Value()} {doc.GetElement(id).Name} (borrows)"));
                    Assert.That(WorksharingUtils.GetCheckoutStatus(doc, id), Is.EqualTo(CheckoutStatus.NotOwned));
                }
            }
            DuctWriteExpect Expect(params ElementId[] ids) => new([DuctWritePreflight.Read(doc, ids.Select(id => id.Value()))]);
            string Key(ElementId id, double x) =>
                DuctHealPinnedProofTests.Key(DuctHealPinnedProofTests.End(doc.GetElement(id), new XYZ(x, 0, 10)));
            var heal = new DuctHealRequest([new("ring", [new("gap", DuctHealKind.Join,
                Key(existingDuctId, 10), Key(otherId, 10 + 2.0 / 12))])], Expect: Expect(existingDuctId, otherId));
            CheckPreview("ducts.heal.preview", heal, existingDuctId, otherId);
            var system = ((Duct)doc.GetElement(supplyId)).MEPSystem!.Id;
            var fan = new DuctAssignFanRequest(system.Value(), unitId.Value(), Expect: Expect(system, unitId));
            CheckPreview("ducts.assign-fan.preview", fan, system, unitId);
            var after = Rehearse.Census(doc);
            Assert.Multiple(() => {
                Assert.That(executed, Is.False);
                Assert.That(refused.State, Is.EqualTo(RehearsalState.Refused));
                Assert.That(refused.Reason, Does.Contain("workshared"));
                Assert.That(refused.Restoration.Opened, Is.False);
                Assert.That(refused.Restoration.RollbackSucceeded, Is.Null);
                Assert.That(refused.Restoration.Confirmed, Is.False);
                Assert.That(refused.Restoration.RevisionAfter, Is.EqualTo(refused.Restoration.RevisionBefore));
                Assert.That(after.Owned, Is.Empty, "refused rehearsal must borrow zero elements");
                Assert.That(after.Worksets.Except(before.Worksets), Is.Empty, "refused previews must borrow zero worksets");
                Assert.That(WorksharingUtils.GetCheckoutStatus(doc, existingDuctId), Is.EqualTo(CheckoutStatus.NotOwned));
                Assert.That(doc.IsModified, Is.False);
            });
        } finally {
            if (seed is { IsValidObject: true }) _ = seed.Close(false);
            if (doc is { IsValidObject: true }) {
                try { WorksharingUtils.RelinquishOwnership(doc, new RelinquishOptions(true), new TransactWithCentralOptions()); } catch { }
                _ = doc.Close(false);
            }
            if (Directory.Exists(dir)) Directory.Delete(dir, true);
        }
    }

    [Test]
    public void Dirty_document_edited_twice_before_rehearsal_restores_geometry_and_unsaved_comment(UIApplication ui) {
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
                Assert.That(outcome.Restoration.ChecksPerformed, Does.Contain("added-absent"));
                Assert.That(outcome.Restoration.ChecksPerformed, Does.Contain("deleted-present"));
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

            string? beforeThrow = null;
            var stepError = Assert.Throws<InvalidOperationException>(() =>
                RehearsalRunner.RunInPlace<bool>(doc, new("throw-after-commit", DuctHealer.ComputeRecipeSha(new([]))), ctx => {
                    beforeThrow = ctx.CommitStep("before-throw", () =>
                        Duct.Create(doc, systemType, ductType, levelId, new XYZ(0, 0, 10), new XYZ(10, 0, 10)).UniqueId);
                    throw new InvalidOperationException("recipe interrupted");
                }));
            Assert.That(stepError!.Message, Is.EqualTo("recipe interrupted"));
            Assert.That(beforeThrow, Is.Not.Empty);
            Assert.That(doc.GetElement(beforeThrow!), Is.Null, "a failed recipe must roll back earlier commits");
            Assert.That(doc.IsModified, Is.False);

            using var cts = new CancellationTokenSource();
            string? step1Uid = null;
            var step2Ran = false;
            var readsRan = false;
            var sha = DuctHealer.ComputeRecipeSha(new DuctHealRequest([]));

            var exec = RehearsalRunner.RunInPlace<string?>(
                doc,
                new RehearsalRunSpec("j9-cancel-mid-recipe", sha, CancellationToken: cts.Token),
                executeSteps: ctx => {
                    step1Uid = ctx.CommitStep("step-1-duct", () =>
                        Duct.Create(ctx.Document, systemType, ductType, levelId, new XYZ(0, 0, 10), new XYZ(10, 0, 10)).UniqueId);
                    cts.Cancel();
                    ctx.ThrowIfCancellationRequested();
                    step2Ran = true;
                    return step1Uid;
                },
                readSystems: (_, _) => {
                    readsRan = true;
                    return [];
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
