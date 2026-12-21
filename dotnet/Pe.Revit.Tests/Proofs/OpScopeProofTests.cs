using Autodesk.Revit.DB.Events;
using Newtonsoft.Json;
using Pe.Revit.DocumentData.AgentContext;
using Pe.Revit.Global.Services.Host;
using Pe.Revit.Loader;
using Pe.Revit.Operations;
using Pe.Shared.HostContracts.Bridge;
using Pe.Shared.HostContracts.Operations;

namespace Pe.Revit.Tests;

/// <summary>
///     Check observed commits, rollback and crop restoration through the bridge's own runner.
/// </summary>
[TestFixture]
public sealed class OpScopeProofTests {
    private UIApplication _ui = null!;

    [OneTimeSetUp]
    public void SetUp(UIApplication ui) {
        this._ui = ui;
        OperationMonitor.Attach(ui.Application);
        _ = OpRegistry.RegisterFromLoadedPeAssemblies();
        _ = OpRegistry.RegisterFrom(typeof(OpScopeProofTests).Assembly, typeof(Pe.App.Host.FamilyVerifyBridgeOps).Assembly);
        _ = OpRegistry.Bind(new RevitDataRequestService());
    }

    public sealed record Committed(long LevelId);

    private static Committed CommitLevel(Document document) {
        using var transaction = new Transaction(document, "Mutant commits a level");
        _ = transaction.Start();
        var level = Level.Create(document, 42);
        Assert.That(transaction.Commit(), Is.EqualTo(TransactionStatus.Committed));
        return new Committed(level.Id.Value());
    }

    // The mutant: no scope in the signature, so the catalog calls it a Read, and it commits anyway.
    [Op("test.scope.mutant-read", OpSubject.None, OpTouches.Metadata, Does = "Commit a level with no scope.", IsPublic = false, Thread = OpThread.Revit)]
    private static Committed MutantRead(NoRequest _, ProjectDocument document) => CommitLevel(document.Value);

    // The control: the same commit under a ModelWrite scope.
    [Op("test.scope.control-write", OpSubject.None, OpTouches.Metadata, Does = "Commit a level under a ModelWrite scope.", Actor = OpActor.Any, IsPublic = false, Thread = OpThread.Revit)]
    private static Committed ControlWrite(NoRequest _, ProjectDocument document, ModelWrite scope) => CommitLevel(document.Value);

    [Op("test.scope.failed-discard", OpSubject.None, OpTouches.Metadata, Does = "Leave a committed level after failed discard.", IsPublic = false, Thread = OpThread.Revit)]
    private static Committed FailedDiscard(NoRequest _, ProjectDocument document, TransactRead scope) {
        var result = scope.DiscardingInternal(document.Value, () => CommitLevel(document.Value));
        scope.MarkRollbackFailed();
        return result;
    }

    [Op("test.scope.throw-after-write", OpSubject.None, OpTouches.Metadata, Does = "Throw after a commit.", IsPublic = false, Thread = OpThread.Revit)]
    private static Committed ThrowAfterWrite(NoRequest request, ProjectDocument document, TransactRead scope) {
        FailedDiscard(request, document, scope);
        throw BridgeOperationExceptions.Unexpected("TestDiscard", new InvalidOperationException("after the level"), "Inspect the document.");
    }

    public sealed record DiscardReport(bool Undiscarded);

    [Op("test.scope.empty-discard", OpSubject.None, OpTouches.Metadata, Does = "Report an unconfirmed discard without commits.", IsPublic = false, Thread = OpThread.Revit)]
    private static DiscardReport EmptyDiscard(NoRequest request, ProjectDocument document, TransactRead scope) {
        scope.MarkRollbackFailed();
        return new(scope.Facts().Undiscarded);
    }

    [Test]
    public void Failed_discard_without_commits_and_overlapping_writes_never_claim_a_clean_read() {
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(this._ui.Application);
        try {
            var empty = SdkOperationReply.FromRun(Run("test.scope.empty-discard", new NoRequest(), doc));
            Assert.That(empty.Verdict, Is.EqualTo(BridgeWire.Verdicts.Ok));
            Assert.That(JsonConvert.DeserializeObject<DiscardReport>(empty.ResultJson!, SdkOperations.Json)?.Undiscarded, Is.True);
            Assert.That(JsonConvert.DeserializeObject<Touched>(empty.TouchedJson!, SdkOperations.Json),
                Is.EqualTo(new Touched.Unknown(TouchedUnknownReason.CancelledMidEffect)));
            using var observer = OperationMonitor.Watch();
            var overlap = Run("test.scope.failed-discard", new NoRequest(), doc);
            Assert.That(observer.Changes.Sum(change => change.Added), Is.Positive);
            Assert.That(overlap.Response, Is.InstanceOf<Committed>());
            Assert.That(overlap.Touched, Is.EqualTo(new Touched.Unknown(TouchedUnknownReason.Overlapped)));
        } finally { doc.Close(false); }
    }

    [Test]
    public void Refused_group_start_never_runs_the_body_or_claims_confirmed_recovery() {
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(this._ui.Application);
        try {
            var scope = new TransactRead(doc);
            using var transaction = new Transaction(doc, "Prevent group start");
            Assert.That(transaction.Start(), Is.EqualTo(TransactionStatus.Started));
            var opened = false;
            Assert.Catch(() => scope.Run("Blocked", () => opened = true));
            Assert.That(opened, Is.False);
            Assert.That(scope.Facts().Undiscarded, Is.True);
            Assert.That(OpRunner.Touch(OpEffect.TransactRead, scope.Facts(), [], false), Is.InstanceOf<Touched.Unknown>());
            Assert.That(transaction.RollBack(), Is.EqualTo(TransactionStatus.RolledBack));
        } finally { _ = doc.Close(false); }
    }

    [Test]
    public void A_body_exception_survives_TransactRead_and_its_commit_is_reversed() {
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(this._ui.Application);
        try {
            int Levels() => new FilteredElementCollector(doc).OfClass(typeof(Level)).GetElementCount();
            var before = Levels();
            var scope = new TransactRead(doc);
            using var watch = OperationMonitor.Watch(scope, doc);
            var failure = Assert.Throws<InvalidOperationException>(() => scope.Run<int>("Throw after commit", () => {
                CommitLevel(doc);
                throw new InvalidOperationException("body failed");
            }));
            Assert.That(failure?.Message, Is.EqualTo("body failed"));
            Assert.That(scope.Facts().Undiscarded, Is.False);
            Assert.That(Levels(), Is.EqualTo(before));
            Assert.That(watch.Changes.Any(change => change.RolledBack && change.Added > 0), Is.True);
            scope.MarkRollbackFailed();
            Assert.That(OpRunner.Touch(OpEffect.TransactRead, scope.Facts(), watch.Changes, watch.Overlapped),
                Is.InstanceOf<Touched.Wrote>(), "A later failed restoration check must retain observed commits.");
        } finally { doc.Close(false); }
    }

    [Test]
    public void Failed_discard_preserves_the_typed_answer_and_commit_through_the_SDK() {
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(this._ui.Application);
        try {
            var ran = Run("test.scope.failed-discard", new NoRequest(), doc);
            var reply = SdkOperationReply.FromRun(ran);
            Assert.That(ran.Error, Is.Null);
            Assert.That(reply.Verdict, Is.EqualTo(BridgeWire.Verdicts.Ok));
            var committed = JsonConvert.DeserializeObject<Committed>(reply.ResultJson!, SdkOperations.Json)!;
            Assert.That(doc.GetElement(committed.LevelId.ToElementId()), Is.InstanceOf<Level>());
            var write = JsonConvert.DeserializeObject<Touched>(reply.TouchedJson!, SdkOperations.Json) as Touched.Wrote;
            Assert.That(write?.Added, Is.Positive);
            Assert.That(write?.Transactions, Does.Contain("Mutant commits a level"));

            var thrown = Run("test.scope.throw-after-write", new NoRequest(), doc);
            var error = SdkOperationReply.FromRun(thrown);
            Assert.That(error.Verdict, Is.EqualTo(BridgeWire.Verdicts.Failed));
            Assert.That(error.Code, Is.EqualTo("TestDiscard"));
            Assert.That(error.ResultJson, Is.Null);
            Assert.That(error.Message, Does.Contain("after the level"));
            Assert.That(thrown.Touched, Is.InstanceOf<Touched.Wrote>());
        } finally { doc.Close(false); }
    }

    private static OpRun Run(string key, object request, Document document) {
        Assert.That(OpRegistry.TryGet(key, out var op), Is.True, $"{key} is registered");
        var ran = OpRunner.RunAsync(op, JsonConvert.SerializeObject(request, SdkOperations.Json),
            SdkOperations.Wrap(op.Definition.Needs, document), CancellationToken.None).GetAwaiter().GetResult();
        Console.WriteLine($"[PE_OP_SCOPE] {key} effect={op.Definition.Effect} touched={JsonConvert.SerializeObject(ran.Touched)} error={ran.Error?.Message}");
        return ran;
    }

    [Test]
    public void An_observed_commit_is_reported_with_or_without_a_write_scope() {
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(this._ui.Application);
        try {
            var mutant = Run("test.scope.mutant-read", new NoRequest(), doc);
            Assert.Multiple(() => {
                Assert.That(mutant.Touched, Is.InstanceOf<Touched.Wrote>());
                Assert.That(mutant.Error, Is.Null);
                Assert.That(mutant.Response, Is.InstanceOf<Committed>());
                Assert.That((mutant.Touched as Touched.Wrote)?.Transactions, Does.Contain("Mutant commits a level"));
                Assert.That((mutant.Touched as Touched.Wrote)?.Added, Is.GreaterThan(0));
            });

            var control = Run("test.scope.control-write", new NoRequest(), doc);
            Assert.Multiple(() => {
                Assert.That(control.Error, Is.Null);
                Assert.That(control.Touched, Is.InstanceOf<Touched.Wrote>());
                Assert.That((control.Touched as Touched.Wrote)?.Transactions, Does.Contain("Mutant commits a level"));
            });
        } finally { doc.Close(false); }
    }

    /// <summary>
    ///     The synchronous TransactRead ops. <c>family.plan</c> and <c>families.plan</c> hop through an
    ///     external event and cannot be awaited from this thread; they are driver rows through the bridge.
    ///     Even on refusal the runner must report no surviving writes.
    /// </summary>
    [Test, Timeout(600000)]
    public void Each_synchronous_transact_read_op_leaves_nothing_written() {
        var app = this._ui.Application;
        var output = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory(nameof(OpScopeProofTests));
        var project = RevitFamilyFixtureHarness.CreateProjectDocument(app);
        var family = RevitFamilyFixtureHarness.CreateFamilyDocument(app, BuiltInCategory.OST_GenericModel, "OpScopeProof");
        try {
            using (var transaction = new Transaction(family, "Seed family type")) {
                _ = transaction.Start();
                _ = family.FamilyManager.NewType("A");
                Assert.That(transaction.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }

            var runs = new (string Key, OpRun Ran)[] {
                ("family.look", Run("family.look", new { outDir = Path.Combine(output, "look") }, family)),
                ("family.loadTest", Run("family.loadTest", new { outDir = Path.Combine(output, "load") }, family)),
                ("ducts.heal.preview", Run("ducts.heal.preview", new { groups = Array.Empty<object>() }, project)),
                ("ducts.assign-fan.preview", Run("ducts.assign-fan.preview", new { systemId = 1, unitId = 2 }, project)),
                ("revit.matrix.loaded-families", Run("revit.matrix.loaded-families", new { budget = new { maxEntries = 2 } }, project))
            };
            Assert.Multiple(() => {
                foreach (var (key, ran) in runs)
                    Assert.That(ran.Touched, Is.Not.InstanceOf<Touched.Wrote>(), key);
                // The two that are known to commit inside what they discard must say so, not `none`.
                Assert.That(runs[0].Ran.Touched, Is.InstanceOf<Touched.RolledBack>(), "family.look commits inside its rollback group");
                Assert.That(runs[0].Ran.Error, Is.Null, "family.look still answers under the scope's outer group");
                Assert.That(runs[1].Ran.Touched, Is.InstanceOf<Touched.RolledBack>(), "family.loadTest commits only in its scratch project");
                // family.loadTest refuses here: its image export rejects this empty seeded family (fresh run
                // 20261113T064455338). Its commits still read as rolled back, which is the claim.
            });
        } finally {
            family.Close(false);
            project.Close(false);
        }
    }

    /// <summary>
    ///     The capture's undo is forced to roll back by a FailuresProcessing handler that acts only on the transaction
    ///     named "PE restore crop". The image must still come back, and both the answer and <c>touched</c> must name
    ///     the view and the crop it was left with. Mutant: restore the throw in SessionWrite.Temporarily and this fails
    ///     with an exception instead of an image.
    /// </summary>
    [Test]
    public void When_the_crop_restore_fails_the_answer_names_the_view_left_cropped() {
        var app = this._ui.Application;
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(app);
        var forced = 0;
        void Fail(object? sender, FailuresProcessingEventArgs args) {
            var accessor = args.GetFailuresAccessor();
            if (accessor.GetTransactionName() != "PE restore crop") return;
            forced++;
            accessor.SetFailureHandlingOptions(accessor.GetFailureHandlingOptions().SetClearAfterRollback(true));
            args.SetProcessingResult(FailureProcessingResult.ProceedWithRollBack);
        }
        try {
            var center = new XYZ(1000, 1000, 0);
            ViewPlan view;
            using (var transaction = new Transaction(doc, "Seed plan")) {
                _ = transaction.Start();
                var level = Level.Create(doc, 0);
                var planType = new FilteredElementCollector(doc).OfClass(typeof(ViewFamilyType)).Cast<ViewFamilyType>().First(t => t.ViewFamily == ViewFamily.FloorPlan);
                view = ViewPlan.Create(doc, planType.Id, level.Id);
                view.ViewTemplateId = ElementId.InvalidElementId;
                foreach (var arm in new[] { new XYZ(3, 0, 0), new XYZ(0, 3, 0) })
                    _ = doc.Create.NewDetailCurve(view, Line.CreateBound(center - arm, center + arm));
                Assert.That(transaction.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }
            var activeBefore = view.CropBoxActive;
            var box = new BoundingBoxXYZ { Min = center - new XYZ(4, 4, 0), Max = center + new XYZ(4, 4, 1) };
            var scope = new SessionWrite(doc);

            using var suspended = RevitTestFailureGuard.Suspend();
            app.FailuresProcessing += Fail;
            Pe.Shared.RevitData.RevitViewImageData image;
            using var window = OperationMonitor.Watch(scope);
            try { image = RevitViewImageExporter.ExportFocused(doc, view, box, 8, 600, scope); }
            finally { app.FailuresProcessing -= Fail; }

            var touched = OpRunner.Touch(OpEffect.SessionWrite, scope.Facts(), window.Changes, window.Overlapped);
            Console.WriteLine($"[PE_OP_SCOPE] restore-failure forced={forced} restore={JsonConvert.SerializeObject(image.Restore)} touched={JsonConvert.SerializeObject(touched)} changes={JsonConvert.SerializeObject(window.Changes)}");
            Assert.Multiple(() => {
                Assert.That(forced, Is.GreaterThan(0), "the handler reached 'PE restore crop'");
                Assert.That(File.Exists(image.FilePath), Is.True, "the image survives the failed restore");
                Assert.That(image.Restore, Is.Not.Null);
                Assert.That(image.Restore!.Held, Is.False);
                Assert.That(image.Restore.Left, Does.Contain("crop"));
                Assert.That(view.CropBoxActive, Is.Not.EqualTo(activeBefore), "the view really is left cropped");
                Assert.That(touched, Is.InstanceOf<Touched.RestoreFailed>());
                var left = (touched as Touched.RestoreFailed)?.Views.Single();
                Assert.That(left?.View.UniqueId, Is.EqualTo(view.UniqueId));
                Assert.That(left?.View.Id, Is.EqualTo(view.Id.Value()));
                Assert.That(left?.Left, Does.Contain(ViewLeftover.Crop));
            });
        } finally { doc.Close(false); }
    }

    /// <summary>
    ///     Overlap is another call's window, never a call's own. Needs no document, only Revit's types loaded:
    ///     the windows bind RevitAPI, so the deterministic rung cannot load this.
    /// </summary>
    [Test]
    public void A_window_inside_its_own_ops_window_is_no_overlap_and_another_ops_window_is() {
        var op = new ModelWrite(null);
        using (var outer = OperationMonitor.Watch(op))
        using (var inner = OperationMonitor.Watch(within: op)) {
            // A script run's window opens inside the window of the scripting.execute call that runs it: one call.
            Assert.That((outer.Overlapped, inner.Overlapped), Is.EqualTo((false, false)));
            using var other = OperationMonitor.Watch();
            Assert.That((outer.Overlapped, inner.Overlapped, other.Overlapped), Is.EqualTo((true, true, true)));
        }

        // An op that was already overlapped hands that down: its commits may be the other call's, so may the run's.
        using (var first = OperationMonitor.Watch())
        using (var outer = OperationMonitor.Watch(op))
        using (var inner = OperationMonitor.Watch(within: op))
            Assert.That((first.Overlapped, outer.Overlapped, inner.Overlapped), Is.EqualTo((true, true, true)));

        // Naming an op that has no window open claims nothing: two separate calls still overlap.
        using (var one = OperationMonitor.Watch())
        using (var two = OperationMonitor.Watch(within: op))
            Assert.That((one.Overlapped, two.Overlapped), Is.EqualTo((true, true)));

        // A window that has closed overlaps nothing.
        using (var later = OperationMonitor.Watch())
            Assert.That(later.Overlapped, Is.False);
    }
}
