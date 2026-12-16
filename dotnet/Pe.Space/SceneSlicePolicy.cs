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
