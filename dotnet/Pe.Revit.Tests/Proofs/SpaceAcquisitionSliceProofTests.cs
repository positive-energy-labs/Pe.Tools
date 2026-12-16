using System.IO;
using System.Threading;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;
using Pe.Space;

namespace Pe.Revit.Tests;

/// <summary>
///     Native proofs for J6 incremental slices, Astra D8 per-source ledger basis validation, and
///     <see cref="AcquisitionFingerprint" /> eligibility and correspondence (run by driver on windows-desk).
/// </summary>
public sealed class SpaceAcquisitionSliceProofTests {
    [Test]
    public void IncrementalSliceLimitsHoldResumesWarmAndValidatesBasisOncePerSource(UIApplication uiApplication) {
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            DirectShape focus;
            using (var tx = new Transaction(doc, "Create J6 slice cubes")) {
                tx.Start();
                focus = Cube(doc, 20000);
                for (var i = 1; i <= 12; i++) Cube(doc, 20000 + i * 2);
                tx.Commit();
            }

            // Slice 1: bounded to 3 newly acquired elements -> must stop cleanly with slice-budget.
            using var slice1Bytes = new MemoryStream();
            var slice1 = Scene.Write(doc, new SceneRequest(
                [focus.Id.Value()],
                ContextPaddingFt: 50,
                MaxTriangles: 100000,
                ContextRepresentation: SceneContextRepresentation.Meshes,
                SliceMaxElements: 3), slice1Bytes);

            Assert.That(slice1.Completeness.Complete, Is.False);
            Assert.That(slice1.Completeness.LimitReason, Is.EqualTo("slice-budget"));
            Assert.That(slice1.Completeness.DeferredCandidates, Is.EqualTo(10));
            Assert.That(slice1.Elements, Has.Count.EqualTo(3));
            Assert.That(slice1.Work.SessionHits, Is.Zero, "Cold Slice 1 must acquire from Revit with zero session hits.");
            Assert.That(slice1.Work.ContextGeometryCalls, Is.EqualTo(slice1.Elements.Count - 1));
            Assert.That(slice1.Work.NativeGeometryCalls, Is.GreaterThan(0));
            Assert.That(slice1.Work.NativeGeometryCalls % slice1.Elements.Count, Is.Zero,
                "Identical cubes must spend the same native call count each.");
            Assert.That(slice1.Work.BasisValidations, Is.EqualTo(1), "Astra D8: one basis validation per source document, never per element.");
            Assert.That(slice1.Work.LedgerTouches, Is.GreaterThan(0));
            Assert.That(slice1.Work.LongestApiHoldMilliseconds, Is.GreaterThan(0));
            Assert.That(slice1.Work.CumulativeApiHoldMilliseconds, Is.GreaterThanOrEqualTo(slice1.Work.LongestApiHoldMilliseconds));
            Assert.That(slice1.Work.PhaseMilliseconds, Does.ContainKey("ledger"));
            Assert.That(slice1.Work.PhaseMilliseconds, Does.ContainKey("plan"));

            // Slice 2 (unbounded finish): reuses Slice 1 elements from SessionAcquisition and finishes cleanly.
            using var slice2Bytes = new MemoryStream();
            var slice2 = Scene.Write(doc, new SceneRequest(
                [focus.Id.Value()],
                ContextPaddingFt: 50,
                MaxTriangles: 100000,
                ContextRepresentation: SceneContextRepresentation.Meshes), slice2Bytes);

            var newlyAcquired = slice2.Elements.Count - slice1.Elements.Count;
            var nativeCallsPerCube = slice1.Work.NativeGeometryCalls / slice1.Elements.Count;
            Assert.That(slice2.Completeness.Complete, Is.True);
            Assert.That(slice2.Elements, Has.Count.EqualTo(13));
            Assert.That(slice2.Work.BasisValidations, Is.EqualTo(1));
            Assert.That(slice2.Work.SessionHits, Is.EqualTo(slice1.Elements.Count),
                "Slice 2 must serve every element captured in Slice 1 directly from SessionAcquisition.");
            Assert.That(slice2.Work.ContextGeometryCalls, Is.EqualTo(newlyAcquired),
                "Slice 2 must only call Revit get_Geometry for context elements not already captured in Slice 1.");
            Assert.That(slice2.Work.NativeGeometryCalls, Is.EqualTo(newlyAcquired * nativeCallsPerCube),
                "Slice-1 elements must spend zero native geometry calls during Slice 2.");
        } finally {
            GeometryLedger.Closed(PeDocumentIdentity.KeyOf(doc).Value);
            doc.Close(false);
        }
    }

    [Test]
    public void PartitionAcquireSliceIsResumableAndRespectsCancellation(UIApplication uiApplication) {
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            var ids = new List<ElementId>();
            using (var tx = new Transaction(doc, "Create resumable slice elements")) {
                tx.Start();
                for (var i = 0; i < 8; i++) ids.Add(Cube(doc, 30000 + i * 2).Id);
                tx.Commit();
            }

            var partition = new Pe.Revit.Space.Partition(0, doc, SourceKind.Host, null, Transform.Identity);
            using var cts = new CancellationTokenSource();
            var budget = new SceneBudget(100000, cts.Token, sliceMaxElements: 2);
            var cursor = 0;

            var step1 = partition.AcquireSlice(ids, ref cursor, budget);
            Assert.That(step1.AcquiredInSlice, Is.EqualTo(2));
            Assert.That(step1.BudgetLimited, Is.True);
            Assert.That(step1.Complete, Is.False);
            Assert.That(cursor, Is.EqualTo(2));

            var step2 = partition.AcquireSlice(ids, ref cursor, budget);
            Assert.That(step2.AcquiredInSlice, Is.EqualTo(2));
            Assert.That(cursor, Is.EqualTo(4));
            Assert.That(budget.SliceCount, Is.EqualTo(2));
            Assert.That(budget.CumulativeApiHoldMilliseconds, Is.GreaterThanOrEqualTo(budget.LongestApiHoldMilliseconds));

            cts.Cancel();
            Assert.Throws<OperationCanceledException>(() => partition.AcquireSlice(ids, ref cursor, budget));
            Assert.That(cursor, Is.EqualTo(4), "Cancellation must stop before advancing further elements.");
        } finally {
            GeometryLedger.Closed(PeDocumentIdentity.KeyOf(doc).Value);
            doc.Close(false);
        }
    }

    [Test]
    public void AcquisitionFingerprintRefusesUnsavedPrimaryAndMatchesSavedCopy(UIApplication uiApplication) {
        var directory = Path.Combine(Path.GetTempPath(), "pe-j6-fp-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(directory);
        var path = Path.Combine(directory, "primary.rvt");
        var copyPath = Path.Combine(directory, "worker-copy.rvt");
        Document? primary = null;
        Document? copy = null;
        try {
            primary = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
            using (var tx = new Transaction(primary, "Add fingerprint cube")) {
                tx.Start();
                Cube(primary, 0);
                tx.Commit();
            }

            var unsavedFp = AcquisitionFingerprint.Capture(primary);
            Assert.That(unsavedFp.Refusal?.Reason, Is.EqualTo(WorkerRefusalReason.UnsavedChanges));
            Assert.That(unsavedFp.CopyPath, Is.Null);

            primary.SaveAs(path);
            var savedPrimaryFp = AcquisitionFingerprint.Capture(primary);
            Assert.That(savedPrimaryFp.Refusal, Is.Null);
            Assert.That(savedPrimaryFp.CopyPath, Is.EqualTo(path));

            File.Copy(path, copyPath);
            copy = uiApplication.Application.OpenDocumentFile(copyPath);
            var workerFp = AcquisitionFingerprint.Capture(copy);
            var match = WorkerCorrespondence.Verify(savedPrimaryFp, workerFp);
            Assert.That(match.IsMatch, Is.True);
            Assert.That(match.WorkerBasis.Key, Is.Not.EqualTo(match.PrimaryBasis.Key));

            // Edit primary after copy -> ChangesSince must detect intersecting change and fail correspondence.
            using (var tx = new Transaction(primary, "Edit primary after copy")) {
                tx.Start();
                Cube(primary, 50);
                tx.Commit();
            }
            var changes = AcquisitionFingerprint.CheckPrimaryChangesSince(primary, savedPrimaryFp.Basis);
            Assert.That(changes.IntersectingChange, Is.True);
            var stale = WorkerCorrespondence.Verify(savedPrimaryFp, workerFp, changes.IntersectingChange, changes.Reason);
            Assert.That(stale.IsMatch, Is.False);
            Assert.That(stale.GapKind, Is.EqualTo(WorkerCorrespondenceGapKind.PrimaryChangedSinceCopy));
        } finally {
            copy?.Close(false);
            primary?.Close(false);
            if (Directory.Exists(directory)) Directory.Delete(directory, true);
        }
    }

    private static DirectShape Cube(Document doc, double x) {
        var points = new[] { new XYZ(x, 0, 0), new XYZ(x + 1, 0, 0), new XYZ(x + 1, 1, 0), new XYZ(x, 1, 0) };
        using var loop = new CurveLoop();
        for (var i = 0; i < 4; i++) loop.Append(Line.CreateBound(points[i], points[(i + 1) % 4]));
        var shape = DirectShape.CreateElement(doc, new ElementId(BuiltInCategory.OST_GenericModel));
        using var solid = GeometryCreationUtilities.CreateExtrusionGeometry([loop], XYZ.BasisZ, 1);
        shape.SetShape([solid]);
        return shape;
    }
}
