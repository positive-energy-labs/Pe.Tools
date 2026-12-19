using System.IO;
using System.Threading;
using Newtonsoft.Json;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;
using Pe.Space;

namespace Pe.Revit.Tests;

/// <summary>
///     Native proofs for bounded scene acquisition on the single-projection path (<see cref="SceneProjector" />)
///     and single-owner <see cref="SpaceAcquisitionStore" />:
///     1) Repeated identical bounded slices resume warm without re-exporting prefix elements and match unbounded bytes.
///     2) Bounds-only straddler + interior elements acquire in requested-area-centre-first order (not ElementId order),
///        store whole source-local geometry in the single store, replay offline once complete, and match unbounded bytes.
///     3) Open-transaction uncached time exhaustion declares terminal <c>slice-budget-exhausted</c> without staging.
///     4) Warm prefix replay never pre-expires a tight <c>sliceMaxMilliseconds</c> budget.
///     5) Mid-acquisition cancellation leaves <see cref="SpaceAcquisitionStore" /> consistent and resumable.
/// </summary>
public sealed class SpaceAcquisitionSliceProofTests {
    [Test]
    public void StagedReadsAdvanceWithoutPrefixReplayAndSealOnce(UIApplication uiApplication) {
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        var root = Path.Combine(Path.GetTempPath(), "pe-space-cursor-" + Guid.NewGuid().ToString("N"));
        SpaceStaging.RootOverride = root;
        try {
            DirectShape focus;
            using (var tx = new Transaction(doc, "Create scene continuation subjects")) {
                tx.Start();
                focus = Box(doc, 20000, 0, 0, 1, 1, 1);
                for (var i = 1; i <= 12; i++) Box(doc, 20000 + i * 2, 0, 0, 1, 1, 1);
                tx.Commit();
            }

            var key = PeDocumentIdentity.KeyOf(doc).Value;
            var request = new SceneRequest([focus.Id.Value()], ContextPaddingFt: 50,
                ContextRepresentation: SceneContextRepresentation.Meshes, SliceMaxElements: 3, YieldOnLimit: true);
            var first = Scene.ReadSlice(doc, request, default);
            Assert.That(first.Continuation, Is.Not.Null);
            var next = request with { Resume = first.Continuation };
            Assert.Throws<OperationCanceledException>(() => Scene.ReadSlice(doc, next, new CancellationToken(true)));
            Assert.That(Directory.GetDirectories(root), Is.Empty);
            Assert.Throws<InvalidOperationException>(() => Scene.ReadSlice(doc, next, default));

            SpaceAcquisitionStore.Closed(key);
            var writes = new List<string>();
            SpaceStaging.WriteFault = writes.Add;
            string? ticket = null;
            var visits = 0;
            for (var step = 0; step < 5; step++) {
                var result = Scene.ReadSlice(doc, request with { Resume = ticket }, default);
                var work = result.Scene.Work;
                Assert.That(work.PhaseMilliseconds!.ContainsKey("plan"), Is.EqualTo(step == 0));
                Assert.That(work.SessionHits, Is.Zero);
                visits += result.Progress!.Sum(p => p.VisitedThisRead);
                var count = Math.Min(13, (step + 1) * 3);
                Assert.That(visits, Is.EqualTo(count - 1), "Focus is acquired once outside the context inventory.");
                Assert.That(result.Scene.Completeness.DeferredCandidates, Is.EqualTo(13 - count));
                Assert.That(writes.Count(w => w.EndsWith(".pesg", StringComparison.Ordinal)), Is.EqualTo(count));
                ticket = result.Continuation;
                if (step < 4) {
                    Assert.That(ticket, Is.Not.Null);
                    Assert.That(result.Evidence.Staging, Is.Null);
                    Assert.That(writes, Does.Not.Contain("snapshot.json"));
                    continue;
                }
                Assert.That(ticket, Is.Null);
                Assert.That(result.Scene.Completeness.Complete, Is.True);
                Assert.That(writes, Has.Count.EqualTo(14));
                Assert.That(writes.Distinct().Count(), Is.EqualTo(14));
                Assert.That(writes.Last(), Is.EqualTo("snapshot.json"));
                var receipt = result.Evidence.Staging!;
                Assert.That(receipt.Chunks, Has.Count.EqualTo(13));
                var snapshot = JsonConvert.DeserializeObject<SpaceObservationSnapshot>(
                    File.ReadAllText(Path.Combine(root, receipt.Token, "snapshot.json")), SpaceReplayProtocol.CreateJsonSettings())!;
                SpaceAcquisitionStore.Closed(key);
                var single = Scene.Capture(doc, request with { YieldOnLimit = false, SliceMaxElements = null });
                Assert.That(snapshot.Sources.SelectMany(s => s.Elements).Select(e => (e.SubjectUniqueId, e.ChunkSha256)),
                    Is.EqualTo(single.Export.Snapshot.Sources.SelectMany(s => s.Elements).Select(e => (e.SubjectUniqueId, e.ChunkSha256))));
            }
        } finally {
            SpaceStaging.WriteFault = null;
            SpaceStaging.RootOverride = null;
            var key = PeDocumentIdentity.KeyOf(doc).Value;
            SpaceAcquisitionStore.Closed(key);
            GeometryLedger.Closed(key);
            if (Directory.Exists(root)) Directory.Delete(root, true);
            doc.Close(false);
        }
    }

    [Test]
    public void IncrementalSliceLimitsHoldResumesWarmAndValidatesBasisOncePerSource(UIApplication uiApplication) {
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            DirectShape focus;
            using (var tx = new Transaction(doc, "Create J2 slice cubes")) {
                tx.Start();
                focus = Box(doc, 20000, 0, 0, 1, 1, 1);
                for (var i = 1; i <= 12; i++) Box(doc, 20000 + i * 2, 0, 0, 1, 1, 1);
                tx.Commit();
            }

            var request = new SceneRequest(
                [focus.Id.Value()],
                ContextPaddingFt: 50,
                MaxTriangles: 100000,
                ContextRepresentation: SceneContextRepresentation.Meshes,
                SliceMaxElements: 3);

            var slices = new List<SceneMetadata>();
            byte[] finalSliceBytes = [];
            var prevElements = 0;
            var prevDeferred = int.MaxValue;
            var totalNativeCalls = 0;
            var nativeCallsPerCube = 0;

            for (var step = 0; step < 10; step++) {
                using var bytes = new MemoryStream();
                var meta = Scene.Write(doc, request, bytes);
                slices.Add(meta);
                totalNativeCalls += meta.Work.NativeGeometryCalls;

                Assert.That(meta.Work.BasisValidations, Is.EqualTo(1), "One basis validation per source document, never per element.");
                Assert.That(meta.Work.LedgerTouches, Is.GreaterThan(0));
                Assert.That(meta.Work.LongestApiHoldMilliseconds, Is.GreaterThan(0));
                Assert.That(meta.Work.CumulativeApiHoldMilliseconds, Is.GreaterThanOrEqualTo(meta.Work.LongestApiHoldMilliseconds));
                Assert.That(meta.Work.PhaseMilliseconds, Does.ContainKey("ledger"));
                Assert.That(meta.Work.PhaseMilliseconds, Does.ContainKey("plan"));
                Assert.That(meta.Work.SessionHits, Is.EqualTo(prevElements),
                    $"Slice {step + 1} must serve all {prevElements} previously captured element(s) from SpaceAcquisitionStore.");
                Assert.That(meta.Elements.Count, Is.GreaterThan(prevElements),
                    $"Slice {step + 1} must strictly advance element count.");
                Assert.That(meta.OmittedElements, Is.Zero);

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
                if (meta.Completeness.Complete) {
                    finalSliceBytes = bytes.ToArray();
                    break;
                }

                Assert.That(meta.Completeness.LimitReason, Is.EqualTo("slice-budget"));
                Assert.That(meta.Completeness.Class, Is.EqualTo(SceneCompletenessClass.Limited));
                Assert.That(meta.Completeness.DeferredCandidates, Is.Not.Null);
                Assert.That(meta.Completeness.DeferredCandidates!.Value, Is.LessThan(prevDeferred),
                    $"Slice {step + 1} must strictly reduce deferred candidates.");
                prevDeferred = meta.Completeness.DeferredCandidates.Value;
            }

            Assert.That(slices.Count, Is.EqualTo(5), "13 elements at SliceMaxElements=3 must complete in 5 slices (3+3+3+3+1).");
            var final = slices[^1];
            Assert.That(final.Completeness.Complete, Is.True);
            Assert.That(final.Completeness.DeferredCandidates, Is.EqualTo(0));
            Assert.That(final.Elements, Has.Count.EqualTo(13));
            Assert.That(totalNativeCalls, Is.EqualTo(13 * nativeCallsPerCube),
                "Across all 5 slices, every element must be tessellated natively exactly once.");

            // Single cold unbounded acquisition must produce byte-identical vertex output to the final resumed slice.
            var docKey = PeDocumentIdentity.KeyOf(doc).Value;
            SpaceAcquisitionStore.Closed(docKey);
            using var unboundedBytes = new MemoryStream();
            var unbounded = Scene.Write(doc, request with { SliceMaxElements = null }, unboundedBytes);
            Assert.That(unbounded.Completeness.Complete, Is.True);
            Assert.That(unbounded.Elements, Has.Count.EqualTo(13));
            Assert.That(finalSliceBytes, Is.EqualTo(unboundedBytes.ToArray()),
                "Final sliced scene bytes must equal a single unbounded acquisition.");
        } finally {
            var docKey = PeDocumentIdentity.KeyOf(doc).Value;
            SpaceAcquisitionStore.Closed(docKey);
            GeometryLedger.Closed(docKey);
            doc.Close(false);
        }
    }

    [Test]
    public void BoundedStraddlerAndInteriorAdvanceToCompletionInAreaFirstOrderAndMatchUnbounded(UIApplication uiApplication) {
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        var stagingRoot = Path.Combine(Path.GetTempPath(), "pe-w2-straddler-slice-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(stagingRoot);
        SpaceStaging.RootOverride = stagingRoot;
        try {
            DirectShape straddler;
            DirectShape farInterior;
            DirectShape nearInterior;
            using (var tx = new Transaction(doc, "Create straddler and interior elements")) {
                tx.Start();
                // Request bounds [40000..40010, -2..4, -2..4] has centre (40005, 1, 1).
                // Deliberately create in reverse distance order so ElementId order disagrees with area-first order:
                // 1) straddler (lowest ID): [39995..40003, 0..1, 0..1], crosses MinX = 40000, distSq = 4.
                straddler = Box(doc, 39995, 0, 0, 8, 1, 1);
                // 2) farInterior (middle ID): [40008..40009, 0..1, 0..1], inside bounds, distSq = 9.
                farInterior = Box(doc, 40008, 0, 0, 1, 1, 1);
                // 3) nearInterior (highest ID): [40004.5..40005.5, 0..1, 0..1], contains centre (40005, 1, 1), distSq = 0.
                nearInterior = Box(doc, 40004.5, 0, 0, 1, 1, 1);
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

            // Slice 1: area-first ordering picks nearInterior (distSq = 0), defers straddler + farInterior.
            using var slice1Bytes = new MemoryStream();
            var slice1 = Scene.Write(doc, request, slice1Bytes);
            var callsPerBox = slice1.Work.NativeGeometryCalls;
            Assert.That(callsPerBox, Is.GreaterThan(0));
            Assert.That(slice1.Completeness.Complete, Is.False);
            Assert.That(slice1.Completeness.LimitReason, Is.EqualTo("slice-budget"));
            Assert.That(slice1.Completeness.DeferredCandidates, Is.EqualTo(2));
            Assert.That(slice1.OmittedElements, Is.Zero);
            Assert.That(slice1.Work.SessionHits, Is.Zero);
            Assert.That(slice1.Elements.Select(e => e.Handle.ElementId), Is.EqualTo(new[] { nearInterior.Id.Value() }),
                "Bounds-only acquisition must prioritize requested-area centre first, not ElementId order.");

            // Slice 2: reuses nearInterior warm (zero native calls), acquires straddler whole (distSq = 4), defers farInterior.
            using var slice2Bytes = new MemoryStream();
            var slice2 = Scene.Write(doc, request, slice2Bytes);
            Assert.That(slice2.Completeness.Complete, Is.False);
            Assert.That(slice2.Completeness.LimitReason, Is.EqualTo("slice-budget"));
            Assert.That(slice2.Completeness.DeferredCandidates, Is.EqualTo(1));
            Assert.That(slice2.OmittedElements, Is.Zero);
            Assert.That(slice2.Work.SessionHits, Is.EqualTo(1), "Slice 2 must reuse nearInterior without re-exporting it.");
            Assert.That(slice2.Work.NativeGeometryCalls, Is.EqualTo(callsPerBox), "Slice 2 must read only straddler natively.");
            Assert.That(slice2.Elements.Select(e => e.Handle.ElementId),
                Is.EqualTo(new[] { nearInterior.Id.Value(), straddler.Id.Value() }));

            // Slice 3: reuses nearInterior + straddler warm, acquires farInterior (distSq = 9) to completion.
            using var slice3Bytes = new MemoryStream();
            using var staging = SpaceStaging.Begin();
            var slice3 = Scene.Write(doc, request, slice3Bytes, staging: staging);
            var receipt = staging.Complete();

            Assert.That(slice3.Completeness.Complete, Is.True);
            Assert.That(slice3.Completeness.LimitReason, Is.Null);
            Assert.That(slice3.Completeness.DeferredCandidates, Is.EqualTo(0));
            Assert.That(slice3.OmittedElements, Is.Zero);
            Assert.That(slice3.Work.SessionHits, Is.EqualTo(2),
                "Slice 3 must reuse both nearInterior and whole straddler from SpaceAcquisitionStore.");
            Assert.That(slice3.Work.NativeGeometryCalls, Is.EqualTo(callsPerBox), "Slice 3 must read only farInterior natively.");
            Assert.That(slice3.Elements.Select(e => e.Handle.ElementId),
                Is.EqualTo(new[] { nearInterior.Id.Value(), straddler.Id.Value(), farInterior.Id.Value() }));

            // Completed snapshot stages all 3 elements whole (including the straddler) for offline replay.
            Assert.That(receipt?.Snapshot, Is.Not.Null, "Completed bounds scene must stage snapshot.json.");
            var snapshot = JsonConvert.DeserializeObject<SpaceObservationSnapshot>(
                File.ReadAllText(Path.Combine(staging.Folder, "snapshot.json")), SpaceReplayProtocol.CreateJsonSettings())!;
            var hostElements = snapshot.Sources[0].Elements;
            foreach (var uid in new[] { nearInterior.UniqueId, straddler.UniqueId, farInterior.UniqueId }) {
                var elRef = hostElements.Single(e => e.SubjectUniqueId == uid);
                Assert.That(elRef.Outcome, Is.EqualTo(AcquisitionOutcome.Acquired));
                Assert.That(elRef.ChunkSha256, Is.Not.Null);
            }

            // Final sliced scene bytes must equal a single cold unbounded acquisition's bytes.
            var docKey = PeDocumentIdentity.KeyOf(doc).Value;
            SpaceAcquisitionStore.Closed(docKey);
            using var unboundedBytes = new MemoryStream();
            var unbounded = Scene.Write(doc, request with { SliceMaxElements = null }, unboundedBytes);
            Assert.That(unbounded.Completeness.Complete, Is.True);
            Assert.That(unbounded.Elements.Select(e => e.Handle.ElementId),
                Is.EqualTo(new[] { nearInterior.Id.Value(), straddler.Id.Value(), farInterior.Id.Value() }));
            Assert.That(slice3Bytes.ToArray(), Is.EqualTo(unboundedBytes.ToArray()),
                "Final resumed scene bytes must be byte-identical to a single unbounded acquisition.");
        } finally {
            SpaceStaging.RootOverride = null;
            if (Directory.Exists(stagingRoot)) Directory.Delete(stagingRoot, true);
            var docKey = PeDocumentIdentity.KeyOf(doc).Value;
            SpaceAcquisitionStore.Closed(docKey);
            GeometryLedger.Closed(docKey);
            doc.Close(false);
        }
    }

    [Test]
    public void TinyTimeBudgetDeclaresTerminalPartialInsteadOfStalling(UIApplication uiApplication) {
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        var stagingRoot = Path.Combine(Path.GetTempPath(), "pe-w2-open-tx-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(stagingRoot);
        SpaceStaging.RootOverride = stagingRoot;
        try {
            DirectShape focus;
            using (var tx = new Transaction(doc, "Create tiny-budget elements")) {
                tx.Start();
                focus = Box(doc, 50000, 0, 0, 1, 1, 1);
                for (var i = 1; i <= 4; i++) Box(doc, 50000 + i * 2, 0, 0, 1, 1, 1);
                tx.Commit();
            }

            // Inside an open transaction the document is modifiable, so partition.CanUseSession is false and nothing
            // enters session memory. Candidate 0 is read uncached and spends > 0.0001 ms with cachedInSession false;
            // candidate 1 then stops with terminal "slice-budget-exhausted": repeating could never advance.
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
            using var staging = SpaceStaging.Begin();
            var result = Scene.Write(doc, request, bytes, staging: staging);
            var receipt = staging.Complete();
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
            Assert.That(receipt?.Snapshot, Is.Null, "Uncommitted transaction must never stage a replayable snapshot.");
        } finally {
            SpaceStaging.RootOverride = null;
            if (Directory.Exists(stagingRoot)) Directory.Delete(stagingRoot, true);
            var docKey = PeDocumentIdentity.KeyOf(doc).Value;
            SpaceAcquisitionStore.Closed(docKey);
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

            // Warm focus + candidate 0 (SliceMaxElements: 2), leaving 3 uncached.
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

            // Warm hits spend nothing on the slice clock: each identical tight call replays its warm prefix,
            // reaches the first miss, caches it, and stops resumably until complete.
            var tight = request with { SliceMaxElements = null, SliceMaxMilliseconds = 0.0001 };
            var prevElements = 2;
            var prevDeferred = 3;
            SceneMetadata? result = null;
            for (var step = 0; step < 3; step++) {
                using var bytes = new MemoryStream();
                result = Scene.Write(doc, tight, bytes);
                Assert.That(result.Work.SessionHits, Is.EqualTo(prevElements),
                    $"Tight call {step + 1} replays all {prevElements} warm element(s) from SpaceAcquisitionStore.");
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
            SpaceAcquisitionStore.Closed(docKey);
            GeometryLedger.Closed(docKey);
            doc.Close(false);
        }
    }

    [Test]
    public void CancelMidAcquisitionLeavesStoreConsistentAndResumesWithoutReexport(UIApplication uiApplication) {
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        var stagingRoot = Path.Combine(Path.GetTempPath(), "pe-w2-cancel-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(stagingRoot);
        SpaceStaging.RootOverride = stagingRoot;
        try {
            DirectShape focus;
            using (var tx = new Transaction(doc, "Create cancel-resume cubes")) {
                tx.Start();
                focus = Box(doc, 70000, 0, 0, 1, 1, 1);
                for (var i = 1; i <= 5; i++) Box(doc, 70000 + i * 2, 0, 0, 1, 1, 1);
                tx.Commit();
            }

            var request = new SceneRequest(
                [focus.Id.Value()],
                ContextPaddingFt: 50,
                MaxTriangles: 100000,
                ContextRepresentation: SceneContextRepresentation.Meshes);

            // Deterministically cancel right after 2 elements have been recorded into SpaceAcquisitionStore.
            using var cts = new CancellationTokenSource();
            var recordedCount = 0;
            string cancelledFolder;
            using (var cancelledBytes = new MemoryStream())
            using (var cancelledStaging = SpaceStaging.Begin()) {
                cancelledFolder = cancelledStaging.Folder;
                Assert.Throws<OperationCanceledException>(() =>
                    Scene.Write(doc, request, cancelledBytes, cts.Token, cancelledStaging, onRecorded: _ => {
                        if (++recordedCount == 2) cts.Cancel();
                    }));
            }

            Assert.That(recordedCount, Is.EqualTo(2));
            Assert.That(Directory.Exists(cancelledFolder), Is.False,
                "Disposing an interrupted staging must leave no partial folder behind.");

            // Resume with a fresh token: the 2 completed pre-cancel elements hit warm, only the remaining 4 read natively.
            using var resumedBytes = new MemoryStream();
            var resumed = Scene.Write(doc, request, resumedBytes);
            Assert.That(resumed.Completeness.Complete, Is.True);
            Assert.That(resumed.Elements, Has.Count.EqualTo(6));
            Assert.That(resumed.Work.SessionHits, Is.EqualTo(2),
                "The 2 elements completed before cancel must remain intact in SpaceAcquisitionStore and not re-export.");
            Assert.That(resumed.Work.ContextGeometryCalls, Is.EqualTo(4),
                "Only the 4 elements not yet acquired before cancel may read native geometry.");

            // Final resumed bytes must equal a fresh unbounded acquisition from an empty store.
            var docKey = PeDocumentIdentity.KeyOf(doc).Value;
            SpaceAcquisitionStore.Closed(docKey);
            using var freshBytes = new MemoryStream();
            var fresh = Scene.Write(doc, request, freshBytes);
            Assert.That(fresh.Completeness.Complete, Is.True);
            Assert.That(resumedBytes.ToArray(), Is.EqualTo(freshBytes.ToArray()),
                "Resuming after mid-acquisition cancel must produce byte-identical output to a fresh acquisition.");
        } finally {
            SpaceStaging.RootOverride = null;
            if (Directory.Exists(stagingRoot)) Directory.Delete(stagingRoot, true);
            var docKey = PeDocumentIdentity.KeyOf(doc).Value;
            SpaceAcquisitionStore.Closed(docKey);
            GeometryLedger.Closed(docKey);
            doc.Close(false);
        }
    }

    [Test]
    public void ColdOverviewAbove64ElementsResumesWarmAcrossSlicesToCompletion(UIApplication uiApplication) {
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            DirectShape focus;
            using (var tx = new Transaction(doc, "Create >64 cold overview elements")) {
                tx.Start();
                focus = Box(doc, 80000, 0, 0, 1, 1, 1);
                for (var i = 1; i <= 75; i++) Box(doc, 80000 + i * 2, 0, 0, 1, 1, 1);
                tx.Commit();
            }

            var request = new SceneRequest(
                [focus.Id.Value()],
                ContextPaddingFt: 200,
                MaxTriangles: 100000,
                ContextRepresentation: SceneContextRepresentation.Overview,
                SliceMaxElements: 64);

            using var slice1Bytes = new MemoryStream();
            var slice1 = Scene.Write(doc, request, slice1Bytes);
            Assert.That(slice1.Completeness.Complete, Is.False);
            Assert.That(slice1.Completeness.LimitReason, Is.EqualTo("slice-budget"),
                "Cold Overview above 64 elements outside a transaction must stop resumably, never slice-budget-exhausted.");
            Assert.That(slice1.Completeness.DeferredCandidates, Is.EqualTo(11));
            Assert.That(slice1.Work.SessionHits, Is.Zero);

            using var slice2Bytes = new MemoryStream();
            var slice2 = Scene.Write(doc, request, slice2Bytes);
            Assert.That(slice2.Completeness.Complete, Is.True);
            Assert.That(slice2.Completeness.LimitReason, Is.Null);
            Assert.That(slice2.Completeness.DeferredCandidates, Is.EqualTo(0));
            Assert.That(slice2.Work.SessionHits, Is.EqualTo(64),
                "Slice 2 must replay the first 64 overview elements from SpaceAcquisitionStore without re-reading Revit.");
            Assert.That(slice2.Elements, Has.Count.EqualTo(76));
        } finally {
            var docKey = PeDocumentIdentity.KeyOf(doc).Value;
            SpaceAcquisitionStore.Closed(docKey);
            GeometryLedger.Closed(docKey);
            doc.Close(false);
        }
    }

    /// <summary>
    ///     One search per capture with one box per focus member, staging each omission once and resolving each box to only
    ///     the omissions that bear on it: each slice stop's deferrals as one placement-wide omission and one counted gap, never
    ///     an element row (Chadds SA 7 detailed wrote 35,377 of each, 39.46 MB), and every bounded omission on the member box
    ///     it lies in only (Chadds SA 7 overview, Cleremont SA 19 and Walden EX 37
    ///     detailed once repeated the whole list on every box, then each overlapping-box omission once per box).
    /// </summary>
    [Test]
    public void ManyMemberSlicesStageEachBoxWithOnlyTheOmissionsThatBearOnIt(UIApplication uiApplication) {
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        var stagingRoot = Path.Combine(Path.GetTempPath(), "pe-scope-omissions-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(stagingRoot);
        SpaceStaging.RootOverride = stagingRoot;
        try {
            var focus = new List<long>();
            using (var tx = new Transaction(doc, "Create three far-apart member clusters")) {
                tx.Start();
                for (var cluster = 0; cluster < 3; cluster++) {
                    var x0 = 90000 + cluster * 1000;
                    focus.Add(Box(doc, x0, 0, 0, 1, 1, 1).Id.Value());
                    for (var i = 0; i < 30; i++) Box(doc, x0 + 2 + i % 10 * 1.5, i / 10 * 2, 0, 1, 1, 1);
                }
                tx.Commit();
            }

            SpaceObservationSnapshot Staged(SceneRequest request, out SceneMetadata metadata) {
                using var bytes = new MemoryStream();
                using var staging = SpaceStaging.Begin();
                metadata = Scene.Write(doc, request, bytes, staging: staging);
                Assert.That(staging.Complete()?.Snapshot, Is.Not.Null);
                return JsonConvert.DeserializeObject<SpaceObservationSnapshot>(
                    File.ReadAllText(Path.Combine(staging.Folder, "snapshot.json")), SpaceReplayProtocol.CreateJsonSettings())!;
            }
            void EachBoundedOmissionOnExactlyItsBox(SpaceObservationSnapshot snapshot) {
                Assert.That(snapshot.Searches, Has.Count.EqualTo(1), "One capture stages one search.");
                var staged = snapshot.Searches[0].Omissions;
                Assert.That(staged, Has.Count.EqualTo(staged.Distinct().Count()), "The search stages each omission once.");
                var boxes = snapshot.SearchedBoxes();
                Assert.That(boxes, Has.Count.EqualTo(3));
                foreach (var sb in boxes)
                    Assert.That(sb.Omissions.Where(o => o.Box is not null).All(o => o.Box!.Value.Overlaps(sb.Box)), Is.True);
                var bounded = boxes.SelectMany(sb => sb.Omissions.Where(o => o.Box is not null)).ToList();
                Assert.That(bounded, Has.Count.EqualTo(bounded.Distinct().Count()), "Disjoint member boxes share no bounded omission.");
            }

            var overview = Staged(new SceneRequest(focus, ContextPaddingFt: 20, MaxTriangles: 100000,
                ContextRepresentation: SceneContextRepresentation.Overview, SliceMaxElements: 64), out var overviewRead);
            Assert.That(overviewRead.Completeness.Complete, Is.False);
            Assert.That(overviewRead.Completeness.DeferredCandidates, Is.EqualTo(26));
            EachBoundedOmissionOnExactlyItsBox(overview);
            foreach (var sb in overview.SearchedBoxes())
                Assert.That(sb.Omissions.Where(o => o.Reason == CoverageReason.Deferred), Is.EqualTo(new[] {
                    new Omission(new Pe.Shared.RevitData.Space.Placement(overview.Basis.HostDocumentKey, null), null, CoverageReason.Deferred)
                }), "The slice stop's 26 unbounded deferrals are one placement-wide omission on each box.");
            Assert.That(overview.Coverage.Where(g => g.Reason == CoverageReason.Deferred), Is.EqualTo(new[] {
                new CoverageGap(new Pe.Shared.RevitData.Space.Placement(overview.Basis.HostDocumentKey, null), null, CoverageReason.Deferred, 26)
            }), "The 26 deferrals are one counted, unbounded gap, never a gap each.");
            Assert.That(overview.Sources.SelectMany(s => s.Elements).Any(e => e.Outcome == AcquisitionOutcome.Deferred), Is.False,
                "A deferred context element is never an element row.");

            var detailed = Staged(new SceneRequest(focus, ContextPaddingFt: 20, MaxTriangles: 100000,
                ContextRepresentation: SceneContextRepresentation.Meshes, SliceMaxElements: 10), out var detailedRead);
            Assert.That(detailedRead.Completeness.Complete, Is.False);
            EachBoundedOmissionOnExactlyItsBox(detailed);
            var deferredGap = detailed.Coverage.Single(g => g.Reason == CoverageReason.Deferred);
            Assert.That(deferredGap is { SubjectUniqueId: null, Box: not null }, Is.True,
                "Detailed deferrals are one counted gap bounded by their union.");
            Assert.That(deferredGap.Count, Is.GreaterThanOrEqualTo(detailedRead.Completeness.DeferredCandidates!.Value).And.GreaterThan(0),
                "The gap counts every element the slice deferred.");
            Assert.That(detailed.SearchedBoxes().SelectMany(sb => sb.Omissions).Where(o => o.Reason == CoverageReason.Deferred)
                .All(o => o.SubjectUniqueId is null), Is.True, "Every deferral omission is placement-wide.");
            Assert.That(detailed.Sources.SelectMany(s => s.Elements).Any(e => e.Outcome == AcquisitionOutcome.Deferred), Is.False);
        } finally {
            SpaceStaging.RootOverride = null;
            if (Directory.Exists(stagingRoot)) Directory.Delete(stagingRoot, true);
            var docKey = PeDocumentIdentity.KeyOf(doc).Value;
            SpaceAcquisitionStore.Closed(docKey);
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
