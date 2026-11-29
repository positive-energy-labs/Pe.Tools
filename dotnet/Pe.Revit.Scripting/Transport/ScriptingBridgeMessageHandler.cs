using Autodesk.Revit.UI;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Operations;
using Pe.Revit.Scripting.Bootstrap;
using Pe.Revit.Scripting.Execution;
using Pe.Revit.Scripting.Pods;
using Pe.Revit.Scripting.References;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.Scripting.Diagnostics;
using Pe.Shared.Scripting.Execution;
using Serilog;
using System.Diagnostics;

namespace Pe.Revit.Scripting.Transport;

public sealed class ScriptingBridgeMessageHandler : IExternalEventHandler, IDisposable {
    private const int AdmissionWaitSeconds = 30;
    private const int DefaultTimeoutSeconds = 600;
    private const int MaxTimeoutSeconds = 3600;

    private readonly ScriptWorkspaceBootstrapService _bootstrapService;
    private readonly ScriptPodPreparationService _pods = new();
    private readonly RevitScriptExecutionService _executionService;
    private readonly ExternalEvent _externalEvent;
    private readonly SemaphoreSlim _executionSlot = new(1, 1);
    private readonly object _sync = new();
    private readonly Func<UIApplication?> _uiApplicationAccessor;
    private bool _disposed;
    private PendingRequest? _pendingRequest;
    private RunningExecution? _runningExecution;

    public ScriptingBridgeMessageHandler(
        Func<UIApplication?> uiApplicationAccessor,
        Action<string>? notificationSink = null
    ) {
        this._uiApplicationAccessor = uiApplicationAccessor;
        var csProjReader = new CsProjReader();
        var projectGenerator = new ScriptProjectGenerator(csProjReader);
        this._bootstrapService = new ScriptWorkspaceBootstrapService(projectGenerator);
        this._executionService = RevitScriptExecutionService.CreateDefault(uiApplicationAccessor, notificationSink);
        this._externalEvent = ExternalEvent.Create(this);
    }

    public void Dispose() {
        if (this._disposed)
            return;

        this._disposed = true;
        lock (this._sync) {
            _ = this._pendingRequest?.Cancel();
            this._pendingRequest = null;
        }

        this._externalEvent.Dispose();
    }

    public string GetName() => "Pe.Tools Revit Scripting Bridge";

    public void Execute(UIApplication app) {
        PendingRequest? pendingRequest;
        lock (this._sync) {
            pendingRequest = this._pendingRequest;
            this._pendingRequest = null;
        }

        if (pendingRequest == null)
            return;

        pendingRequest.Execute(this);
    }

    [Op("scripting.workspace.bootstrap", OpSubject.None, OpTouches.Metadata, Does = "Seed a pod for C# Revit script authoring: pod.json (no entrypoints until you declare one), an authored PeScripts.csproj, and docs, each created only when missing. Writes this machine's Revit and Pe references to a props file outside every home, which the project imports, so dotnet build in the pod checks its scripts offline. An admitted pod is seeded in its own home; an unknown key creates a pod in your home.", Title = "Bootstrap Script Workspace", Finds = ["script", "workspace", "pod", "bootstrap", "files"], Actor = OpActor.Any, Cost = OpCost.Mutation, Tier = OpTier.Expert)]
    public Task<ScriptWorkspaceBootstrapData> BootstrapWorkspaceAsync(
        ScriptWorkspaceBootstrapRequest request,
        SessionWrite scope,
        CancellationToken cancellationToken
    ) => this.EnqueueAsync(
        "bootstrap workspace",
        () => {
            var uiApplication = this.RequireUiApplication();
            var revitVersion = uiApplication.Application.VersionNumber ?? "unknown";
            var targetFramework = RevitRuntimeTargetFramework.Resolve(revitVersion);
            var runtimeAssemblyPath = RevitRuntimeTargetFramework.GetRuntimeAssemblyPath();
            return this._bootstrapService.Bootstrap(
                NormalizeWorkspaceKey(request.WorkspaceKey),
                revitVersion,
                targetFramework,
                runtimeAssemblyPath
            );
        },
        cancellationToken
    );

    [Op("scripting.execute", OpSubject.None, OpTouches.Metadata, Does = "Execute trusted in-process C# in connected Revit: scriptContent for an inline snippet (Execute-body statements or a full PeScriptContainer class), or sourcePath for a captured src file in a valid pod workspace — exactly one of the two. sourceBundle may supply captured Pod manifest, project presence and source bytes with sourcePath; the manifest id names the pod, and relative references resolve from the folder the host holds it in. The supplied document is the script target; UI document and selection are available only when it is active. permissionMode defaults to ReadOnly, which discards supplied-document changes via a rollback guard; pass WriteTransaction for one host-owned transaction, or NoTransaction when the script or called library must own transaction boundaries (including APIs such as Document.SaveAs that reject an open transaction). A write run that does not finish (it throws, times out or is cancelled) is rolled back whole and answers changes.kept false; a NoTransaction script keeps partial work only by catching its own errors and returning. When an agent is the caller, a Revit dialog the script raises is answered for it, an unknown one with Cancel.", Title = "Execute Revit Script", Finds = ["script", "execute", "csharp", "revit", "pod"], Actor = OpActor.Any, Cost = OpCost.Mutation, Tier = OpTier.Expert)]
    public Task<ExecuteRevitScriptData> ExecuteAsync(
        ExecuteRevitScriptRequest request,
        RevitDocument target,
        ModelWrite scope,
        CancellationToken cancellationToken
    ) {
        // The bridge has just validated this opening on this turn. Carry that exact row across
        // ExternalEvent instead of carrying the wrapper, whose key can change in place.
        if (!PeDocumentIdentity.TryGetOpenId(target.Value, out var openId))
            throw ScriptTargetRefused("stale-fence");
        var admitted = PeDocumentIdentity.ReadSnapshot().Documents.SingleOrDefault(row => row.Fence.OpenId == openId)
            ?? throw ScriptTargetRefused("stale-fence");
        var act = new DocumentActTarget(admitted.Key, admitted.Fence);
        return this.EnqueueAsync(
            "execute script",
            () => this.ExecuteOnApiThread(request, ResolveQueuedTarget(this.RequireUiApplication(), act, cancellationToken),
                cancellationToken, scope),
            cancellationToken
        );
    }

    private static RevitDocument ResolveQueuedTarget(UIApplication ui, DocumentActTarget act, CancellationToken cancellationToken) {
        cancellationToken.ThrowIfCancellationRequested();
        var (document, refusal) = PeDocumentIdentity.ResolveActTarget(ui, act);
        return document is not null
            ? new RevitDocument(document)
            : throw ScriptTargetRefused(refusal is null or "not-found" or "document-closed" ? "stale-fence" : refusal);
    }

    private static BridgeOperationException ScriptTargetRefused(string code) {
        const string message = "The script's admitted document no longer resolves at its execution fence.";
        return BridgeOperationExceptions.Conflict(message, [BridgeOperationExceptions.Issue("$", code, message, null)]);
    }

    /// <summary>
    ///     Runs one script now on the calling Revit API thread, for a caller that already holds it
    ///     (the SDK op queue). <paramref name="cancellationToken" /> is the cancel path: it links into
    ///     the script's <c>ct</c>, so a script that checks it yields.
    /// </summary>
    public ExecuteRevitScriptData ExecuteOnApiThread(
        ExecuteRevitScriptRequest request,
        RevitDocument target,
        CancellationToken cancellationToken,
        OperationScope? within = null
    ) {
        var executionId = Guid.NewGuid().ToString("N");
        var timeoutSeconds = NormalizeTimeoutSeconds(request.TimeoutSeconds);
        using var timeoutSource = new CancellationTokenSource();
        using var linkedSource = CancellationTokenSource.CreateLinkedTokenSource(
            timeoutSource.Token,
            cancellationToken
        );
        var cancellation = new ScriptCancellationScope(
            linkedSource.Token,
            () => timeoutSource.IsCancellationRequested,
            timeoutSeconds
        );
        lock (this._sync)
            this._runningExecution = new RunningExecution(executionId, DateTimeOffset.UtcNow);
        // The timeout clock starts when the script actually starts, not while it waits in line.
        timeoutSource.CancelAfter(TimeSpan.FromSeconds(timeoutSeconds));
        var stopwatch = Stopwatch.StartNew();
        try {
            var result = this._executionService.Execute(
                target.Value,
                request with { WorkspaceKey = NormalizeWorkspaceKey(request.WorkspaceKey) },
                executionId,
                cancellation,
                within
            );
            if (result.Status == ScriptExecutionStatus.Succeeded && stopwatch.Elapsed.TotalSeconds > timeoutSeconds)
                result.Diagnostics.Add(ScriptDiagnosticFactory.Warning(
                    "cancel",
                    $"Execution ran {(int)stopwatch.Elapsed.TotalSeconds}s, past the {timeoutSeconds}s timeout, but the script never reached a cooperative checkpoint. Check ct or call ThrowIfCancelled() inside loops so it can be interrupted."
                ));
            return result;
        } finally {
            lock (this._sync)
                this._runningExecution = null;
        }
    }

    [Op("pod.member.compose", OpSubject.None, OpTouches.Metadata, Does = "Compose one JSON member ($include, $preset) from the saved file or the supplied draft content. @local/ resolves inside the pod; @<id>/ resolves to the installed pod with that manifest id. Returns composed JSON, this member's diagnostics only, and consumed fragments with SHA-256.", Title = "Compose Pod Member", Finds = ["pod", "member", "compose", "include", "preset", "settings"])]
    public Task<PodMemberComposeData> ComposePodMemberAsync(PodMemberComposeRequest request, CancellationToken cancellationToken) {
        var captured = request.Source is null ? null : ScriptPodPreparationService.CaptureComposeSource(request);
        var result = this._pods.Compose(request.Pod, request.Path, request.Content, captured);
        var source = result.ToSource();
        return Task.FromResult(new PodMemberComposeData(result.Composed, source.Root, result.Diagnostics.ToList(), source.Dependencies));
    }

    private async Task<T> EnqueueAsync<T>(
        string operationName,
        Func<T> action,
        CancellationToken cancellationToken
    ) {
        if (this._disposed)
            throw new ObjectDisposedException(nameof(ScriptingBridgeMessageHandler));

        if (!await this._executionSlot.WaitAsync(TimeSpan.FromSeconds(AdmissionWaitSeconds), cancellationToken).ConfigureAwait(false))
            throw new InvalidOperationException(this.DescribeBusy());

        try {
            if (this._disposed)
                throw new ObjectDisposedException(nameof(ScriptingBridgeMessageHandler));

            var completion = new TaskCompletionSource<T>(TaskCreationOptions.RunContinuationsAsynchronously);
            lock (this._sync)
                this._pendingRequest = PendingRequest.Create(operationName, action, completion);

            try {
                var raiseResult = this._externalEvent.Raise();
                if (raiseResult != ExternalEventRequest.Accepted) {
                    this.ClearPendingRequest();
                    throw new InvalidOperationException($"Revit rejected the scripting request: {raiseResult}.");
                }

                return await completion.Task.ConfigureAwait(false);
            } catch {
                this.ClearPendingRequest();
                throw;
            }
        } finally {
            _ = this._executionSlot.Release();
        }
    }

    private string DescribeBusy() {
        lock (this._sync) {
            var running = this._runningExecution;
            var runningSeconds = running == null
                ? (int?)null
                : (int)(DateTimeOffset.UtcNow - running.StartedUtc).TotalSeconds;
            return running == null
                ? $"Revit scripting is busy with another request; waited {AdmissionWaitSeconds}s for it to finish. Retry shortly."
                : $"Revit scripting is busy: execution '{running.ExecutionId}' has been running for {runningSeconds}s; waited {AdmissionWaitSeconds}s for it to finish. Cancel it with op.cancel on that execution's requestId, or retry.";
        }
    }

    private UIApplication RequireUiApplication() =>
        this._uiApplicationAccessor()
        ?? throw new InvalidOperationException("No active UIApplication is available.");

    private void ClearPendingRequest() {
        lock (this._sync)
            this._pendingRequest = null;
    }

    private static string NormalizeWorkspaceKey(string workspaceKey) =>
        string.IsNullOrWhiteSpace(workspaceKey) ? "default" : workspaceKey;

    private static int NormalizeTimeoutSeconds(int timeoutSeconds) =>
        timeoutSeconds <= 0 ? DefaultTimeoutSeconds : Math.Min(timeoutSeconds, MaxTimeoutSeconds);

    /// <summary>Busy-message diagnostics only; cancellation lives in the bridge pump's in-flight table.</summary>
    private sealed record RunningExecution(
        string ExecutionId,
        DateTimeOffset StartedUtc
    );

    private sealed class PendingRequest(
        Action<ScriptingBridgeMessageHandler> execute,
        Action cancel
    ) {
        private readonly Action<ScriptingBridgeMessageHandler> _execute = execute;
        private readonly Action _cancel = cancel;

        public static PendingRequest Create<T>(
            string operationName,
            Func<T> action,
            TaskCompletionSource<T> completion
        ) {
            // Revit raises the ExternalEvent without this caller's context, so the op's home declaration rides along.
            var run = Pe.Shared.Product.HomeDoor.Carry(() => {
                try {
                    _ = completion.TrySetResult(action());
                } catch (Exception ex) {
                    Log.Error(ex, "Revit scripting request failed: Operation={Operation}", operationName);
                    _ = completion.TrySetException(ex);
                }
            });
            return new(_ => run(), () => _ = completion.TrySetCanceled());
        }

        public void Execute(ScriptingBridgeMessageHandler handler) => this._execute(handler);
        public bool Cancel() {
            this._cancel();
            return true;
        }
    }
}
