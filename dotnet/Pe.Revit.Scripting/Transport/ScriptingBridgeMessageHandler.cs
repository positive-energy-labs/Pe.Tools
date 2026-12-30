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

    [Op("scripting.workspace.bootstrap", OpSubject.None, OpTouches.Metadata, Does = "Seed a pod for C# Revit script authoring: pod.json (no entrypoints until you declare one), an authored PeScripts.csproj, and docs, each created only when missing. Writes this machine's Revit and Pe references to a props file outside every home, which the project imports, so dotnet build in the pod checks its scripts offline. An admitted pod is seeded in its own home; an unknown key creates a pod in your home.", Thread = OpThread.Revit, Title = "Set up a folder for writing scripts", Finds = ["start a script project", "script folder", "new script", "set up scripting"], Cost = OpCost.Mutation, Tier = OpTier.Expert)]
    public ScriptWorkspaceBootstrapData BootstrapWorkspace(ScriptWorkspaceBootstrapRequest request, SessionWrite scope) {
        var ui = uiApplicationAccessor() ?? throw new InvalidOperationException("No active UIApplication is available.");
        var version = ui.Application.VersionNumber ?? "unknown";
        return new ScriptWorkspaceBootstrapService(new ScriptProjectGenerator(new CsProjReader())).Bootstrap(
            string.IsNullOrWhiteSpace(request.WorkspaceKey) ? "default" : request.WorkspaceKey, version,
            RevitRuntimeTargetFramework.Resolve(version), RevitRuntimeTargetFramework.GetRuntimeAssemblyPath());
    }

    [Op("scripting.execute", OpSubject.None, OpTouches.Metadata, Does = "Run trusted C# in Revit. Pass scriptContent (Execute-body statements or a PeScriptContainer) or sourcePath in a captured Pod. Scripts own transactions. Use Transact for an atomic edit or an explicit transaction group for multiple commits. Raw commits survive exceptions. rollback previews changes to the target document only. suppressDialogs answers Revit dialogs during execution.", Title = "Run a C# script in Revit", Finds = ["run a script", "script", "c#", "code", "automate", "batch", "bulk change", "do it for every", "revit api", "macro", "custom", "anything else", "tag all", "rename", "create views", "place on sheets", "delete", "move", "copy elements", "export", "print", "pdf", "spreadsheet", "excel", "workset", "who has it checked out", "wider", "resize", "purge", "compare two models", "no button for it"], Cost = OpCost.Mutation, Tier = OpTier.Expert)]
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

    [Op("pod.member.compose", OpSubject.None, OpTouches.Metadata, Does = "Compose one JSON member ($include, $preset) from the saved file or the supplied draft content. @local/ resolves inside the pod; @<id>/ resolves to the installed pod with that manifest id. Returns composed JSON, this member's diagnostics only, and consumed fragments with SHA-256.", Title = "Check a Pod file before saving", Finds = ["validate", "check a spec", "is this file valid", "schema check"])]
    public PodMemberComposeData ComposePodMember(PodMemberComposeRequest request) {
        var captured = request.Source is null ? null : ScriptPodPreparationService.CaptureComposeSource(request);
        var result = new ScriptPodPreparationService().Compose(request.Pod, request.Path, request.Content, captured);
        var source = result.ToSource();
        return new PodMemberComposeData(result.Composed, source.Root, result.Diagnostics.ToList(), source.Dependencies);
    }
}
