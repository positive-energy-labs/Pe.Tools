using System.IO;
using Newtonsoft.Json;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;
using Pe.Space;

namespace Pe.Revit.Tests;

/// <summary>
///     Native proofs for J6 incremental slices, Astra D8 per-source ledger basis validation, and Astra B8 bounded
///     forward progress (cropped straddler picture-only reuse, warm replay never spending the uncached slice budget,
///     terminal partial when uncached work exhausts the budget without caching anything).
/// </summary>
public sealed class SpaceAcquisitionSliceProofTests {
    [Test]
    public void IncrementalSliceLimitsHoldResumesWarmAndValidatesBasisOncePerSource(UIApplication uiApplication) {
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            DirectShape focus;
            using (var tx = new Transaction(doc, "Create J6 slice cubes")) {
                tx.Start();
                focus = Box(doc, 20000, 0, 0, 1, 1, 1);
                for (var i = 1; i <= 12; i++) Box(doc, 20000 + i * 2, 0, 0, 1, 1, 1);
                tx.Commit();
            }

            // Drive repeated identical bounded calls (same SliceMaxElements: 3 every time) until Complete == true.
            var request = new SceneRequest(
                [focus.Id.Value()],
                ContextPaddingFt: 50,
                MaxTriangles: 100000,
                ContextRepresentation: SceneContextRepresentation.Meshes,
                SliceMaxElements: 3);

            var slices = new List<SceneMetadata>();
            var prevElements = 0;
            var prevDeferred = int.MaxValue;
            var totalNativeCalls = 0;
            var nativeCallsPerCube = 0;

            for (var step = 0; step < 10; step++) {
                using var bytes = new MemoryStream();
                var meta = Scene.Write(doc, request, bytes);
                slices.Add(meta);
                totalNativeCalls += meta.Work.NativeGeometryCalls;

                Assert.That(meta.Work.BasisValidations, Is.EqualTo(1), "Astra D8: one basis validation per source document, never per element.");
                Assert.That(meta.Work.LedgerTouches, Is.GreaterThan(0));
                Assert.That(meta.Work.LongestApiHoldMilliseconds, Is.GreaterThan(0));
                Assert.That(meta.Work.CumulativeApiHoldMilliseconds, Is.GreaterThanOrEqualTo(meta.Work.LongestApiHoldMilliseconds));
                Assert.That(meta.Work.PhaseMilliseconds, Does.ContainKey("ledger"));
                Assert.That(meta.Work.PhaseMilliseconds, Does.ContainKey("plan"));
                Assert.That(meta.Work.SessionHits, Is.EqualTo(prevElements),
                    $"Slice {step + 1} must serve all {prevElements} previously captured element(s) from SessionAcquisition.");
                Assert.That(meta.Elements.Count, Is.GreaterThan(prevElements),
                    $"Slice {step + 1} must strictly advance element count.");

                var newlyAcquired = meta.Elements.Count - prevElements;
                if (step == 0) {
                    Assert.That(meta.Work.SessionHits, Is.Zero, "Cold Slice 1 must acquire from Revit with zero session hits.");
                    Assert.That(meta.Work.NativeGeometryCalls, Is.GreaterThan(0));
                    Assert.That(meta.Work.NativeGeometryCalls % newlyAcquired, Is.Zero,
                        "Identical cubes must spend the same native call count each.");
                    nativeCallsPerCube = meta.Work.NativeGeometryCalls / newlyAcquired;
                    Assert.That(meta.Work.ContextGeometryCalls, Is.EqualTo(newlyAcquired - 1));
                } else {
                    Assert.That(meta.Work.ContextGeometryCalls, Is.EqualTo(newlyAcquired),
                        $"Slice {step + 1} must only call Revit get_Geometry for newly acquired context elements.");
                    Assert.That(meta.Work.NativeGeometryCalls, Is.EqualTo(newlyAcquired * nativeCallsPerCube),
                        $"Slice {step + 1} must spend zero native geometry calls on previously cached elements.");
                }

                prevElements = meta.Elements.Count;
                if (meta.Completeness.Complete) break;

                Assert.That(meta.Completeness.LimitReason, Is.EqualTo("slice-budget"));
                Assert.That(meta.Completeness.DeferredCandidates, Is.Not.Null);
                Assert.That(meta.Completeness.DeferredCandidates!.Value, Is.LessThan(prevDeferred),
                    $"Slice {step + 1} must strictly reduce deferred candidates.");
                prevDeferred = meta.Completeness.DeferredCandidates.Value;
            }

            Assert.That(slices.Count, Is.EqualTo(5), "13 elements at SliceMaxElements=3 must complete in exactly 5 slices (3+3+3+3+1).");
            var final = slices[slices.Count - 1];
            Assert.That(final.Completeness.Complete, Is.True);
            Assert.That(final.Completeness.DeferredCandidates, Is.EqualTo(0));
            Assert.That(final.Elements, Has.Count.EqualTo(13));
            Assert.That(totalNativeCalls, Is.EqualTo(13 * nativeCallsPerCube),
                "Across all 5 slices, every element must be tessellated natively exactly once.");
        } finally {
            var docKey = PeDocumentIdentity.KeyOf(doc).Value;
            SessionAcquisition.Closed(docKey);
            GeometryLedger.Closed(docKey);
            doc.Close(false);
        }
    }

    [Test]
    public void BoundedCroppedStraddlerAdvancesToCompletionUnderSameElementLimit(UIApplication uiApplication) {
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        var stagingRoot = Path.Combine(Path.GetTempPath(), "pe-j6-straddler-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(stagingRoot);
        SpaceStaging.RootOverride = stagingRoot;
        try {
            DirectShape straddler;
            DirectShape interior;
            using (var tx = new Transaction(doc, "Create straddler and interior elements")) {
                tx.Start();
                // Created first so lower ElementId -> candidate 0 under empty focus index.
                // Crosses request.Bounds MinX = 40000 (39995..40003).
                straddler = Box(doc, 39995, 0, 0, 8, 1, 1);
                // Strictly inside request.Bounds (40005..40007).
                interior = Box(doc, 40005, 0, 0, 2, 1, 1);
                tx.Commit();
            }

            var bounds = new Aabb(40000, -2, -2, 40010, 4, 4);
            var request = new SceneRequest(
                ElementIds: null,
                ContextPaddingFt: 5,
                MaxTriangles: 100000,
                Bounds: bounds,
                ContextRepresentation: SceneContextRepresentation.Meshes,
                SliceMaxElements: 1);

            // Call 1: acquires cropped straddler, caches it in picture-only cache, defers interior.
            using var slice1Bytes = new MemoryStream();
            var slice1 = Scene.Write(doc, request, slice1Bytes);
            Assert.That(slice1.Completeness.Complete, Is.False);
            Assert.That(slice1.Completeness.LimitReason, Is.EqualTo("slice-budget"));
            Assert.That(slice1.Completeness.DeferredCandidates, Is.EqualTo(1));
            Assert.That(slice1.Elements, Has.Count.EqualTo(1));
            Assert.That(slice1.Elements[0].Handle.ElementId, Is.EqualTo(straddler.Id.Value()));
            Assert.That(slice1.Work.SessionHits, Is.Zero);

            // Call 2 (EXACT SAME Bounds and SliceMaxElements: 1): reuses cropped straddler from picture-only cache
            // and acquires the interior element cleanly to completion.
            using var slice2Bytes = new MemoryStream();
            using var staging = SpaceStaging.Begin();
            var slice2 = Scene.Write(doc, request, slice2Bytes, staging: staging);
            var receipt = staging.Complete();

            Assert.That(slice2.Completeness.Complete, Is.True);
            Assert.That(slice2.Completeness.DeferredCandidates, Is.EqualTo(0));
            Assert.That(slice2.Elements, Has.Count.EqualTo(2));
            Assert.That(slice2.Work.SessionHits, Is.GreaterThanOrEqualTo(1),
                "Call 2 must reuse the cropped straddler from the picture-only cache instead of re-reading it.");
            Assert.That(slice2.Elements.Select(e => e.Handle.ElementId),
                Is.EquivalentTo(new[] { straddler.Id.Value(), interior.Id.Value() }));

            // Prove cropped straddler NEVER enters offline replay as a whole element: SpaceSnapshot exports it Partial.
            Assert.That(receipt?.Snapshot, Is.Not.Null, "Completed bounds scene must stage snapshot.json.");
            var snapshotPath = Path.Combine(staging.Folder, "snapshot.json");
            var snapshot = JsonConvert.DeserializeObject<SpaceObservationSnapshot>(
                File.ReadAllText(snapshotPath), SpaceReplayProtocol.CreateJsonSettings())!;
            var hostElements = snapshot.Sources[0].Elements;
            var straddlerRef = hostElements.Single(e => e.SubjectUniqueId == straddler.UniqueId);
            var interiorRef = hostElements.Single(e => e.SubjectUniqueId == interior.UniqueId);
            Assert.That(straddlerRef.Outcome, Is.EqualTo(AcquisitionOutcome.Partial),
                "Cropped straddler must remain Partial / non-replayable offline even after picture-only cache hit.");
            Assert.That(straddlerRef.ChunkSha256, Is.Null);
            Assert.That(interiorRef.Outcome, Is.EqualTo(AcquisitionOutcome.Acquired));
            Assert.That(interiorRef.ChunkSha256, Is.Not.Null);
        } finally {
            SpaceStaging.RootOverride = null;
            if (Directory.Exists(stagingRoot)) Directory.Delete(stagingRoot, true);
            var docKey = PeDocumentIdentity.KeyOf(doc).Value;
            SessionAcquisition.Closed(docKey);
            GeometryLedger.Closed(docKey);
            doc.Close(false);
        }
    }

    [Test]
    public void TinyTimeBudgetDeclaresTerminalPartialInsteadOfStalling(UIApplication uiApplication) {
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            DirectShape focus;
            using (var tx = new Transaction(doc, "Create tiny-budget elements")) {
                tx.Start();
                focus = Box(doc, 50000, 0, 0, 1, 1, 1);
                for (var i = 1; i <= 4; i++) Box(doc, 50000 + i * 2, 0, 0, 1, 1, 1);
                tx.Commit();
            }

            // The real remaining zero-progress path: inside an open transaction the document is modifiable, so
            // partition.CanUseSession is false and nothing is retained in session memory. Candidate 0 is reached (no
            // uncached work spent yet), is read uncached, and spends more than 0.0001 ms with cachedInSession false;
            // candidate 1 then stops with terminal "slice-budget-exhausted": repeating the call could never advance.
            var request = new SceneRequest(
                [focus.Id.Value()],
                ContextPaddingFt: 50,
                MaxTriangles: 100000,
                ContextRepresentation: SceneContextRepresentation.Meshes,
                SliceMaxMilliseconds: 0.0001);
            using var open = new Transaction(doc, "Hold the document modifiable");
            open.Start();
            Assert.That(doc.IsModifiable, Is.True);
            using var bytes = new MemoryStream();
            var result = Scene.Write(doc, request, bytes);
            open.RollBack();

            Assert.That(result.Completeness.Complete, Is.False);
            Assert.That(result.Completeness.LimitReason, Is.EqualTo("slice-budget-exhausted"),
                "Zero-progress uncached work must declare terminal partial instead of resumable slice-budget.");
            Assert.That(result.Completeness.DeferredCandidates, Is.EqualTo(3));
            Assert.That(result.Elements, Has.Count.EqualTo(2), "Focus plus candidate 0.");
            Assert.That(result.Work.SessionHits, Is.Zero);
            Assert.That(result.Work.ContextGeometryCalls, Is.GreaterThan(0), "Candidate 0 was read natively, uncached.");
            Assert.That(result.Work.LongestApiHoldMilliseconds, Is.GreaterThan(0.0001),
                "The API hold still measures the whole call, setup included.");
        } finally {
            var docKey = PeDocumentIdentity.KeyOf(doc).Value;
            SessionAcquisition.Closed(docKey);
            GeometryLedger.Closed(docKey);
            doc.Close(false);
        }
    }

    [Test]
    public void WarmPrefixNeverPreExpiresTightTimeBudget(UIApplication uiApplication) {
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            DirectShape focus;
            using (var tx = new Transaction(doc, "Create warm-prefix elements")) {
                tx.Start();
                focus = Box(doc, 60000, 0, 0, 1, 1, 1);
                for (var i = 1; i <= 4; i++) Box(doc, 60000 + i * 2, 0, 0, 1, 1, 1);
                tx.Commit();
            }

            // Warm the focus and the nearest context cube (SliceMaxElements: 2 = focus + candidate 0), leaving 3 uncached.
            var request = new SceneRequest(
                [focus.Id.Value()],
                ContextPaddingFt: 50,
                MaxTriangles: 100000,
                ContextRepresentation: SceneContextRepresentation.Meshes,
                SliceMaxElements: 2);
            using (var warmBytes = new MemoryStream()) {
                var warm = Scene.Write(doc, request, warmBytes);
                Assert.That(warm.Completeness.LimitReason, Is.EqualTo("slice-budget"));
                Assert.That(warm.Completeness.DeferredCandidates, Is.EqualTo(3));
                Assert.That(warm.Elements, Has.Count.EqualTo(2));
            }

            // Chadds R25 j6-acq-3cd408229: warm replay spent sliceMaxMilliseconds and ended every later slice in
            // slice-budget-exhausted. Now warm hits spend nothing: each identical tight call replays its warm prefix,
            // reaches the first miss, caches it, and stops resumably until the scene completes.
            var tight = request with { SliceMaxElements = null, SliceMaxMilliseconds = 0.0001 };
            var prevElements = 2;
            var prevDeferred = 3;
            SceneMetadata? result = null;
            for (var step = 0; step < 3; step++) {
                using var bytes = new MemoryStream();
                result = Scene.Write(doc, tight, bytes);
                Assert.That(result.Work.SessionHits, Is.EqualTo(prevElements),
                    $"Tight call {step + 1} replays all {prevElements} warm element(s) from session memory.");
                Assert.That(result.Work.ContextGeometryCalls, Is.EqualTo(1),
                    $"Tight call {step + 1} must reach and acquire exactly one uncached candidate after its warm prefix.");
                Assert.That(result.Elements, Has.Count.EqualTo(prevElements + 1));
                Assert.That(result.Completeness.DeferredCandidates, Is.EqualTo(prevDeferred - 1));
                if (result.Completeness.DeferredCandidates == 0) break;
                Assert.That(result.Completeness.LimitReason, Is.EqualTo("slice-budget"),
                    "Warm replay must not pre-expire the uncached budget into slice-budget-exhausted.");
                prevElements = result.Elements.Count;
                prevDeferred = result.Completeness.DeferredCandidates!.Value;
            }

            Assert.That(result!.Completeness.Complete, Is.True);
            Assert.That(result.Completeness.LimitReason, Is.Null);
            Assert.That(result.Elements, Has.Count.EqualTo(5));
        } finally {
            var docKey = PeDocumentIdentity.KeyOf(doc).Value;
            SessionAcquisition.Closed(docKey);
            GeometryLedger.Closed(docKey);
            doc.Close(false);
        }
    }

    private static DirectShape Box(Document doc, double x, double y, double z, double dx, double dy, double dz) {
        var points = new[] {
            new XYZ(x, y, z),
            new XYZ(x + dx, y, z),
            new XYZ(x + dx, y + dy, z),
            new XYZ(x, y + dy, z)
        };
        using var loop = new CurveLoop();
        for (var i = 0; i < 4; i++) loop.Append(Line.CreateBound(points[i], points[(i + 1) % 4]));
        var shape = DirectShape.CreateElement(doc, new ElementId(BuiltInCategory.OST_GenericModel));
        using var solid = GeometryCreationUtilities.CreateExtrusionGeometry([loop], XYZ.BasisZ, dz);
        shape.SetShape([solid]);
        return shape;
    }
}
