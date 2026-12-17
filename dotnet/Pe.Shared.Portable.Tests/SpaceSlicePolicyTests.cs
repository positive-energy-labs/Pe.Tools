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
        var region = new SearchedRegion(
            "host-doc", OpenFence, 1, reach,
            new Resolved([SourceKind.Host], [], [PrimKind.Solid, PrimKind.Mesh], [], [], reach, [BoxCoverage.BoxCorners(reach)], "Meshes", true),
            [
                new Omission(HostPlacement, "el-2", CoverageReason.Deferred, new Aabb(4, 0, 0, 6, 2, 2)),
                new Omission(HostPlacement, "el-3", CoverageReason.Deferred, null),
                new Omission(HostPlacement, null, CoverageReason.Deferred, null)
            ],
            [hostObs]);

        var snapshot = new SpaceObservationSnapshot(
            1, "obs-slice-1", FixedObservedAt, SpaceReplayProtocol.DefaultRuleVersion, SpatialEvidence.HostInternalFt,
            region,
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
}
