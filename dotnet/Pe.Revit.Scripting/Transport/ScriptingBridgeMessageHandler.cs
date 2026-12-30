using Autodesk.Revit.UI;
using Pe.Revit.Operations;
using Pe.Revit.Scripting.Bootstrap;
using Pe.Revit.Scripting.Execution;
using Pe.Revit.Scripting.Pods;
using Pe.Revit.Scripting.References;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.Scripting.Diagnostics;

namespace Pe.Revit.Scripting.Transport;

public sealed class ScriptingBridgeMessageHandler(Func<UIApplication?> uiApplicationAccessor, Action<string>? notificationSink = null) {
    private readonly RevitScriptExecutionService _executionService =
        RevitScriptExecutionService.CreateDefault(uiApplicationAccessor, notificationSink);

    public RevitScriptExecutionService ExecutionService => this._executionService;

    public ScriptWorkspaceBootstrapData BootstrapWorkspace(ScriptWorkspaceBootstrapRequest request, SessionWrite scope) {
        var ui = uiApplicationAccessor() ?? throw new InvalidOperationException("No active UIApplication is available.");
        var version = ui.Application.VersionNumber ?? "unknown";
        return new ScriptWorkspaceBootstrapService(new ScriptProjectGenerator(new CsProjReader())).Bootstrap(
            string.IsNullOrWhiteSpace(request.WorkspaceKey) ? "default" : request.WorkspaceKey, version,
            RevitRuntimeTargetFramework.Resolve(version), RevitRuntimeTargetFramework.GetRuntimeAssemblyPath());
    }

    public ExecuteRevitScriptData Execute(ExecuteRevitScriptRequest request, RevitDocument target, ModelWrite scope,
        CancellationToken cancellationToken) {
        var seconds = request.TimeoutSeconds <= 0 ? 600 : Math.Min(request.TimeoutSeconds, 3600);
        using var timeout = new CancellationTokenSource();
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(timeout.Token, cancellationToken);
        var cancellation = new ScriptCancellationScope(linked.Token, () => timeout.IsCancellationRequested,
            seconds, () => timeout.CancelAfter(TimeSpan.FromSeconds(seconds)));
        var result = this._executionService.Execute(target.Value, request, Guid.NewGuid().ToString("N"), cancellation, scope);
        if (result.Status == ScriptExecutionStatus.Succeeded && cancellation.ExecutionElapsed.TotalSeconds > seconds)
            result.Diagnostics.Add(ScriptDiagnosticFactory.Warning("cancel",
                $"Execution exceeded the {seconds}s timeout. Check ct or call ThrowIfCancelled() inside loops so it can be interrupted."));
        return result;
    }

    public PodMemberComposeData ComposePodMember(PodMemberComposeRequest request) {
        var captured = request.Source is null ? null : ScriptPodPreparationService.CaptureComposeSource(request);
        var result = new ScriptPodPreparationService().Compose(request.Pod, request.Path, request.Content, captured);
        var source = result.ToSource();
        return new PodMemberComposeData(result.Composed, source.Root, result.Diagnostics.ToList(), source.Dependencies);
    }
}
