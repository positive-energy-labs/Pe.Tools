using Pe.Space;

namespace Pe.Shared.Portable.Tests;

/// <summary>
///     Deterministic proofs for Astra B8 bounded scene-slice progress invariants:
///     every <c>slice-budget</c> return requires >= 1 newly cached element AND the whole processed prefix still retained,
///     so repeating the identical request replays that prefix as warm hits and strictly advances; zero durable progress
///     or an evicted prefix declares terminal <c>slice-budget-exhausted</c>.
/// </summary>
public sealed class SpaceSlicePolicyTests {
    private static readonly Func<bool> AllRetained = () => true;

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
        // Overview mode, open transactions (!CanUseSession), or failed-only captures cannot be skipped via session hits.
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
    public void RepeatedIdenticalBoundedCallsStrictlyConvergeOrTerminate() {
        // Models a 2-element scene (index 0 = cropped straddler, index 1 = interior) with SliceMaxElements = 1.
        // With cropped straddlers cached in SessionAcquisition (picture-only cache), repeated identical calls
        // advance strictly to completion in 2 slices.
        var cached = new HashSet<int>();
        var totalElements = 2;
        var slices = 0;
        var deferredHistory = new List<int>();

        while (true) {
            slices++;
            Assert.That(slices, Is.LessThanOrEqualTo(totalElements + 1), "Bounded loop must converge without stalling.");
            var acquired = 0;
            var cachedInSlice = 0;
            var deferred = 0;
            string? limitReason = null;

            for (var i = 0; i < totalElements; i++) {
                var stop = SceneSlicePolicy.Evaluate(
                    sliceMaxElements: 1,
                    sliceMaxMilliseconds: null,
                    acquiredInSlice: acquired,
                    cachedInSlice: cachedInSlice,
                    uncachedWorkMilliseconds: 1.0,
            prefixRetained: AllRetained);
                if (stop != SceneSliceStopKind.Continue) {
                    deferred = totalElements - i;
                    limitReason = SceneSlicePolicy.LimitReason(stop);
                    break;
                }
                if (cached.Contains(i)) continue;
                cached.Add(i);
                acquired++;
                cachedInSlice++;
            }

            deferredHistory.Add(deferred);
            if (limitReason is null) break;
            Assert.That(limitReason, Is.EqualTo("slice-budget"));
        }

        Assert.That(slices, Is.EqualTo(2));
        Assert.That(deferredHistory, Is.EqualTo(new[] { 1, 0 }));
        Assert.That(cached, Has.Count.EqualTo(2));
    }

    // SceneSliceClock: the slice clock sums uncached misses recorded inside the context loop; the API hold spans the whole call.
    private const long TicksPerSecond = 10_000_000;
    private static long At(double milliseconds) => (long)Math.Round(milliseconds * TicksPerSecond / 1000.0);

    [Test]
    public void FixedSetupBeforeContextLoopNeverSpendsSliceBudgetButCountsInApiHold() {
        // Chadds R25 j6-acq-eaccb3be4 Slice 2: 1,571 ms warm setup, 250 ms / 250 element slice, 0 cached on entry.
        var clock = new SceneSliceClock(sliceMaxElements: 250, sliceMaxMilliseconds: 250.0, TicksPerSecond);
        clock.BeginHold(At(0));

        Assert.That(clock.Evaluate(AllRetained), Is.EqualTo(SceneSliceStopKind.Continue),
            "Setup time before the context loop must not pre-expire sliceMaxMilliseconds.");
        for (var i = 0; i < 40; i++) clock.RecordMiss(At(249.0 / 40), cachedInSession: true);
        Assert.That(clock.Evaluate(AllRetained), Is.EqualTo(SceneSliceStopKind.Continue));
        clock.RecordMiss(At(1), cachedInSession: true);
        Assert.That(clock.Evaluate(AllRetained), Is.EqualTo(SceneSliceStopKind.ResumableLimit),
            "250 ms of uncached context work with cached progress stops resumably.");

        Assert.That(clock.EndHold(At(1900)), Is.EqualTo(1900.0).Within(1e-9),
            "The API hold measures the full call, fixed setup included.");
        Assert.That(clock.LongestHoldMilliseconds, Is.EqualTo(1900.0).Within(1e-9));
        Assert.That(clock.CumulativeHoldMilliseconds, Is.EqualTo(1900.0).Within(1e-9));
    }

    [Test]
    public void WarmReplayNeverSpendsSliceBudgetButCountsInApiHold() {
        // Chadds R25 j6-acq-3cd408229: ~950-1,016 warm hits replayed over ~400-500 ms before the first miss starved
        // every later slice into slice-budget-exhausted. Warm hits record nothing; only misses spend the slice.
        var clock = new SceneSliceClock(sliceMaxElements: 800, sliceMaxMilliseconds: 500.0, TicksPerSecond);
        clock.BeginHold(At(0));
        Assert.That(clock.Evaluate(AllRetained), Is.EqualTo(SceneSliceStopKind.Continue));

        // 1,000 warm session hits from t=0 to t=520 ms: each is checked, none records a miss.
        for (var hit = 0; hit < 1000; hit++)
            Assert.That(clock.Evaluate(AllRetained), Is.EqualTo(SceneSliceStopKind.Continue),
                $"Warm hit {hit} must not exhaust the uncached slice budget.");
        Assert.That(clock.UncachedWorkMilliseconds, Is.Zero);

        // Then uncached misses, 2 ms each, are acquired until their own work spends the 500 ms budget.
        var acquired = 0;
        SceneSliceStopKind stop;
        while ((stop = clock.Evaluate(AllRetained)) == SceneSliceStopKind.Continue) {
            clock.RecordMiss(At(2), cachedInSession: true);
            acquired++;
        }
        Assert.That(acquired, Is.EqualTo(250), "The whole uncached budget is spent on new acquisitions.");
        Assert.That(stop, Is.EqualTo(SceneSliceStopKind.ResumableLimit));
        Assert.That(SceneSlicePolicy.LimitReason(stop), Is.EqualTo("slice-budget"));

        Assert.That(clock.EndHold(At(520 + 500 + 30)), Is.EqualTo(1050.0).Within(1e-9),
            "The API hold still honestly includes the 520 ms of warm replay.");
        Assert.That(clock.LongestHoldMilliseconds, Is.EqualTo(1050.0).Within(1e-9));
    }

    [Test]
    public void UncachedWorkWithZeroCachedProgressStillDeclaresTerminalExhausted() {
        // Inside an open transaction (CanUseSession == false), overview, or an uncacheable element: the miss spends the
        // budget without caching anything, so repeating the identical request cannot advance.
        var clock = new SceneSliceClock(sliceMaxElements: null, sliceMaxMilliseconds: 0.0001, TicksPerSecond);
        clock.BeginHold(At(0));

        Assert.That(clock.Evaluate(AllRetained), Is.EqualTo(SceneSliceStopKind.Continue),
            "Candidate 0 is always reached: no uncached work has been spent yet.");
        clock.RecordMiss(At(0.02), cachedInSession: false);
        var stop = clock.Evaluate(AllRetained);
        Assert.That(stop, Is.EqualTo(SceneSliceStopKind.TerminalExhausted));
        Assert.That(SceneSlicePolicy.LimitReason(stop), Is.EqualTo("slice-budget-exhausted"));
    }

    [Test]
    public void ColdFocusOverElementBudgetStopsAtFirstContextCheckAndNextHoldStartsFresh() {
        // Chadds R25 j6-acq-eaccb3be4 Slice 1: 283 newly cached focus elements over a 250 element slice.
        var clock = new SceneSliceClock(sliceMaxElements: 250, sliceMaxMilliseconds: 250.0, TicksPerSecond);
        clock.BeginHold(At(0));
        for (var i = 0; i < 283; i++) clock.RecordMiss(At(20), cachedInSession: true);
        Assert.That(clock.UncachedWorkMilliseconds, Is.Zero, "Focus misses precede the context loop and spend no slice time.");
        Assert.That(clock.Evaluate(AllRetained), Is.EqualTo(SceneSliceStopKind.ResumableLimit),
            "Element accounting spans the whole hold, focus included.");
        Assert.That(clock.EndHold(At(6200)), Is.EqualTo(6200.0).Within(1e-9));
        Assert.That(clock.EndHold(At(9999)), Is.Null, "Ending a hold twice records it once.");

        clock.BeginHold(At(10_000));
        Assert.That(clock.AcquiredInSlice, Is.Zero);
        Assert.That(clock.Evaluate(AllRetained), Is.EqualTo(SceneSliceStopKind.Continue),
            "Each hold restarts the slice clock at its own context loop.");
        clock.RecordMiss(At(300), cachedInSession: true);
        Assert.That(clock.Evaluate(AllRetained), Is.EqualTo(SceneSliceStopKind.ResumableLimit));
        clock.BeginHold(At(10_400));
        Assert.That(clock.UncachedWorkMilliseconds, Is.Zero, "A new hold resets the uncached work clock.");
        Assert.That(clock.EndHold(At(10_000 + 1600)), Is.EqualTo(1200.0).Within(1e-9));
        Assert.That(clock.HoldCount, Is.EqualTo(3));
        Assert.That(clock.LongestHoldMilliseconds, Is.EqualTo(6200.0).Within(1e-9));
        Assert.That(clock.CumulativeHoldMilliseconds, Is.EqualTo(7400.0).Within(1e-9));
    }

    // Astra B8 (cutover-recheck-astra.md:26-30) against the REAL session LRU: MaxTriangles 3M, SliceMaxElements 1, and
    // ordered candidates A and B (2.1M-triangle straddlers, each under the 4M cropped cap alone, 4.2M together) then C.
    private static readonly (string Key, int Triangles)[] Straddlers = [("A", 2_100_000), ("B", 2_100_000), ("C", 100_000)];

    /// <summary>One bounded scene call as Scene.Write runs its context loop: every candidate starts at 0, each check passes
    ///     the processed prefix (focus plus candidates so far), a hit replays free, a miss is put in the cache.</summary>
    private static (string? Reason, int Deferred) BoundedCall(
        BoundedTriangleCache<string, int> cache,
        SceneSliceClock clock,
        IReadOnlyList<(string Key, int Triangles)> candidates
    ) {
        clock.BeginHold(At(0));
        var prefix = new List<string>();
        try {
            for (var i = 0; i < candidates.Count; i++) {
                var stop = clock.Evaluate(() => cache.ContainsAll(prefix));
                if (stop != SceneSliceStopKind.Continue) return (SceneSlicePolicy.LimitReason(stop), candidates.Count - i);
                var (key, triangles) = candidates[i];
                prefix.Add(key);
                if (cache.TryGet(key, out _)) continue;
                clock.RecordMiss(At(1), cachedInSession: cache.Put(key, triangles));
            }
            return (null, 0);
        } finally {
            clock.EndHold(At(1));
        }
    }

    /// <summary>Repeats the identical call while it promises <c>slice-budget</c>, capped so an oscillation fails instead of hanging.</summary>
    private static List<(string? Reason, int Deferred)> RepeatWhileResumable(long capacity) {
        var cache = new BoundedTriangleCache<string, int>(capacity, triangles => triangles);
        var clock = new SceneSliceClock(sliceMaxElements: 1, sliceMaxMilliseconds: null, TicksPerSecond);
        var history = new List<(string? Reason, int Deferred)>();
        do history.Add(BoundedCall(cache, clock, Straddlers));
        while (history[^1].Reason == SceneSlicePolicy.ResumableLimitReason && history.Count < 6);
        return history;
    }

    [Test]
    public void PutReportsOnlyTheNewestKeySoAnEarlierEvictionNeedsContainsAll() {
        var cache = new BoundedTriangleCache<string, int>(4_000_000, triangles => triangles);
        Assert.That(cache.Put("A", 2_100_000), Is.True);
        Assert.That(cache.TryGet("A", out _), Is.True, "Call 2 replays A as a warm hit (now most recently used).");
        Assert.That(cache.Put("B", 2_100_000), Is.True, "B itself survives its own insertion ...");
        Assert.That(cache.Contains("A"), Is.False, "... because the cap evicted A, the least recently used entry.");
        Assert.That(cache.ContainsAll(["A", "B"]), Is.False);
        Assert.That(cache.RetainedTriangles, Is.EqualTo(2_100_000));
        Assert.That(cache.Put("D", 4_000_001), Is.False, "An entry larger than the cap never survives.");
        Assert.That(cache.Count, Is.Zero);
        Assert.That(cache.RetainedTriangles, Is.Zero);
    }

    [Test]
    public void EvictedPrefixDeclaresTerminalExhaustedInsteadOfOscillating() {
        var history = RepeatWhileResumable(capacity: 4_000_000);
        Assert.That(history, Is.EqualTo(new (string?, int)[] {
            ("slice-budget", 2), // Call 1 caches A; prefix [A] retained.
            ("slice-budget-exhausted", 1) // Call 2 hits A, caches B, the LRU evicts A: never promise a retry.
        }), "Got " + string.Join(", ", history));
    }

    [Test]
    public void RetainedPrefixAdvancesStrictlyToCompletion() {
        var history = RepeatWhileResumable(capacity: 5_000_000);
        Assert.That(history, Is.EqualTo(new (string?, int)[] {
            ("slice-budget", 2), ("slice-budget", 1), (null, 0)
        }), "Got " + string.Join(", ", history));
    }

    [Test]
    public void PrefixIsCheckedOnlyWhenAResumableStopWouldBePromised() {
        var asked = 0;
        Func<bool> evicted = () => { asked++; return false; };
        Assert.That(SceneSlicePolicy.Evaluate(1, null, 0, 0, 0, evicted), Is.EqualTo(SceneSliceStopKind.Continue));
        Assert.That(SceneSlicePolicy.Evaluate(1, null, 1, 0, 0, evicted), Is.EqualTo(SceneSliceStopKind.TerminalExhausted));
        Assert.That(asked, Is.Zero, "The O(prefix) check runs once per stop, never per candidate.");
        Assert.That(SceneSlicePolicy.Evaluate(1, null, 1, 1, 0, evicted), Is.EqualTo(SceneSliceStopKind.TerminalExhausted),
            "Cached progress with an evicted (or never retained) prefix element cannot promise a retry.");
        Assert.That(asked, Is.EqualTo(1));
    }
}
