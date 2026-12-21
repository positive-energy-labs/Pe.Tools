using System.Diagnostics;
using Pe.Revit.Scripting.Context;

namespace Pe.Revit.Scripting.Execution;

/// <summary>
///     Cooperative cancellation for one script execution: the linked token fires on caller cancel,
///     op.cancel, or timeout; <see cref="IsTimeout" /> distinguishes the timeout source.
///     The execution timeout timer is armed via <see cref="StartExecution" /> when container execution
///     begins so Roslyn compilation and reference loading do not burn a short script timeout before
///     <c>Execute()</c> is entered (caller cancellation remains active throughout all stages).
/// </summary>
public sealed class ScriptCancellationScope(
    CancellationToken token,
    Func<bool> isTimeout,
    int timeoutSeconds,
    Action? onExecutionStart = null
) {
    public static readonly ScriptCancellationScope None = new(CancellationToken.None, static () => false, 0);

    private readonly Stopwatch _executionWatch = new();
    private int _started;

    public CancellationToken Token { get; } = token;
    public int TimeoutSeconds { get; } = timeoutSeconds;
    public bool IsTimeout => isTimeout();
    public TimeSpan ExecutionElapsed => this._executionWatch.Elapsed;

    /// <summary>Arms the execution timeout and starts the execution stopwatch exactly once.</summary>
    public void StartExecution() {
        if (Interlocked.Exchange(ref this._started, 1) != 0)
            return;
        this._executionWatch.Start();
        onExecutionStart?.Invoke();
    }
}

internal static class RevitRuntimeTargetFramework {
    public static string Resolve(string revitVersion) {
        if (!int.TryParse(revitVersion, out var numericVersion))
            return "net8.0-windows";

        return numericVersion >= 2025 ? "net8.0-windows" : "net48";
    }

    public static string GetRuntimeAssemblyPath() =>
        typeof(PeScriptContainer).Assembly.Location;
}
