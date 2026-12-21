using System.Diagnostics;
using Autodesk.Revit.UI;
using Pe.Revit.Scripting.Context;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.Scripting.Execution;
using Pe.Shared.Scripting.Pods;

namespace Pe.Revit.Scripting.Execution;

internal sealed record ScriptExecutionPlan(
    UIApplication UiApplication,
    Autodesk.Revit.DB.Document? Document,
    string ExecutionId,
    string RevitVersion,
    string TargetFramework,
    string RuntimeAssemblyPath,
    string WorkspaceRoot,
    ScriptPermissionMode PermissionMode,
    ScriptSourceSet SourceSet,
    ScriptWorkspaceExecutionMode ExecutionMode,
    PodManifest? PodManifest,
    PodReceipt? Attribution,
    string ProjectContent,
    bool RequireSingleContainer,
    Newtonsoft.Json.Linq.JObject? Input = null
);

internal enum ScriptWorkspaceExecutionMode {
    InlineSnippet,
    Pod
}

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

    public void StartExecution() {
        if (Interlocked.Exchange(ref this._started, 1) != 0)
            return;
        this._executionWatch.Start();
        onExecutionStart?.Invoke();
    }
}

internal sealed record ScriptContainerResolutionResult(
    ScriptExecutionStatus Status,
    string? ContainerTypeName,
    PeScriptContainer? Container,
    IReadOnlyList<ScriptDiagnostic> Diagnostics
);

internal static class RevitRuntimeTargetFramework {
    public static string Resolve(string revitVersion) {
        if (!int.TryParse(revitVersion, out var numericVersion))
            return "net8.0-windows";

        return numericVersion >= 2025 ? "net8.0-windows" : "net48";
    }

    public static string GetRuntimeAssemblyPath() =>
        typeof(PeScriptContainer).Assembly.Location;
}
