using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Space;
using Pe.Space;

namespace Pe.Shared.Portable.Tests;

/// <summary>
///     Deterministic portable proofs for bounded scene-slice policy, dual clock charging rules,
///     single-store prefix retention (<see cref="SourceGeometryCache{TEntry}.ContainsAll" />),
///     and honest incomplete projection accounting in <see cref="SceneProjector" />.
/// </summary>
[TestFixture]
public sealed class SpaceSlicePolicyTests {
    private const long TicksPerSecond = 10_000_000;
    private static readonly Func<bool> AllRetained = () => true;
    private static readonly Placement HostPlacement = new("host-doc", null);
    private static readonly DocumentOpenFence OpenFence = new("inc-1", "open-1", 0);
    private static readonly DateTime FixedObservedAt = new(2026, 12, 17, 10, 0, 0, DateTimeKind.Utc);
    private static readonly double[] Identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

    private static long At(double milliseconds) => (long)(milliseconds * (TicksPerSecond / 1000.0));

    private static SourceContentScope Scope(string key, long revision = 1) =>
        new(new DocumentBasisRef(key, $"{key}:local", OpenFence, revision), "1");

    private static ObservationKey ObsKey(string docKey, string uniqueId) =>
        new(docKey, uniqueId, $"v-{uniqueId}", RepresentationKind.NativeMesh);

    [Test]
    public void TimeBudgetExhaustedWithZeroCachedProgressDeclaresTerminalExhausted() {
        var stop = SceneSlicePolicy.Evaluate(
            sliceMaxElements: 250,
            sliceMaxMilliseconds: 5.0,
            acquiredInSlice: 0,
            cachedInSlice: 0,
            uncachedWorkMilliseconds: 12.4,
            prefixRetained: AllRetained);

        Assert.That(stop, Is.EqualTo(SceneSliceStopKind.TerminalExhausted));
        Assert.That(SceneSlicePolicy.LimitReason(stop), Is.EqualTo("slice-budget-exhausted"));
    }

    [Test]
    public void ElementBudgetExhaustedWithZeroCachedProgressDeclaresTerminalExhausted() {
        var stop = SceneSlicePolicy.Evaluate(
            sliceMaxElements: 1,
            sliceMaxMilliseconds: null,
            acquiredInSlice: 1,
            cachedInSlice: 0,
            uncachedWorkMilliseconds: 0.5,
            prefixRetained: AllRetained);

        Assert.That(stop, Is.EqualTo(SceneSliceStopKind.TerminalExhausted));
        Assert.That(SceneSlicePolicy.LimitReason(stop), Is.EqualTo("slice-budget-exhausted"));
    }

    [Test]
    public void ElementBudgetWithCachedProgressReturnsResumableLimit() {
        var stop = SceneSlicePolicy.Evaluate(
            sliceMaxElements: 1,
            sliceMaxMilliseconds: 250.0,
            acquiredInSlice: 1,
            cachedInSlice: 1,
            uncachedWorkMilliseconds: 10.0,
            prefixRetained: AllRetained);

        Assert.That(stop, Is.EqualTo(SceneSliceStopKind.ResumableLimit));
        Assert.That(SceneSlicePolicy.LimitReason(stop), Is.EqualTo("slice-budget"));
    }

    [Test]
    public void TimeBudgetWithCachedProgressReturnsResumableLimit() {
        var stop = SceneSlicePolicy.Evaluate(
            sliceMaxElements: 250,
            sliceMaxMilliseconds: 50.0,
            acquiredInSlice: 2,
            cachedInSlice: 1,
            uncachedWorkMilliseconds: 55.0,
            prefixRetained: AllRetained);

        Assert.That(stop, Is.EqualTo(SceneSliceStopKind.ResumableLimit));
        Assert.That(SceneSlicePolicy.LimitReason(stop), Is.EqualTo("slice-budget"));
    }

    [Test]
    public void UnderBothLimitsContinues() {
        var stop = SceneSlicePolicy.Evaluate(
            sliceMaxElements: 3,
            sliceMaxMilliseconds: 250.0,
            acquiredInSlice: 2,
            cachedInSlice: 2,
            uncachedWorkMilliseconds: 100.0,
            prefixRetained: AllRetained);

        Assert.That(stop, Is.EqualTo(SceneSliceStopKind.Continue));
        Assert.That(SceneSlicePolicy.LimitReason(stop), Is.Null);
    }

    [Test]
    public void SetupAndWarmReplayNeverChargeSliceTimeWhileApiHoldMeasuresWholeCall() {
        var clock = new SceneSliceClock(sliceMaxElements: null, sliceMaxMilliseconds: 250.0, TicksPerSecond);

        // Call 1: 1,500 ms of fixed setup (levels/plan/focus) + cold focus miss (400 ms) never spends slice time.
        clock.BeginHold(At(0));
        clock.RecordMiss(At(400), cachedInSession: true); // focus miss before first context check
        Assert.That(clock.AcquiredInSlice, Is.EqualTo(1));
        Assert.That(clock.CachedInSlice, Is.EqualTo(1));
        Assert.That(clock.UncachedWorkMilliseconds, Is.EqualTo(0.0).Within(1e-9),
            "Focus misses before the context loop count elements, never slice milliseconds.");

        // First context check opens the slice clock; still 0 ms uncached context work -> Continue.
        Assert.That(clock.Evaluate(AllRetained), Is.EqualTo(SceneSliceStopKind.Continue));
        // 500 ms of warm session hits: warm hits never call RecordMiss.
        Assert.That(clock.Evaluate(AllRetained), Is.EqualTo(SceneSliceStopKind.Continue));
        // One uncached context element takes 260 ms -> crosses 250 ms slice budget.
        clock.RecordMiss(At(260), cachedInSession: true);
        Assert.That(clock.UncachedWorkMilliseconds, Is.EqualTo(260.0).Within(1e-9));
        Assert.That(clock.Evaluate(AllRetained), Is.EqualTo(SceneSliceStopKind.ResumableLimit));

        var hold1 = clock.EndHold(At(2660));
        Assert.That(hold1, Is.EqualTo(2660.0).Within(1e-9), "API hold measures the full Revit call, setup + warm replay included.");
        Assert.That(clock.EndHold(At(9999)), Is.Null, "EndHold is idempotent.");

        // Call 2: shorter hold; LongestHold keeps the max, CumulativeHold sums both.
        clock.BeginHold(At(3000));
        Assert.That(clock.AcquiredInSlice, Is.Zero);
        Assert.That(clock.UncachedWorkMilliseconds, Is.Zero);
        var hold2 = clock.EndHold(At(4740));
        Assert.That(hold2, Is.EqualTo(1740.0).Within(1e-9));
        Assert.That(clock.HoldCount, Is.EqualTo(2));
        Assert.That(clock.LongestHoldMilliseconds, Is.EqualTo(2660.0).Within(1e-9));
        Assert.That(clock.CumulativeHoldMilliseconds, Is.EqualTo(4400.0).Within(1e-9));
    }

    [Test]
    public void ColdFocusExceedingElementBudgetStopsAtFirstContextCandidateResumably() {
        var clock = new SceneSliceClock(sliceMaxElements: 2, sliceMaxMilliseconds: 250.0, TicksPerSecond);
        clock.BeginHold(At(0));
        clock.RecordMiss(At(50), cachedInSession: true);
        clock.RecordMiss(At(50), cachedInSession: true);

        Assert.That(clock.Evaluate(AllRetained), Is.EqualTo(SceneSliceStopKind.ResumableLimit),
            "Cold focus elements count toward sliceMaxElements so context yields cleanly.");
        Assert.That(clock.UncachedWorkMilliseconds, Is.Zero,
            "Focus work still does not spend sliceMaxMilliseconds.");
    }

    private static readonly (string UniqueId, int Triangles)[] HeavyCandidates = [
        ("A", 2_100_000),
        ("B", 2_100_000),
        ("C", 100_000)
    ];

    private static (string? Reason, int Deferred) RunBoundedAgainstStore(
        SourceGeometryCache<int> store,
        SourceContentScope scope,
        SceneSliceClock clock,
        IReadOnlyList<(string UniqueId, int Triangles)> candidates
    ) {
        clock.BeginHold(At(0));
        var prefix = new List<(SourceContentScope Scope, ObservationKey Key)>();
        try {
            for (var i = 0; i < candidates.Count; i++) {
                var stop = clock.Evaluate(() => store.ContainsAll(prefix));
                if (stop != SceneSliceStopKind.Continue) return (SceneSlicePolicy.LimitReason(stop), candidates.Count - i);
                var (uid, tris) = candidates[i];
                var key = ObsKey(scope.Basis.Key, uid);
                prefix.Add((scope, key));
                if (store.TryGet(scope, key, out _)) continue;
                clock.RecordMiss(At(1), cachedInSession: store.Put(scope, key, tris));
            }
            return (null, 0);
        } finally {
            clock.EndHold(At(1));
        }
    }

    private static List<(string? Reason, int Deferred)> RepeatWhileResumable(long capacity) {
        var scope = Scope("host-doc", revision: 1);
        var store = new SourceGeometryCache<int>(capacity, triangles => triangles);
        var clock = new SceneSliceClock(sliceMaxElements: 1, sliceMaxMilliseconds: null, TicksPerSecond);
        var history = new List<(string? Reason, int Deferred)>();
        do history.Add(RunBoundedAgainstStore(store, scope, clock, HeavyCandidates));
        while (history[^1].Reason == SceneSlicePolicy.ResumableLimitReason && history.Count < 6);
        return history;
    }

    [Test]
    public void SourceGeometryCacheEvictedPrefixDeclaresTerminalExhaustedInsteadOfOscillating() {
        var history = RepeatWhileResumable(capacity: 4_000_000);
        Assert.That(history, Is.EqualTo(new (string?, int)[] {
            ("slice-budget", 2),           // Call 1 caches A; prefix [A] retained.
            ("slice-budget-exhausted", 1)  // Call 2 hits A, caches B, LRU evicts A -> never promise a retry.
        }));
    }

    [Test]
    public void SourceGeometryCacheRetainedPrefixAdvancesStrictlyToCompletion() {
        var history = RepeatWhileResumable(capacity: 5_000_000);
        Assert.That(history, Is.EqualTo(new (string?, int)[] {
            ("slice-budget", 2),
            ("slice-budget", 1),
            (null, 0)
        }));
    }

    [Test]
    public void PrefixIsCheckedOnlyWhenAResumableStopWouldBePromised() {
        var asked = 0;
        Func<bool> evicted = () => { asked++; return false; };
        Assert.That(SceneSlicePolicy.Evaluate(1, null, 0, 0, 0, evicted), Is.EqualTo(SceneSliceStopKind.Continue));
        Assert.That(SceneSlicePolicy.Evaluate(1, null, 1, 0, 0, evicted), Is.EqualTo(SceneSliceStopKind.TerminalExhausted));
        Assert.That(asked, Is.Zero, "The O(prefix) check runs once per stop, never per candidate.");
        Assert.That(SceneSlicePolicy.Evaluate(1, null, 1, 1, 0, evicted), Is.EqualTo(SceneSliceStopKind.TerminalExhausted));
        Assert.That(asked, Is.EqualTo(1));
    }

    [Test]
    public void SceneProjectorReportsDeferredSliceHonestlyWithoutDoubleCountingOrInflatingOmitted() {
        var boxA = new Aabb(0, 0, 0, 2, 2, 2);
        var tris = SpaceGeometryTests.Box(new(0, 0, 0), new(2, 2, 2), 0);
        var row = new PrimRow(0, 101, "el-1", "Generic Models", PrimKind.Solid, boxA, tris.Length);
        var chunk = SpaceGeometryChunkCodec.Encode(
            ObsKey("host-doc", "el-1"), "Generic Models", [row], tris, GeometryCoordinatePrecision.Float32);
        Assert.That(SpaceGeometryChunkCodec.TryDecodeVerified(chunk.Bytes, chunk.Ref, out var decoded, out var err), Is.True, err);

        var reach = new Aabb(-2, -2, -2, 20, 10, 10);
        var hostObs = new SourceObservation(
            HostPlacement, "host-doc",
            new(RevisionKind.Observed, 1, "v1", null, OpenFence, new("host-doc", "local", OpenFence, 1)),
            Identity, SceneSourceState.Loaded, "1");
        var basis = new EvidenceBasis("host-doc", OpenFence, 1, [hostObs]);
        var searched = new SearchedBox(
            reach,
            SpaceDetail.Mesh,
            new SpaceCaptureRules([SourceKind.Host], [], [PrimKind.Solid, PrimKind.Mesh], [], [], true),
            [
                new Omission(HostPlacement, "el-2", CoverageReason.Deferred, new Aabb(4, 0, 0, 6, 2, 2)),
                new Omission(HostPlacement, "el-3", CoverageReason.Deferred, null),
                new Omission(HostPlacement, null, CoverageReason.Deferred, null)
            ]);

        var snapshot = new SpaceObservationSnapshot(
            1, "obs-slice-1", FixedObservedAt, SpaceReplayProtocol.DefaultRuleVersion, SpatialEvidence.HostInternalFt,
            basis,
            [searched],
            [
                new CoverageGap(HostPlacement, "el-2", CoverageReason.Deferred, 1),
                new CoverageGap(HostPlacement, "el-3", CoverageReason.Deferred, 1)
            ],
            [
                new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "host-doc", [
                    new PlacedElementRef(101, "el-1", chunk.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None, boxA, "Generic Models"),
                    new PlacedElementRef(102, "el-2", null, AcquisitionOutcome.Deferred, AcquisitionReason.Budget, new Aabb(4, 0, 0, 6, 2, 2), "Generic Models"),
                    new PlacedElementRef(103, "el-3", null, AcquisitionOutcome.Deferred, AcquisitionReason.Budget, null, "Generic Models")
                ])
            ],
            [chunk.Ref]);

        var decodedMap = new Dictionary<string, DecodedGeometryChunk>(StringComparer.OrdinalIgnoreCase) {
            [chunk.Ref.Sha256] = decoded!
        };
        var replayReq = new SceneReplayRequest([], 5, SceneContextRepresentation.Meshes, MaxTriangles: 100_000, Bounds: reach);

        // Live path: Scene.Write passes exact DeferredCandidates = 2 and AcquisitionLimitReason = "slice-budget".
        using var liveVerts = new MemoryStream();
        var liveCtx = new SceneLiveProjectionContext(
            RequestedElementIds: [],
            DeferredCandidates: 2,
            AcquisitionLimitedElements: 0,
            AcquisitionLimitReason: SceneSlicePolicy.ResumableLimitReason);
        var liveRes = SceneProjector.Project(snapshot, decodedMap, replayReq, liveVerts, live: liveCtx);

        Assert.That(liveRes.Metadata.Elements, Has.Count.EqualTo(1));
        Assert.That(liveRes.Metadata.OmittedElements, Is.Zero, "Deferred slice candidates must not be miscounted as omitted.");
        Assert.That(liveRes.Metadata.Completeness.Complete, Is.False);
        Assert.That(liveRes.Metadata.Completeness.Class, Is.EqualTo(SceneCompletenessClass.Limited));
        Assert.That(liveRes.Metadata.Completeness.LimitReason, Is.EqualTo("slice-budget"));
        Assert.That(liveRes.Metadata.Completeness.DeferredCandidates, Is.EqualTo(2),
            "Live projection must not double-count snapshot Deferred elements on top of live DeferredCandidates.");
        Assert.That(liveRes.Metadata.Evidence.Coverage.Any(g => g.Reason == CoverageReason.Deferred), Is.True);
        Assert.That(liveRes.Truncated, Is.True);

        // Offline path (live == null): counts both snapshot Deferred elements (with or without hostBox) honestly.
        using var offlineVerts = new MemoryStream();
        var offlineRes = SceneProjector.Project(snapshot, decodedMap, replayReq, offlineVerts, live: null);

        Assert.That(offlineRes.Metadata.Elements, Has.Count.EqualTo(1));
        Assert.That(offlineRes.Metadata.OmittedElements, Is.Zero);
        Assert.That(offlineRes.Metadata.Completeness.Complete, Is.False);
        Assert.That(offlineRes.Metadata.Completeness.DeferredCandidates, Is.EqualTo(2));
        Assert.That(offlineRes.Metadata.Completeness.LimitReason, Is.EqualTo("acquisition-budget"));
        Assert.That(offlineRes.Truncated, Is.True);
    }

    [Test]
    public void SceneProjector_LiveProjection_CarriesNativeGeometryCostAndReusedWithoutSecondDerivation() {
        var box = new Aabb(0, 0, 0, 2, 2, 2);
        var reach = new Aabb(-1, -1, -1, 5, 5, 5);
        var key = new ObservationKey("host-doc", "el-1", "v1", RepresentationKind.NativeMesh);
        var chunk = SpaceGeometryChunkCodec.Encode(
            key,
            "Generic Models",
            [new PrimRow(0, 101, "el-1", "Generic Models", PrimKind.Solid, box, 1)],
            [new Triangle3(new Vec3(0, 0, 0), new Vec3(2, 0, 0), new Vec3(0, 2, 0))],
            GeometryCoordinatePrecision.Float32);
        Assert.That(SpaceGeometryChunkCodec.TryDecodeVerified(chunk.Bytes, chunk.Ref, out var decoded, out _), Is.True);

        var hostObs = new SourceObservation(
            HostPlacement, "host-doc",
            new(RevisionKind.Observed, 1, "v1", null, OpenFence, new("host-doc", "local", OpenFence, 1)),
            Identity, SceneSourceState.Loaded, "1");
        var basis = new EvidenceBasis("host-doc", OpenFence, 1, [hostObs]);
        var searched = new SearchedBox(
            reach,
            SpaceDetail.Mesh,
            new SpaceCaptureRules([SourceKind.Host], [], [PrimKind.Solid, PrimKind.Mesh], [], [], true),
            []);
        var snapshot = new SpaceObservationSnapshot(
            1, "obs-cost-1", FixedObservedAt, SpaceReplayProtocol.DefaultRuleVersion, SpatialEvidence.HostInternalFt,
            basis,
            [searched],
            [],
            [
                new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "host-doc", [
                    new PlacedElementRef(101, "el-1", chunk.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None, box, "Generic Models")
                ])
            ],
            [chunk.Ref]);
        var decodedMap = new Dictionary<string, DecodedGeometryChunk>(StringComparer.OrdinalIgnoreCase) {
            [chunk.Ref.Sha256] = decoded!
        };
        var replayReq = new SceneReplayRequest([], 5, SceneContextRepresentation.Meshes, MaxTriangles: 100_000, Bounds: reach);

        var coldCost = new GeometryCost(2, 2, [new GeometrySourceCost("Host", null, 2, 0, 2)], NewlyTessellatedCount: 2, CumulativeTessellatedCount: 2);
        using (var coldVerts = new MemoryStream()) {
            var cold = SceneProjector.Project(snapshot, decodedMap, replayReq, coldVerts, live: new SceneLiveProjectionContext(
                GeometryCost: coldCost,
                Reused: false));
            Assert.That(cold.Metadata.Evidence.GeometryCost, Is.EqualTo(coldCost));
            Assert.That(cold.Metadata.Evidence.Reused, Is.False);
        }

        var warmCost = new GeometryCost(2, 2, [new GeometrySourceCost("Host", null, 2, 0, 2)], NewlyTessellatedCount: 0, CumulativeTessellatedCount: 2);
        using (var warmVerts = new MemoryStream()) {
            var warm = SceneProjector.Project(snapshot, decodedMap, replayReq, warmVerts, live: new SceneLiveProjectionContext(
                GeometryCost: warmCost,
                Reused: true));
            Assert.That(warm.Metadata.Evidence.GeometryCost, Is.EqualTo(warmCost));
            Assert.That(warm.Metadata.Evidence.Reused, Is.True);
        }

        using (var offlineVerts = new MemoryStream()) {
            var offline = SceneProjector.Project(snapshot, decodedMap, replayReq, offlineVerts, live: null);
            Assert.That(offline.Metadata.Evidence.GeometryCost, Is.Null);
            Assert.That(offline.Metadata.Evidence.Reused, Is.False);
        }
    }

    [Test]
    public void SpaceDetail_NativeSceneAndReplayAskedRulesAgreeAcrossEveryContextRepresentation() {
        var box = new Aabb(0, 0, 0, 2, 2, 2);
        var reach = new Aabb(-1, -1, -1, 5, 5, 5);
        var key = new ObservationKey("host-doc", "el-1", "v1", RepresentationKind.NativeMesh);
        var chunk = SpaceGeometryChunkCodec.Encode(
            key,
            "Generic Models",
            [new PrimRow(0, 101, "el-1", "Generic Models", PrimKind.Solid, box, 1)],
            [new Triangle3(new Vec3(0, 0, 0), new Vec3(2, 0, 0), new Vec3(0, 2, 0))],
            GeometryCoordinatePrecision.Float32);
        Assert.That(SpaceGeometryChunkCodec.TryDecodeVerified(chunk.Bytes, chunk.Ref, out var decoded, out _), Is.True);
        var decodedMap = new Dictionary<string, DecodedGeometryChunk>(StringComparer.OrdinalIgnoreCase) {
            [chunk.Ref.Sha256] = decoded!
        };
        var rawChunks = new Dictionary<string, byte[]>(StringComparer.OrdinalIgnoreCase) {
            [chunk.Ref.Sha256] = chunk.Bytes
        };
        var hostObs = new SourceObservation(
            HostPlacement, "host-doc",
            new(RevisionKind.Observed, 1, "v1", null, OpenFence, new("host-doc", "local", OpenFence, 1)),
            Identity, SceneSourceState.Loaded, "1");
        var focus = new SubjectExclusion("host-doc", HostPlacement, "el-1");

        foreach (var context in Enum.GetValues<SceneContextRepresentation>()) {
            var expectedDetail = context == SceneContextRepresentation.Overview ? SpaceDetail.Outline : SpaceDetail.Mesh;
            var basis = new EvidenceBasis("host-doc", OpenFence, 1, [hostObs]);
            // "No context" is SearchedBoxes: [], not a 4th Detail enum value.
            IReadOnlyList<SearchedBox> searchedBoxes = context == SceneContextRepresentation.None
                ? []
                : [new SearchedBox(reach, expectedDetail,
                    new SpaceCaptureRules([SourceKind.Host], [], [PrimKind.Solid, PrimKind.Mesh], [], [], context != SceneContextRepresentation.Overview),
                    [])];
            var snapshot = new SpaceObservationSnapshot(
                1, $"obs-rep-{context}", FixedObservedAt, SpaceReplayProtocol.DefaultRuleVersion, SpatialEvidence.HostInternalFt,
                basis,
                searchedBoxes,
                [],
                [
                    new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "host-doc", [
                        new PlacedElementRef(101, "el-1", chunk.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None, box, "Generic Models")
                    ])
                ],
                [chunk.Ref]);

            using var verts = new MemoryStream();
            var sceneReq = new SceneReplayRequest([focus], 5, context, MaxTriangles: 100_000, Bounds: context == SceneContextRepresentation.None ? null : reach);
            var projected = SceneProjector.Project(snapshot, decodedMap, sceneReq, verts);
            Assert.That(projected.Metadata.Evidence.Resolved.Detail, Is.EqualTo(expectedDetail),
                $"SceneProjector must stamp ordered SpaceDetail for {context}.");

            var censusReq = new SpaceReplayRequest(
                SpaceReplayProtocol.SchemaVersion,
                snapshot,
                new SpaceReplayQuestion(SpaceReplayQuestionKind.Census, Census: new CensusRequest([-0.5, -0.5, -0.5, 4, 4, 4])));
            var replay = SpaceReplay.Execute(censusReq, rawChunks);

            if (context == SceneContextRepresentation.Meshes) {
                Assert.That(replay.Status, Is.EqualTo(SpaceReplayStatus.Answered),
                    "A live Meshes capture must satisfy replay BuildAskedRules without BroaderRules.");
                Assert.That(replay.Census!.Evidence.Resolved.Detail, Is.EqualTo(SpaceDetail.Mesh));
            } else if (context == SceneContextRepresentation.Overview) {
                Assert.That(replay.Status, Is.EqualTo(SpaceReplayStatus.Gap),
                    "Outline capture must not certify exact mesh replay queries.");
                Assert.That(replay.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.BroaderRules));
            } else {
                Assert.That(replay.Status, Is.EqualTo(SpaceReplayStatus.Gap),
                    "Focus-only capture (zero searched boxes) must never certify surrounding space.");
                Assert.That(replay.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.OutsideReach));
            }
        }
    }

    [Test]
    public void SceneProjector_CompoundSolidRemoteBody_DoesNotConsumeBudgetOrEmitWhileSingleEnclosingSolidStays() {
        static Triangle3[] BoxTris(double x, double y, double z, double size) {
            var x1 = x + size;
            var y1 = y + size;
            var z1 = z + size;
            var p000 = new Vec3(x, y, z);
            var p100 = new Vec3(x1, y, z);
            var p110 = new Vec3(x1, y1, z);
            var p010 = new Vec3(x, y1, z);
            var p001 = new Vec3(x, y, z1);
            var p101 = new Vec3(x1, y, z1);
            var p111 = new Vec3(x1, y1, z1);
            var p011 = new Vec3(x, y1, z1);
            return [
                new(p000, p110, p100), new(p000, p010, p110),
                new(p001, p101, p111), new(p001, p111, p011),
                new(p000, p100, p101), new(p000, p101, p001),
                new(p010, p111, p110), new(p010, p011, p111),
                new(p000, p001, p011), new(p000, p011, p010),
                new(p100, p110, p111), new(p100, p111, p101),
            ];
        }

        var focusTris = BoxTris(0, 0, 0, 1);
        var focusBox = new Aabb(0, 0, 0, 1, 1, 1);
        var nearBodyTris = BoxTris(-1, -1, -1, 3);
        var remoteBodyTris = BoxTris(50, 0, 0, 1);
        var compoundTris = nearBodyTris.Concat(remoteBodyTris).ToArray();
        var compoundBox = new Aabb(-1, -1, -1, 51, 2, 2);
        var interiorTris = BoxTris(3, 0, 0, 1);
        var interiorBox = new Aabb(3, 0, 0, 4, 1, 1);
        var enclosingTris = BoxTris(-20, -20, -20, 40);
        var enclosingBox = new Aabb(-20, -20, -20, 20, 20, 20);
        var straddleTris = BoxTris(-50, -50, -50, 1).Concat(BoxTris(50, 50, 50, 1)).ToArray();
        var straddleBox = new Aabb(-50, -50, -50, 51, 51, 51);

        var crop = focusBox.Expand(5.0);
        var focusIndex = new SceneFocusIndex([focusBox]);
        var runIndex = new SceneFocusIndex([]);
        var proximity = Bvh<Triangle3>.Build(focusTris);

        var compoundRow = new PrimRow(0, 2, "compound", "Generic Models", PrimKind.Solid, compoundBox, compoundTris.Length);
        var enclosingRow = new PrimRow(0, 4, "enclosing", "Generic Models", PrimKind.Solid, enclosingBox, enclosingTris.Length);
        var straddleRow = new PrimRow(0, 5, "straddle", "Generic Models", PrimKind.Solid, straddleBox, straddleTris.Length);

        // 1. Live budget charging: only the 12 in-reach triangles of the compound element count.
        var compoundSurviving = SceneProjector.CountSurvivingTriangles(
            [compoundRow], compoundTris, crop, proximity, focusIndex, runIndex, hasRuns: false, padding: 5.0);
        Assert.That(compoundSurviving, Is.EqualTo(12),
            "Remote disjoint body of a compound solid must not inherit containment or charge the triangle budget.");

        // 2. Single large enclosing solid (every face 19+ ft away) still survives containment.
        var enclosingSurviving = SceneProjector.CountSurvivingTriangles(
            [enclosingRow], enclosingTris, crop, proximity, focusIndex, runIndex, hasRuns: false, padding: 5.0);
        Assert.That(enclosingSurviving, Is.EqualTo(12),
            "A single connected solid enclosing focus must still survive even when its faces lie past padding.");

        // 3. Two remote disjoint solids whose union AABB straddles focus must not falsely inherit containment.
        var straddleSurviving = SceneProjector.CountSurvivingTriangles(
            [straddleRow], straddleTris, crop, proximity, focusIndex, runIndex, hasRuns: false, padding: 5.0);
        Assert.That(straddleSurviving, Is.Zero,
            "Disjoint remote bodies whose union box encloses focus must not inherit containment.");

        // 4. End-to-end projection matching SpaceHostContextCacheProofTests (MaxTriangles: 36).
        EncodedGeometryChunk Encode(long id, string uid, Aabb box, Triangle3[] tris) =>
            SpaceGeometryChunkCodec.Encode(
                new ObservationKey("host-doc", uid, "v1", RepresentationKind.NativeMesh),
                "Generic Models",
                [new PrimRow(0, id, uid, "Generic Models", PrimKind.Solid, box, tris.Length)],
                tris,
                GeometryCoordinatePrecision.Float32);

        var focusChunk = Encode(1, "focus", focusBox, focusTris);
        var compoundChunk = Encode(2, "compound", compoundBox, compoundTris);
        var interiorChunk = Encode(3, "interior", interiorBox, interiorTris);
        var straddleChunk = Encode(5, "straddle", straddleBox, straddleTris);

        var decodedMap = new Dictionary<string, DecodedGeometryChunk>(StringComparer.OrdinalIgnoreCase);
        foreach (var ch in new[] { focusChunk, compoundChunk, interiorChunk, straddleChunk }) {
            Assert.That(SpaceGeometryChunkCodec.TryDecodeVerified(ch.Bytes, ch.Ref, out var dec, out _), Is.True);
            decodedMap[ch.Ref.Sha256] = dec!;
        }

        var hostObs = new SourceObservation(
            HostPlacement, "host-doc",
            new(RevisionKind.Observed, 1, "v1", null, OpenFence, new("host-doc", "local", OpenFence, 1)),
            Identity, SceneSourceState.Loaded, "1");
        var basis = new EvidenceBasis("host-doc", OpenFence, 1, [hostObs]);
        var searched = new SearchedBox(
            crop,
            SpaceDetail.Mesh,
            new SpaceCaptureRules([SourceKind.Host], [], [PrimKind.Solid, PrimKind.Mesh], [], [], true),
            []);
        var snapshot = new SpaceObservationSnapshot(
            1, "obs-compound-budget", FixedObservedAt, SpaceReplayProtocol.DefaultRuleVersion, SpatialEvidence.HostInternalFt,
            basis,
            [searched],
            [],
            [
                new PlacedSourceSnapshot(0, SourceKind.Host, HostPlacement, "host-doc", [
                    new PlacedElementRef(1, "focus", focusChunk.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None, focusBox, "Generic Models"),
                    new PlacedElementRef(2, "compound", compoundChunk.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None, compoundBox, "Generic Models"),
                    new PlacedElementRef(3, "interior", interiorChunk.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None, interiorBox, "Generic Models"),
                    new PlacedElementRef(5, "straddle", straddleChunk.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None, straddleBox, "Generic Models"),
                ])
            ],
            [focusChunk.Ref, compoundChunk.Ref, interiorChunk.Ref, straddleChunk.Ref]);

        var req = new SceneReplayRequest(
            [new SubjectExclusion("host-doc", HostPlacement, "focus")],
            4,
            SceneContextRepresentation.Meshes,
            MaxTriangles: 36);
        using var verts = new MemoryStream();
        var projected = SceneProjector.Project(snapshot, decodedMap, req, verts);

        Assert.That(projected.Metadata.Elements.Count, Is.EqualTo(3));
        Assert.That(projected.Metadata.OmittedElements, Is.Zero);
        Assert.That(projected.Metadata.Triangles, Is.EqualTo(36));
        var compoundEl = projected.Metadata.Elements.Single(e => e.Handle.ElementId == 2);
        Assert.That(compoundEl.VertexCount, Is.EqualTo(36));
        Assert.That(compoundEl.Bounds, Is.EqualTo(new Aabb(-1, -1, -1, 2, 2, 2)));
        Assert.That(projected.Metadata.Elements.Any(e => e.Handle.ElementId == 5), Is.False);
    }
}
