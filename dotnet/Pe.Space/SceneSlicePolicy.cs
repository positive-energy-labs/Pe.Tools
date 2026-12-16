namespace Pe.Space;

/// <summary>
///     Outcome of checking a bounded scene acquisition slice before acquiring the next candidate.
/// </summary>
internal enum SceneSliceStopKind {
    Continue,
    ResumableLimit,
    TerminalExhausted
}

/// <summary>
///     Single owner of bounded scene-slice stopping decisions.
/// </summary>
internal static class SceneSlicePolicy {
    internal const string ResumableLimitReason = "slice-budget";
    internal const string TerminalExhaustedReason = "slice-budget-exhausted";

    internal static SceneSliceStopKind Evaluate(
        int? sliceMaxElements,
        double? sliceMaxMilliseconds,
        int acquiredInSlice,
        int cachedInSlice,
        double elapsedMilliseconds
    ) {
        var elementExceeded = sliceMaxElements is { } maxEl && acquiredInSlice >= maxEl;
        var timeExceeded = sliceMaxMilliseconds is { } maxMs && elapsedMilliseconds >= maxMs;
        if (!elementExceeded && !timeExceeded) return SceneSliceStopKind.Continue;
        // Resumable progress requires >= 1 newly acquired element retained in session memory so the next
        // identical call skips it via session hit; otherwise repeating the same request cannot advance.
        return cachedInSlice > 0
            ? SceneSliceStopKind.ResumableLimit
            : SceneSliceStopKind.TerminalExhausted;
    }

    internal static string? LimitReason(SceneSliceStopKind stop) => stop switch {
        SceneSliceStopKind.ResumableLimit => ResumableLimitReason,
        SceneSliceStopKind.TerminalExhausted => TerminalExhaustedReason,
        _ => null
    };
}

/// <summary>
///     Two clocks for one bounded scene call, kept apart on purpose. The API hold measures the WHOLE Revit API call
///     (fixed setup included) for <c>LongestApiHoldMilliseconds</c>/<c>CumulativeApiHoldMilliseconds</c>. The slice
///     clock measures only context-acquisition work: it starts at the first stop check inside the context loop, so
///     fixed per-call setup (levels, plan, focus, reach, bounds) never spends <c>sliceMaxMilliseconds</c> (Chadds R25
///     j6-acq-eaccb3be4: a 1,571 ms warm setup pre-expired a 250 ms slice and acquired nothing). Element accounting
///     spans the whole hold, focus included, so a cold focus larger than <c>sliceMaxElements</c> still stops the slice.
///     Timestamps are <see cref="System.Diagnostics.Stopwatch" /> ticks, passed in so the contract is deterministic.
/// </summary>
internal sealed class SceneSliceClock(int? sliceMaxElements, double? sliceMaxMilliseconds, long ticksPerSecond) {
    private long? _holdStart;
    private long? _sliceStart;

    internal int? SliceMaxElements { get; } = sliceMaxElements;
    internal double? SliceMaxMilliseconds { get; } = sliceMaxMilliseconds;
    internal int AcquiredInSlice { get; private set; }
    internal int CachedInSlice { get; private set; }
    internal int HoldCount { get; private set; }
    internal double LongestHoldMilliseconds { get; private set; }
    internal double CumulativeHoldMilliseconds { get; private set; }

    internal void BeginHold(long now) {
        this._holdStart = now;
        this._sliceStart = null;
        this.AcquiredInSlice = 0;
        this.CachedInSlice = 0;
        this.HoldCount++;
    }

    internal void Record(bool cachedInSession) {
        this.AcquiredInSlice++;
        if (cachedInSession) this.CachedInSlice++;
    }

    /// <summary>The first call of a hold starts the slice clock (elapsed 0, so only the element budget can stop it).</summary>
    internal SceneSliceStopKind Evaluate(long now) {
        this._sliceStart ??= now;
        return SceneSlicePolicy.Evaluate(
            this.SliceMaxElements,
            this.SliceMaxMilliseconds,
            this.AcquiredInSlice,
            this.CachedInSlice,
            this.Milliseconds(now - this._sliceStart.Value));
    }

    /// <summary>Ends the hold; idempotent. Returns the full-call hold in milliseconds, or null when no hold was open.</summary>
    internal double? EndHold(long now) {
        if (this._holdStart is not { } start) return null;
        this._holdStart = null;
        this._sliceStart = null;
        var held = this.Milliseconds(now - start);
        if (held > this.LongestHoldMilliseconds) this.LongestHoldMilliseconds = held;
        this.CumulativeHoldMilliseconds += held;
        return held;
    }

    private double Milliseconds(long ticks) => ticks * (1000.0 / ticksPerSecond);
}
