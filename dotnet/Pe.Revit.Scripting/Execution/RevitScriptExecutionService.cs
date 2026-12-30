using Autodesk.Revit.DB;
using Autodesk.Revit.UI;
using Microsoft.CodeAnalysis.CSharp;
using Newtonsoft.Json.Linq;
using Pe.Revit.Failures;
using Pe.Revit.Operations;
using Pe.Revit.Scripting.Bootstrap;
using Pe.Revit.Scripting.Context;
using Pe.Revit.Scripting.Pods;
using Pe.Revit.Scripting.References;
using Pe.Revit.Scripting.Storage;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.HostContracts.Run;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.Product;
using Pe.Shared.RevitData.Rehearsal;
using Pe.Shared.Scripting.Analysis;
using Pe.Shared.Scripting.Diagnostics;
using Pe.Shared.Scripting.Execution;
using Pe.Shared.Scripting.Pods;
using Serilog;
using System.Collections.Concurrent;

namespace Pe.Revit.Scripting.Execution;

public sealed record ScriptEnvelopeExecutionResult(
    ExecuteRevitScriptData Data,
    RunEnvelopeDiagnostics? Envelope,
    string? ViolationCode,
    string? ViolationMessage
);

public sealed class RevitScriptExecutionService(
    ScriptProjectGenerator projectGenerator,
    ScriptReferenceResolver referenceResolver,
    ScriptAssemblyLoadService assemblyLoadService,
    ScriptCompilationService compilationService,
    Func<UIApplication?> uiApplicationAccessor,
    Action<string>? notificationSink = null
) {
    private const int MaxInlineSourceBytes = 256 * 1024;

    private static readonly ConcurrentDictionary<string, ResolvedScriptProject> InlineProjectCache =
        new(StringComparer.OrdinalIgnoreCase);

    private static readonly ConcurrentDictionary<string, CSharpCompilation> InlineBaseCompilationCache =
        new(StringComparer.OrdinalIgnoreCase);

    static RevitScriptExecutionService() {
        ScriptAssemblyLoadService.RegisterUnloadCallback(ClearInlineCaches);
    }

    private static void ClearInlineCaches() {
        InlineProjectCache.Clear();
        InlineBaseCompilationCache.Clear();
    }

    private readonly ScriptEntryPointResolver _entryPointResolver = new(nameof(PeScriptContainer));

    private const string AuthoringShapeHint = "Inline scriptContent accepts Execute-body statements such as WriteLine(\"...\"), with optional leading using directives, or a full container class: public sealed class Script : PeScriptContainer { public override void Execute() { WriteLine(\"...\"); } }. Execute() returns void. Pod scripts are normal C# files with one PeScriptContainer; pod.json entrypoints are runnable by key. Inside Execute(), use doc, uidoc, app, selection, revitVersion, ct, Artifacts, Result(...), and WriteLine(...).";

    public static RevitScriptExecutionService CreateDefault(
        Func<UIApplication?> uiApplicationAccessor,
        Action<string>? notificationSink = null
    ) {
        var csProjReader = new CsProjReader();
        return new RevitScriptExecutionService(
            new ScriptProjectGenerator(csProjReader),
            new ScriptReferenceResolver(csProjReader),
            new ScriptAssemblyLoadService(),
            new ScriptCompilationService(ScriptFileTemplates.DefaultUsings),
            uiApplicationAccessor,
            notificationSink
        );
    }

    public ExecuteRevitScriptData Execute(
        Document? document,
        ExecuteRevitScriptRequest request,
        string executionId,
        ScriptCancellationScope? cancellation = null,
        OperationScope? within = null
    ) => this.ExecuteCore(
        document,
        request,
        executionId,
        cancellation,
        within,
        envelopeOptions: null,
        optInDiagnosticIds: null,
        useWarmCache: false
    ).Data;

    public ScriptEnvelopeExecutionResult ExecuteUnderEnvelope(
        Document? document,
        RunRequest request,
        string runId,
        ScriptCancellationScope? cancellation = null,
        Action<Document>? beforePreviewRollback = null
    ) {
        if (request is null) throw new ArgumentNullException(nameof(request));
        request.ThrowIfInvalid();
        if (!request.IsSourceRun)
            throw BridgeOperationExceptions.BadRequest("ExecuteUnderEnvelope requires 'source' or 'workspace.sourcePath'.");

        var ws = request.Workspace;
        var inputObj = request.Input switch {
            null or { Type: JTokenType.Null } => null,
            JObject obj => obj,
            var other => new JObject { ["value"] = other }
        };
        var scriptRequest = new ExecuteRevitScriptRequest(
            ScriptContent: request.Source,
            SourcePath: ws?.SourcePath,
            WorkspaceKey: ws?.WorkspaceKey ?? "default",
            SourceName: ws?.SourceName,
            TimeoutSeconds: ws?.TimeoutSeconds ?? 600,
            SourceBundle: ws?.SourceBundle,
            Input: inputObj,
            SuppressDialogs: ws?.SuppressDialogs ?? true,
            Rollback: request.Mode == RunMode.Preview,
            PodDirectory: ws?.PodDirectory
        );
        var envelopeOptions = new RunEnvelopeOptions(
            Mode: request.Mode,
            AllowIrreversible: request.AllowIrreversible,
            GroupName: request.Mode switch {
                RunMode.Commit => "Pe Run Commit",
                RunMode.Preview => "Pe Run Preview",
                _ => "Pe Run Read Guard"
            },
            BeforePreviewRollback: beforePreviewRollback,
            SuppressDialogs: scriptRequest.SuppressDialogs
        );
        return this.ExecuteCore(
            document,
            scriptRequest,
            runId,
            cancellation,
            within: null,
            envelopeOptions: envelopeOptions,
            optInDiagnosticIds: request.OptIn,
            useWarmCache: ws?.UseWarmCache ?? true
        );
    }

    private ScriptEnvelopeExecutionResult ExecuteCore(
        Document? document,
        ExecuteRevitScriptRequest request,
        string executionId,
        ScriptCancellationScope? cancellation,
        OperationScope? within,
        RunEnvelopeOptions? envelopeOptions,
        IReadOnlyList<string>? optInDiagnosticIds,
        bool useWarmCache
    ) {
        cancellation ??= ScriptCancellationScope.None;
        var diagnostics = new List<ScriptDiagnostic>();
        var output = new ScriptOutputSink();
        var version = "unknown";
        var framework = "";
        var stage = "normalize";
        string? typeName = null;
        System.Reflection.Assembly? script = null;
        RevitScriptContext? context = null;
        RunEnvelopeDiagnostics? envelopeDiagnostics = null;
        string? violationCode = null;
        string? violationMessage = null;

        ScriptEnvelopeExecutionResult Finish(ScriptExecutionStatus status) {
            var artifacts = output.Artifacts?.Artifacts.ToList() ?? [];
            var receipt = output.Attribution is null ? null : output.Attribution with {
                Outcome = status switch {
                    ScriptExecutionStatus.Succeeded => PodRunOutcome.Succeeded,
                    ScriptExecutionStatus.Cancelled => PodRunOutcome.Cancelled,
                    _ => PodRunOutcome.Failed
                },
                Reason = string.Join("; ", diagnostics.Where(d => d.Severity == ScriptDiagnosticSeverity.Error).Select(d => d.Message)),
                Outputs = [.. output.Attribution.Outputs, .. artifacts.Select(a => a.RelativePath)]
            };
            if (receipt != null && output.Artifacts != null) {
                try { artifacts.Add(output.Artifacts.WriteReceipt(receipt)); }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or ArgumentException) {
                    diagnostics.Add(ScriptDiagnosticFactory.Warning("pod.receipt", $"Execution finished but its receipt could not be saved: {ex.Message}"));
                }
            }
            Log.Information("Script {ExecutionId} finished {Status} at {Stage}", executionId, status, stage);
            var data = new ExecuteRevitScriptData(
                status,
                output.GetBufferedOutput(),
                diagnostics,
                version,
                framework,
                typeName,
                executionId,
                artifacts,
                status == ScriptExecutionStatus.RuntimeFailed ? null : context?.ResultData,
                receipt,
                output.Changes,
                output.Failures
            );
            return new ScriptEnvelopeExecutionResult(data, envelopeDiagnostics, violationCode, violationMessage);
        }

        try {
            cancellation.Token.ThrowIfCancellationRequested();
            var ui = uiApplicationAccessor() ?? throw new ArgumentException("No active UIApplication is available.");
            version = ui.Application.VersionNumber ?? "unknown";
            framework = RevitRuntimeTargetFramework.Resolve(version);
            RequireTargetLifetime(ui, document);
            ScriptInputBounds.Require(request.Input);

            if (envelopeOptions is not null) {
                var hasDoc = document is { IsValidObject: true };
                if (RunEnvelopePolicy.ValidateDocumentForMode(
                        envelopeOptions.Mode,
                        hasDoc,
                        hasDoc && document!.IsWorkshared,
                        hasDoc && document!.IsDetached,
                        hasDoc && document!.IsReadOnly,
                        hasDoc && document!.IsModifiable) is { } previewRefusal) {
                    violationCode = previewRefusal.Code;
                    violationMessage = previewRefusal.Message;
                    diagnostics.Add(ScriptDiagnosticFactory.Error("envelope", previewRefusal.Message));
                    return Finish(ScriptExecutionStatus.Rejected);
                }
            } else if (request.Rollback && RehearsalPolicy.ScriptPreviewRefusal(
                    document is { IsWorkshared: true, IsDetached: false },
                    document?.IsReadOnly ?? true,
                    document?.IsModifiable ?? false) is { } refusal) {
                throw new ArgumentException(refusal);
            }

            var inline = !string.IsNullOrWhiteSpace(request.ScriptContent);
            if (inline && (!string.IsNullOrWhiteSpace(request.SourcePath) || request.SourceBundle != null || request.PodDirectory != null))
                throw new ArgumentException("Provide either scriptContent (inline C#) or a captured Pod, not both.");
            if (!inline && string.IsNullOrWhiteSpace(request.SourcePath))
                throw new ArgumentException("Provide scriptContent (inline C#) or sourcePath (a pod entrypoint).");

            ScriptSourceSet sources;
            string? directory = null;
            string? seed = null;
            if (inline) {
                sources = this.MaterializeInlineSnippet(request.ScriptContent!, request.SourceName, executionId);
                output.Attribution = PodReceipt.ForOperation(null, envelopeOptions is not null ? RunWireLimits.OperationKey : "scripting.execute", null, PodRunOutcome.Failed, [], null);
            } else {
                var bundle = request.SourceBundle ?? throw new ArgumentException("A Pod execution requires the host-captured sourceBundle.");
                if (request.PodDirectory is not { Length: >= 3 } path ||
                    !(path.StartsWith(@"\\", StringComparison.Ordinal) || char.IsLetter(path[0]) && path[1] == ':' && path[2] is '\\' or '/'))
                    throw new ArgumentException("A Pod execution requires the absolute podDirectory from the host capture.");
                directory = Path.GetFullPath(path);
                var captured = ScriptPodSourceNormalizer.Normalize(bundle, request.SourcePath!);
                sources = captured.SourceSet;
                seed = captured.ProjectSeed;
                output.Attribution = PodReceipt.ForSavedMember(captured.Manifest.Id, sources.EntryPointSourceName,
                    ScriptPodPreparationService.Sha256(captured.EntryPointBytes),
                    envelopeOptions is not null ? RunWireLimits.OperationKey : "scripting.execute", null, PodRunOutcome.Failed, [], null);
            }
            var entry = sources.EntryPointSourceName;
            diagnostics.Add(ScriptDiagnosticFactory.Info(stage,
                $"Executing {entry} with {sources.Files.Count} source file(s): {string.Join(", ", sources.Files.Select(file => file.Name))}.", entry));
            output.Artifacts = new ScriptArtifactWriter(output.Attribution.PodId);
            output.Artifacts.WriteSource(output.Attribution, executionId, request.SourceName);
            output.Attribution = output.Attribution with { Outputs = ["input.json"] };

            stage = "resolve";
            var root = directory ?? ProductRuntimeLayout.Current.State.PodlessRunsPath;
            var runtime = RevitRuntimeTargetFramework.GetRuntimeAssemblyPath();
            var canCache = useWarmCache && seed is null;
            var (threeContextKey, _) = assemblyLoadService.SnapshotThreeContexts();
            var projectCacheKey = $"{threeContextKey}|{root}|{version}|{framework}|{runtime}";
            ResolvedScriptProject resolved;
            if (canCache && InlineProjectCache.TryGetValue(projectCacheKey, out var cachedProject)) {
                resolved = cachedProject;
            } else {
                var project = projectGenerator.GenerateProjectContent(seed, root, version, framework, runtime);
                resolved = referenceResolver.Resolve(project, root, version);
                if (canCache && !resolved.HasErrors)
                    InlineProjectCache[projectCacheKey] = resolved;
            }
            diagnostics.AddRange(resolved.Diagnostics);
            if (resolved.HasErrors) return Finish(ScriptExecutionStatus.ReferenceResolutionFailed);

            cancellation.Token.ThrowIfCancellationRequested();
            var refs = assemblyLoadService.CreateScope(
                resolved.CompileReferencePaths,
                resolved.RuntimeReferencePaths,
                runtime,
                diagnostics,
                useCache: canCache
            );
            using var scope = refs.ResolverScope;
            if (diagnostics.Any(d => d.Severity == ScriptDiagnosticSeverity.Error))
                return Finish(ScriptExecutionStatus.ReferenceResolutionFailed);

            stage = "compile";
            CSharpCompilation? baseCompilation = null;
            if (canCache && refs.CacheStats is not null) {
                var baseKey = $"{projectCacheKey}|{refs.CacheStats.Fingerprint}";
                if (!InlineBaseCompilationCache.TryGetValue(baseKey, out baseCompilation)) {
                    baseCompilation = compilationService.CreateBaseCompilation(
                        refs.MetadataReferences,
                        resolved.Usings
                    );
                    InlineBaseCompilationCache[baseKey] = baseCompilation;
                }
            }
            var compiled = compilationService.Compile(
                sources,
                refs.MetadataReferences,
                resolved.Usings,
                cancellation.Token,
                baseCompilation: baseCompilation,
                optInDiagnosticIds: optInDiagnosticIds
            );
            diagnostics.AddRange(compiled.Diagnostics);
            if (!compiled.Success || compiled.AssemblyBytes == null) {
                if (diagnostics.Any(d => d.Message.Contains("'Document' is a type", StringComparison.Ordinal)))
                    diagnostics.Add(ScriptDiagnosticFactory.Warning("authoring", "Use `doc` for the active Revit document. `Document` is the Autodesk.Revit.DB.Document type.", entry));
                diagnostics.Add(ScriptDiagnosticFactory.Warning("authoring", AuthoringShapeHint, entry));
                return Finish(ScriptExecutionStatus.CompilationFailed);
            }

            stage = "instantiate";
            cancellation.Token.ThrowIfCancellationRequested();
            script = scope.LoadScriptAssembly(compiled.AssemblyBytes);
            var names = this._entryPointResolver.ResolveEntryPointContainerTypeNames(sources);
            var type = names.Count == 1 ? script.GetType(names[0]) : null;
            if (type is null || type.IsAbstract || !typeof(PeScriptContainer).IsAssignableFrom(type) ||
                (inline && script.GetTypes().Count(t => !t.IsAbstract && typeof(PeScriptContainer).IsAssignableFrom(t)) > 1)) {
                diagnostics.Add(ScriptDiagnosticFactory.Error(stage, names.Count == 0
                    ? $"No non-abstract PeScriptContainer type was found in {entry}."
                    : $"Multiple PeScriptContainer types or an invalid entry point in {entry}: {string.Join(", ", names)}.", entry));
                diagnostics.Add(ScriptDiagnosticFactory.Warning("authoring", AuthoringShapeHint, entry));
                return Finish(ScriptExecutionStatus.Rejected);
            }

            RequireTargetLifetime(ui, document);
            var active = ui.ActiveUIDocument;
            var uidoc = document != null && active?.Document.Equals(document) == true ? active : null;
            context = new RevitScriptContext(ui, uidoc, document, uidoc?.Selection.GetElementIds().ToList() ?? [],
                version, output.Artifacts, cancellation.Token, output.WriteLine, notificationSink, request.Input, directory);
            stage = "runtime";
            typeName = type.FullName;

            if (envelopeOptions is not null) {
                (envelopeDiagnostics, violationCode, violationMessage) = ExecuteContainerUnderEnvelope(
                    type,
                    context,
                    envelopeOptions,
                    cancellation,
                    output,
                    diagnostics
                );
            } else {
                ExecuteContainer(type, context, request, cancellation, output, diagnostics, within);
            }

            return Finish(diagnostics.Any(d => d.Severity == ScriptDiagnosticSeverity.Error)
                ? ScriptExecutionStatus.RuntimeFailed : ScriptExecutionStatus.Succeeded);
        } catch (OperationCanceledException) when (cancellation.Token.IsCancellationRequested) {
            var message = cancellation.IsTimeout ? $"The script ran past its {cancellation.TimeoutSeconds} second limit and was stopped."
                : "The script was stopped.";
            diagnostics.Insert(0, ScriptDiagnosticFactory.Error("cancel", message, typeName));
            return Finish(cancellation.IsTimeout ? ScriptExecutionStatus.TimedOut : ScriptExecutionStatus.Cancelled);
        } catch (Exception ex) {
            if (ex is ArgumentException { ParamName: PodManifest.DiagnosticStage }) stage = PodManifest.DiagnosticStage;
            Log.Warning(ex, "Script {ExecutionId} threw at {Stage}", executionId, stage);
            diagnostics.Insert(0, stage is "runtime" or "instantiate"
                ? ScriptDiagnosticFactory.FromException(stage, ex, script, typeName)
                : ScriptDiagnosticFactory.Error(stage, ex.Message, typeName));
            return Finish(stage switch {
                "normalize" or PodManifest.DiagnosticStage => ScriptExecutionStatus.Rejected,
                "resolve" => ScriptExecutionStatus.ReferenceResolutionFailed,
                "compile" => ScriptExecutionStatus.CompilationFailed,
                _ => ScriptExecutionStatus.RuntimeFailed
            });
        }
    }

    private static (RunEnvelopeDiagnostics Diagnostics, string? ViolationCode, string? ViolationMessage) ExecuteContainerUnderEnvelope(
        Type type,
        RevitScriptContext context,
        RunEnvelopeOptions options,
        ScriptCancellationScope cancellation,
        ScriptOutputSink output,
        List<ScriptDiagnostic> diagnostics
    ) {
        using var console = output.CreateConsoleCaptureScope();
        var application = context.App.Application;
        var document = context.Document;
        var modifiable = application.Documents.Cast<Document>().Where(doc => doc.IsModifiable).ToList();
        OperationMonitor.Attach(application);
        using var window = OperationMonitor.Watch(idsOf: document, within: options.Within);
        var report = new ScriptReport(window, diagnostics, document);
        context.ObserveFailure = (accessor, failure) => report.Observe(accessor, true, failure);
        application.FailuresProcessing += report.OnFailures;

        RunEnvelopeResult<bool>? envelopeResult = null;
        var finished = false;
        try {
            envelopeResult = RunEnvelope.Execute(
                application,
                document,
                options with { Within = options.Within, ExternalWindow = window },
                _ => {
                    cancellation.StartExecution();
                    cancellation.Token.ThrowIfCancellationRequested();
                    var script = (PeScriptContainer)Activator.CreateInstance(type)!;
                    script.Context = context;
                    script.Execute();
                    return true;
                }
            );
            finished = envelopeResult.Succeeded;
            if (envelopeResult.ViolationCode is not null)
                diagnostics.Add(new ScriptDiagnostic("envelope", ScriptDiagnosticSeverity.Error, envelopeResult.ViolationMessage ?? envelopeResult.ViolationCode, null, envelopeResult.ViolationCode));
            return (envelopeResult.Diagnostics, envelopeResult.ViolationCode, envelopeResult.ViolationMessage);
        } finally {
            application.FailuresProcessing -= report.OnFailures;
            if (envelopeResult is not null) {
                foreach (var (_, message) in envelopeResult.Dialogs)
                    diagnostics.Add(ScriptDiagnosticFactory.Warning("dialog", message));
            }
            foreach (var (error, message) in context.TransactionMessages)
                diagnostics.Add(error ? ScriptDiagnosticFactory.Warning("transaction", message) : ScriptDiagnosticFactory.Info("transaction", message));
            foreach (Document open in application.Documents)
                if (open.IsModifiable && !modifiable.Any(before => before.IsValidObject && before.Equals(open)))
                    diagnostics.Add(ScriptDiagnosticFactory.Error("transaction",
                        $"The script ended with a transaction still open on '{open.Title}'. Use a using block for every transaction."));
            report.Finish(output, options.Mode != RunMode.Commit, !finished || diagnostics.Any(d => d.Severity == ScriptDiagnosticSeverity.Error));
        }
    }

    private static void ExecuteContainer(Type type, RevitScriptContext context, ExecuteRevitScriptRequest request,
        ScriptCancellationScope cancellation, ScriptOutputSink output, List<ScriptDiagnostic> diagnostics, OperationScope? within) {
        using var console = output.CreateConsoleCaptureScope();
        var application = context.App.Application;
        var document = context.Document;
        var modifiable = application.Documents.Cast<Document>().Where(doc => doc.IsModifiable).ToList();
        OperationMonitor.Attach(application);
        using var window = OperationMonitor.Watch(idsOf: document, within: within);
        var report = new ScriptReport(window, diagnostics, document);
        var dialogs = new List<(bool IsError, string Message)>();
        bool Run() {
            cancellation.StartExecution();
            cancellation.Token.ThrowIfCancellationRequested();
            var script = (PeScriptContainer)Activator.CreateInstance(type)!;
            script.Context = context;
            script.Execute();
            return true;
        }
        bool Work() => request.Rollback ? window.Preview(Run) : Run();

        context.ObserveFailure = (accessor, failure) => report.Observe(accessor, true, failure);
        application.FailuresProcessing += report.OnFailures;
        var finished = false;
        try {
            finished = request.SuppressDialogs ? RevitDialogs.NoModal(dialogs, Work) : Work();
        } finally {
            application.FailuresProcessing -= report.OnFailures;
            foreach (var (_, message) in dialogs) diagnostics.Add(ScriptDiagnosticFactory.Warning("dialog", message));
            foreach (var (error, message) in context.TransactionMessages)
                diagnostics.Add(error ? ScriptDiagnosticFactory.Warning("transaction", message) : ScriptDiagnosticFactory.Info("transaction", message));
            foreach (Document open in application.Documents)
                if (open.IsModifiable && !modifiable.Any(before => before.IsValidObject && before.Equals(open)))
                    diagnostics.Add(ScriptDiagnosticFactory.Error("transaction",
                        $"The script ended with a transaction still open on '{open.Title}'. Use a using block for every transaction."));
            report.Finish(output, request.Rollback, !finished || diagnostics.Any(d => d.Severity == ScriptDiagnosticSeverity.Error));
        }
    }

    private ScriptSourceSet MaterializeInlineSnippet(string scriptContent, string? sourceName, string executionId) {
        if (System.Text.Encoding.UTF8.GetByteCount(scriptContent) > MaxInlineSourceBytes)
            throw new ArgumentException("Inline scriptContent may not exceed 256 KiB.", nameof(scriptContent));

        sourceName = string.IsNullOrWhiteSpace(sourceName) ? "InlineSnippet.cs" : Path.GetFileName(sourceName);
        if (!sourceName.EndsWith(".cs", StringComparison.OrdinalIgnoreCase))
            sourceName += ".cs";

        var normalizedContent = this._entryPointResolver.WrapStatementBody(scriptContent);
        this.PersistInlineTrace(normalizedContent, sourceName, executionId);

        return new ScriptSourceSet([
            new ScriptSourceFile(
                sourceName,
                normalizedContent
            )
        ], sourceName);
    }

    private void PersistInlineTrace(string scriptContent, string sourceName, string executionId) {
        try {
            var traceDirectory = RevitScriptingStorageLocations.ResolveInlineTraceDirectory();
            Directory.CreateDirectory(traceDirectory);

            var timestamp = DateTimeOffset.UtcNow.ToString("yyyyMMdd-HHmmss-fff");
            var fileName = $"{timestamp}-{SanitizeFileName(executionId)}-{SanitizeFileName(sourceName)}";
            File.WriteAllText(Path.Combine(traceDirectory, fileName), scriptContent);
            TrimInlineTraces(traceDirectory);
        } catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or NotSupportedException) {
            Log.Warning(ex, "Failed to persist inline script trace.");
        }
    }

    private static void TrimInlineTraces(string traceDirectory) {
        var traces = Directory.GetFiles(traceDirectory, "*.cs")
            .Select(path => new FileInfo(path))
            .OrderByDescending(file => file.CreationTimeUtc)
            .ThenByDescending(file => file.Name, StringComparer.OrdinalIgnoreCase)
            .Skip(50)
            .ToList();

        foreach (var trace in traces) {
            try {
                trace.Delete();
            } catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or NotSupportedException) {
                Log.Warning(ex, "Failed to trim inline script trace {TracePath}.", trace.FullName);
            }
        }
    }

    private static string SanitizeFileName(string value) {
        var sanitized = new string(value.Select(ch => Path.GetInvalidFileNameChars().Contains(ch) ? '-' : ch).ToArray());
        return string.IsNullOrWhiteSpace(sanitized) ? "inline" : sanitized;
    }

    private static void RequireTargetLifetime(UIApplication uiApplication, Document? document) {
        if (document is not null && (!document.IsValidObject ||
            !uiApplication.Application.Documents.Cast<Document>().Any(open => open.Equals(document))))
            throw new ArgumentException("The supplied script document lifetime is no longer open.");
    }
}
