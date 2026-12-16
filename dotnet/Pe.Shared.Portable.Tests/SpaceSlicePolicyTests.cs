using Pe.Space;

namespace Pe.Shared.Portable.Tests;

/// <summary>
///     Deterministic proofs for Astra B8 bounded scene-slice progress invariants:
///     every <c>slice-budget</c> return requires >= 1 newly cached element so repeating the identical request strictly
///     advances; zero durable progress under an exhausted budget declares terminal <c>slice-budget-exhausted</c>.
/// </summary>
public sealed class SpaceSlicePolicyTests {
    [Test]
    public void TimeBudgetExhaustedWithZeroCachedProgressDeclaresTerminalExhausted() {
        var stop = SceneSlicePolicy.Evaluate(
            sliceMaxElements: 250,
            sliceMaxMilliseconds: 5.0,
            acquiredInSlice: 0,
            cachedInSlice: 0,
            elapsedMilliseconds: 12.4);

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
            elapsedMilliseconds: 0.5);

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
            elapsedMilliseconds: 10.0);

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
            elapsedMilliseconds: 55.0);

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
            elapsedMilliseconds: 100.0);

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
                    elapsedMilliseconds: 1.0);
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
}
