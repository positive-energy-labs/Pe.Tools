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
        double uncachedWorkMilliseconds
    ) {
        var elementExceeded = sliceMaxElements is { } maxEl && acquiredInSlice >= maxEl;
        var timeExceeded = sliceMaxMilliseconds is { } maxMs && uncachedWorkMilliseconds >= maxMs;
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
///     (fixed setup and warm replay included) for <c>LongestApiHoldMilliseconds</c>/<c>CumulativeApiHoldMilliseconds</c>.
///     The slice clock is the sum of UNCACHED acquisition work recorded inside the context loop: each miss reports its
///     own elapsed ticks, a warm session hit reports nothing. So neither fixed per-call setup (Chadds R25
///     j6-acq-eaccb3be4: a 1,571 ms warm setup pre-expired a 250 ms slice) nor replaying ~1,000 warm hits (Chadds R25
///     j6-acq-3cd408229: 400–500 ms of replay starved every later slice into <c>slice-budget-exhausted</c>) can spend
///     <c>sliceMaxMilliseconds</c>. Misses before the first context check (focus) count toward <c>sliceMaxElements</c> but
///     not toward the slice time, so a cold focus larger than <c>sliceMaxElements</c> still stops the slice.
///     Timestamps are <see cref="System.Diagnostics.Stopwatch" /> ticks, passed in so the contract is deterministic.
/// </summary>
internal sealed class SceneSliceClock(int? sliceMaxElements, double? sliceMaxMilliseconds, long ticksPerSecond) {
    private long? _holdStart;
    private bool _contextStarted;
    private long _uncachedWorkTicks;

    internal int? SliceMaxElements { get; } = sliceMaxElements;
    internal double? SliceMaxMilliseconds { get; } = sliceMaxMilliseconds;
    internal int AcquiredInSlice { get; private set; }
    internal int CachedInSlice { get; private set; }
    internal double UncachedWorkMilliseconds => this.Milliseconds(this._uncachedWorkTicks);
    internal int HoldCount { get; private set; }
    internal double LongestHoldMilliseconds { get; private set; }
    internal double CumulativeHoldMilliseconds { get; private set; }

    internal void BeginHold(long now) {
        this._holdStart = now;
        this._contextStarted = false;
        this._uncachedWorkTicks = 0;
        this.AcquiredInSlice = 0;
        this.CachedInSlice = 0;
        this.HoldCount++;
    }

    /// <summary>One uncached acquisition (a session miss or an unsessioned read) and the ticks it spent.</summary>
    internal void RecordMiss(long elapsedTicks, bool cachedInSession) {
        this.AcquiredInSlice++;
        if (cachedInSession) this.CachedInSlice++;
        if (this._contextStarted) this._uncachedWorkTicks += Math.Max(0, elapsedTicks);
    }

    /// <summary>Checked before each context candidate; the first check of a hold opens the slice clock.</summary>
    internal SceneSliceStopKind Evaluate() {
        this._contextStarted = true;
        return SceneSlicePolicy.Evaluate(
            this.SliceMaxElements,
            this.SliceMaxMilliseconds,
            this.AcquiredInSlice,
            this.CachedInSlice,
            this.UncachedWorkMilliseconds);
    }

    /// <summary>Ends the hold; idempotent. Returns the full-call hold in milliseconds, or null when no hold was open.</summary>
    internal double? EndHold(long now) {
        if (this._holdStart is not { } start) return null;
        this._holdStart = null;
        this._contextStarted = false;
        var held = this.Milliseconds(now - start);
        if (held > this.LongestHoldMilliseconds) this.LongestHoldMilliseconds = held;
        this.CumulativeHoldMilliseconds += held;
        return held;
    }

    private double Milliseconds(long ticks) => ticks * (1000.0 / ticksPerSecond);
}
