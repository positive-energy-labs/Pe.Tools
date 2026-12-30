using System.Diagnostics;
using System.Reflection;
using System.Text.Json;
using Newtonsoft.Json;
using PeSdk.Operator;
using PeSdk.Public.Claims;
using PeSdk.Public.Identity;
using PeSdk.Public.Launch;
using PeSdk.Public.Operations;
using PeSdk.Public.Serialization;
using PeSdk.Public.Ui;
using PeSdk.Public.Wire;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.RevitData.Serialization;
using JsonSerializer = System.Text.Json.JsonSerializer;

var cli = ParseArgs(args);
var stateRootArg = cli.GetValueOrDefault("state-root")
    ?? throw new ArgumentException("--state-root is required.");
var stateRoot = Path.GetFullPath(stateRootArg);
var launchId = cli.GetValueOrDefault("launch-id") ?? ("l-loopback-" + Guid.NewGuid().ToString("N")[..8]);
var pipeName = cli.GetValueOrDefault("pipe-name") ?? $"pe_loopback_{Guid.NewGuid():N}";
var custody = cli.GetValueOrDefault("custody") ?? SessionCustody.Operator;
var buildStamp = cli.GetValueOrDefault("build-stamp") ?? "loopback-seam";
var lane = cli.GetValueOrDefault("lane") ?? "dev";

Directory.CreateDirectory(stateRoot);
var shortId = launchId.Length > 12 ? launchId[^12..] : launchId;
var startupDir = Path.Combine(stateRoot, "s", shortId);
var journalDir = Path.Combine(stateRoot, "j", shortId);
Directory.CreateDirectory(startupDir);
Directory.CreateDirectory(journalDir);
var startupLogPath = Path.Combine(startupDir, "startup.log");
var journalPath = Path.Combine(journalDir, "journal.0000.txt");
File.WriteAllText(startupLogPath, $"[{DateTimeOffset.UtcNow:O}] loopback-started launch={launchId} pipe={pipeName}\n");
File.WriteAllText(journalPath, $"' loopback journal launch={launchId}\n");

var productId = new ProductId("Pe.Tools", "PeTools", "Pe.Tools");
var agentId = AgentId.New(productId.Slug).Value;
using var proc = Process.GetCurrentProcess();
var processIdentity = ProcessCustody.Default.Capture(proc);

var initialDocKey = "file:aaaaaaaaaaaaaaaaaaaaaaaa";
var openIncarnationId = OpenFence.NewIncarnationId();
var linkObs = new LinkedSourceObservation(
    LinkTypeId: 777,
    LinkName: "ArchLink.rvt",
    TargetPath: "/models/ArchLink.rvt",
    CentralModelPath: "/central/ArchLink.rvt",
    Status: "Loaded",
    IsLoaded: true,
    VersionKnown: true,
    DocumentVersionGuid: "11111111-2222-3333-4444-555555555555",
    NumberOfSaves: 4,
    Transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

var stateLock = new object();
var activeDoc = BuildDoc(initialDocKey, openIncarnationId, 1, 1, "/models/Hospital.rvt", "Hospital.rvt", savedRevision: 1, numberOfSaves: 2, linkObs);
var events = new EventRingBuffer();
var claimStore = new FileOpClaimStore(stateRoot);
var catalog = new PeOperationCatalog();

catalog.Register(new LambdaHandler(
    new PeOperationDescriptor("revit.context.summary", EffectClass.ReadOnly, "Loopback context summary", RequiresFence: false),
    ctx => {
        TrackedDocumentSummary snap;
        lock (stateLock) snap = activeDoc;
        return PeOperationOutcome.Committed(
            JsonSerializer.Serialize(new { activeDocument = snap.Key.Id, revision = snap.Fence.RevisionSequence }),
            EffectKnowledge.None);
    }));

catalog.Register(new LambdaHandler(
    new PeOperationDescriptor("revit.apply.parameter-values", EffectClass.DocumentMutating, "Loopback mutating apply", RequiresFence: true),
    ctx => {
        if (ctx.ExpectedFence is null) {
            return PeOperationOutcome.Rejected(new PeError(PeErrorCodes.FenceRequired, "Mutating op requires expectedFence.", false));
        }
        TrackedDocumentSummary updated;
        lock (stateLock) {
            if (!ctx.ExpectedFence.Matches(activeDoc.Fence)) {
                return PeOperationOutcome.Rejected(new PeError(PeErrorCodes.DocFenceMismatch, "Fence mismatch.", false));
            }
            activeDoc = BuildDoc(
                activeDoc.Key.Id,
                activeDoc.Fence.OpenIncarnationId,
                activeDoc.Fence.OpenSequence,
                activeDoc.Fence.RevisionSequence + 1,
                activeDoc.Key.ModelPath ?? "/models/Hospital.rvt",
                activeDoc.Key.Title ?? "Hospital.rvt",
                activeDoc.Basis?.SavedRevision,
                activeDoc.Basis?.NumberOfSaves,
                linkObs,
                activeDoc.Fence.KeyEpoch);
            updated = activeDoc;
        }
        events.Publish(SseEventTypes.DocChanged, productId.Id, agentId, PeWireJson.Serialize(updated));
        var payload = JsonSerializer.Serialize(new {
            applied = true,
            documentKeyId = updated.Key.Id,
            revision = updated.Fence.RevisionSequence,
            constraints = ctx.Constraints is null ? null : new {
                ctx.Constraints.AllowCentralWrite,
                ctx.Constraints.LinksPolicy,
                ctx.Constraints.UnsyncedPolicy,
                ctx.Constraints.ExtraJson
            }
        });
        return PeOperationOutcome.Committed(payload, EffectKnowledge.Confirmed);
    }));

catalog.Register(new LambdaHandler(
    new PeOperationDescriptor("scripting.execute", EffectClass.DocumentMutating, "Loopback script runner", RequiresFence: true),
    ctx => {
        if (ctx.ExpectedFence is null) {
            return PeOperationOutcome.Rejected(new PeError(PeErrorCodes.FenceRequired, "scripting.execute requires expectedFence.", false));
        }
        var mode = "succeeded";
        if (!string.IsNullOrWhiteSpace(ctx.InputJson)) {
            using var doc = JsonDocument.Parse(ctx.InputJson);
            if (doc.RootElement.TryGetProperty("mode", out var modeEl) && modeEl.ValueKind == JsonValueKind.String) {
                mode = modeEl.GetString() ?? "succeeded";
            }
        }
        var status = mode switch {
            "compile_error" => ScriptExecutionStatus.CompilationFailed,
            "timed_out" => ScriptExecutionStatus.TimedOut,
            "runtime_failed" => ScriptExecutionStatus.RuntimeFailed,
            "rejected" => ScriptExecutionStatus.Rejected,
            "cancelled" => ScriptExecutionStatus.Cancelled,
            _ => ScriptExecutionStatus.Succeeded
        };
        var scriptData = new ExecuteRevitScriptData(
            status,
            $"loopback:{mode}",
            status == ScriptExecutionStatus.Succeeded
                ? []
                : [new ScriptDiagnostic("compile", ScriptDiagnosticSeverity.Error, $"Simulated {mode}", Code: status == ScriptExecutionStatus.CompilationFailed ? "CS0104" : null)],
            "2026",
            "net10.0",
            null,
            ctx.RequestId);
        var resultJson = JsonConvert.SerializeObject(scriptData, RevitDataJson.Wire);
        if (status == ScriptExecutionStatus.Succeeded) {
            return PeOperationOutcome.Committed(resultJson, EffectKnowledge.Confirmed);
        }
        if (status == ScriptExecutionStatus.Cancelled) {
            return new PeOperationOutcome(OpVerdict.Cancelled, EffectKnowledge.Unchanged, resultJson,
                new PeError(PeErrorCodes.Cancelled, $"Simulated {mode}", false));
        }
        var code = status switch {
            ScriptExecutionStatus.TimedOut => PeErrorCodes.Timeout,
            ScriptExecutionStatus.CompilationFailed => "SCRIPT_COMPILATION_FAILED",
            ScriptExecutionStatus.Rejected => "SCRIPT_REJECTED",
            _ => "SCRIPT_RUNTIME_FAILED"
        };
        return new PeOperationOutcome(OpVerdict.Failed, EffectKnowledge.Unchanged, resultJson,
            new PeError(code, ScriptFailureText.Of(scriptData), false));
    }));

catalog.Register(new LambdaHandler(
    new PeOperationDescriptor("docs.save", EffectClass.DocumentMutating, "Loopback docs.save", RequiresFence: true),
    ctx => {
        if (ctx.ExpectedFence is null) {
            return PeOperationOutcome.Rejected(new PeError(PeErrorCodes.FenceRequired, "docs.save requires expectedFence.", false));
        }
        string targetPath = "/models/Hospital_SavedAs.rvt";
        string mode = "save-as";
        if (!string.IsNullOrWhiteSpace(ctx.InputJson)) {
            using var doc = JsonDocument.Parse(ctx.InputJson);
            if (doc.RootElement.TryGetProperty("targetPath", out var t) && t.ValueKind == JsonValueKind.String)
                targetPath = t.GetString() ?? targetPath;
            if (doc.RootElement.TryGetProperty("mode", out var m) && m.ValueKind == JsonValueKind.String)
                mode = m.GetString() ?? mode;
        }
        TrackedDocumentSummary before;
        TrackedDocumentSummary after;
        lock (stateLock) {
            before = activeDoc;
            if (!ctx.ExpectedFence.Matches(before.Fence)) {
                return PeOperationOutcome.Rejected(new PeError(PeErrorCodes.DocFenceMismatch, "Stale fence on docs.save.", false));
            }
            var newKey = mode == "save-as" ? "file:bbbbbbbbbbbbbbbbbbbbbbbb" : before.Key.Id;
            var newRev = before.Fence.RevisionSequence + 1;
            var newKeyEpoch = mode == "save-as" ? before.Fence.KeyEpoch + 1 : before.Fence.KeyEpoch;
            after = BuildDoc(
                newKey,
                before.Fence.OpenIncarnationId,
                before.Fence.OpenSequence,
                newRev,
                targetPath,
                Path.GetFileName(targetPath),
                savedRevision: newRev,
                numberOfSaves: (before.Basis?.NumberOfSaves ?? 0) + 1,
                linkObs,
                newKeyEpoch);
            activeDoc = after;
        }
        if (mode == "save-as") {
            events.Publish(SseEventTypes.DocChanged, productId.Id, agentId, PeWireJson.Serialize(after));
            var lineage = new DocumentLineageEvent(
                Kind: "saved_as",
                Document: after,
                RemovedOpenIds: null,
                Reason: "save-as",
                PreviousDocumentKeyId: before.Key.Id,
                PreviousFence: before.Fence);
            events.Publish(SseEventTypes.DocLineage, productId.Id, agentId, PeWireJson.Serialize(lineage));
        } else {
            events.Publish(SseEventTypes.DocChanged, productId.Id, agentId, PeWireJson.Serialize(after));
        }
        var saveResult = new DocsSaveResult(after.Key.Id, mode, true, false, after, targetPath);
        return PeOperationOutcome.Committed(PeWireJson.Serialize(saveResult), EffectKnowledge.Confirmed);
    }));

catalog.Register(new LambdaHandler(
    new PeOperationDescriptor("family.temporary.acquire", EffectClass.SessionMutating, "Loopback temporary family acquire", RequiresFence: true),
    ctx => {
        if (ctx.ExpectedFence is null) {
            return PeOperationOutcome.Rejected(new PeError(PeErrorCodes.FenceRequired, "family.temporary.acquire requires expectedFence.", false));
        }
        TrackedDocumentSummary snap;
        lock (stateLock) {
            snap = activeDoc;
            if (!ctx.ExpectedFence.Matches(snap.Fence)) {
                return PeOperationOutcome.Rejected(new PeError(PeErrorCodes.DocFenceMismatch, "Temporary acquire fence mismatch.", false));
            }
        }
        string? acqId = null;
        if (!string.IsNullOrWhiteSpace(ctx.InputJson)) {
            using var doc = JsonDocument.Parse(ctx.InputJson);
            if (doc.RootElement.TryGetProperty("acquisitionId", out var a) && a.ValueKind == JsonValueKind.String)
                acqId = a.GetString();
        }
        var payload = JsonSerializer.Serialize(new {
            acquisitionId = acqId ?? "acq-1",
            status = "held",
            document = new {
                key = snap.Key.Id,
                fence = new {
                    incarnationId = snap.Fence.OpenIncarnationId,
                    openId = snap.Fence.OpenSequence.ToString(System.Globalization.CultureInfo.InvariantCulture),
                    keyEpoch = snap.Fence.KeyEpoch
                }
            },
            recoveryId = "handle-1",
            detail = (string?)null,
            recordedStatus = "held"
        });
        return PeOperationOutcome.Committed(payload, EffectKnowledge.Confirmed);
    }));

catalog.Register(new LambdaHandler(
    new PeOperationDescriptor("document.temporary.release", EffectClass.SessionMutating, "Loopback temporary release", RequiresFence: true),
    ctx => {
        if (ctx.ExpectedFence is null) {
            return PeOperationOutcome.Rejected(new PeError(PeErrorCodes.FenceRequired, "document.temporary.release requires expectedFence.", false));
        }
        TrackedDocumentSummary snap;
        lock (stateLock) {
            snap = activeDoc;
            if (!ctx.ExpectedFence.Matches(snap.Fence)) {
                return PeOperationOutcome.Rejected(new PeError(PeErrorCodes.DocFenceMismatch, "Temporary release fence mismatch.", false));
            }
        }
        string? acqId = null;
        string? bodyKey = null;
        string? bodyInc = null;
        string? bodyOpen = null;
        if (!string.IsNullOrWhiteSpace(ctx.InputJson)) {
            using var doc = JsonDocument.Parse(ctx.InputJson);
            if (doc.RootElement.TryGetProperty("acquisitionId", out var a) && a.ValueKind == JsonValueKind.String)
                acqId = a.GetString();
            if (doc.RootElement.TryGetProperty("expectedFence", out var ef) && ef.ValueKind == JsonValueKind.Object) {
                if (ef.TryGetProperty("key", out var k) && k.ValueKind == JsonValueKind.String)
                    bodyKey = k.GetString();
                if (ef.TryGetProperty("fence", out var f) && f.ValueKind == JsonValueKind.Object) {
                    if (f.TryGetProperty("incarnationId", out var inc) && inc.ValueKind == JsonValueKind.String)
                        bodyInc = inc.GetString();
                    if (f.TryGetProperty("openId", out var op) && op.ValueKind == JsonValueKind.String)
                        bodyOpen = op.GetString();
                }
            }
        }
        if (bodyKey != snap.Key.Id
            || bodyInc != snap.Fence.OpenIncarnationId
            || bodyOpen != snap.Fence.OpenSequence.ToString(System.Globalization.CultureInfo.InvariantCulture)) {
            return PeOperationOutcome.Rejected(new PeError(PeErrorCodes.DocFenceMismatch, "Temporary release body fence does not match active document.", false));
        }
        var payload = JsonSerializer.Serialize(new {
            acquisitionId = acqId ?? "acq-1",
            status = "released",
            document = (object?)null,
            recoveryId = "handle-1",
            reason = (string?)null,
            outcome = "released"
        });
        return PeOperationOutcome.Committed(payload, EffectKnowledge.Confirmed);
    }));

catalog.Register(new LambdaHandler(
    new PeOperationDescriptor("loopback.emit-event", EffectClass.ReadOnly, "Emit synthetic doc.changed", RequiresFence: false),
    ctx => {
        var count = 1;
        if (!string.IsNullOrWhiteSpace(ctx.InputJson)) {
            using var doc = JsonDocument.Parse(ctx.InputJson);
            if (doc.RootElement.TryGetProperty("count", out var c) && c.ValueKind == JsonValueKind.Number && c.TryGetInt32(out var parsed) && parsed > 0) {
                count = Math.Min(parsed, 2000);
            }
        }
        SseEventEnvelope envelope = null!;
        TrackedDocumentSummary updated = null!;
        for (var i = 0; i < count; i++) {
            lock (stateLock) {
                activeDoc = BuildDoc(
                    activeDoc.Key.Id,
                    activeDoc.Fence.OpenIncarnationId,
                    activeDoc.Fence.OpenSequence,
                    activeDoc.Fence.RevisionSequence + 1,
                    activeDoc.Key.ModelPath ?? "/models/Hospital.rvt",
                    activeDoc.Key.Title ?? "Hospital.rvt",
                    activeDoc.Basis?.SavedRevision,
                    activeDoc.Basis?.NumberOfSaves,
                    linkObs,
                    activeDoc.Fence.KeyEpoch);
                updated = activeDoc;
            }
            envelope = events.Publish(SseEventTypes.DocChanged, productId.Id, agentId, PeWireJson.Serialize(updated));
        }
        return PeOperationOutcome.Committed(JsonSerializer.Serialize(new { cursor = envelope.Cursor, revision = updated.Fence.RevisionSequence }), EffectKnowledge.None);
    }));

var sdkVersion = (typeof(AgentServerOptions).Assembly
    .GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion
    ?? typeof(AgentServerOptions).Assembly.GetName().Version?.ToString()
    ?? "0.0.0").Split('+', 2)[0];

var options = new AgentServerOptions(
    productId: productId,
    productVersion: "0.7.54-loopback",
    sdkVersion: sdkVersion,
    launchId: launchId,
    agentId: agentId,
    process: processIdentity,
    runtimeTfm: "net10.0",
    revitMajorYear: 2026,
    revitProductVersion: "26.0.0.0",
    capabilities: [
        ProtocolConstants.CapIpcNamedPipe,
        ProtocolConstants.CapOpsInvoke,
        ProtocolConstants.CapClaimsDurable,
        ProtocolConstants.CapEventsPush,
        ProtocolConstants.CapDocsControl,
        ProtocolConstants.CapAgentShutdown,
    ],
    catalog: catalog,
    claimStore: claimStore,
    eventBuffer: events,
    pipeName: pipeName) {
    Custody = custody,
    Lane = lane,
    BuildStamp = buildStamp,
    IsApiReadyProvider = () => true,
    PingProbeAsync = _ => Task.FromResult(1L),
    ListDocsAsync = _ => {
        lock (stateLock) return Task.FromResult(new DocsListResult([activeDoc], []));
    },
    FenceValidator = expected => {
        lock (stateLock) {
            return (expected.Matches(activeDoc.Fence), activeDoc.Fence);
        }
    }
};

using var server = new NamedPipeAgentServer(options);
server.Start();

var sessionRecord = new SessionRecord(
    LaunchId: launchId,
    RevitMajorYear: 2026,
    RevitProductVersion: "26.0.0.0",
    RuntimeTfm: "net10.0",
    Shape: LaunchShape.Isolated,
    Process: processIdentity,
    StartupDirectory: startupDir,
    JournalPath: journalPath,
    StateRoot: stateRoot,
    Products: [
        new SessionProductRecord(
            ProductId: productId.Id,
            ProductSlug: productId.Slug,
            IntentPath: Path.Combine(startupDir, "intent.json"),
            ReadyReceiptPath: Path.Combine(startupDir, "ready.json"),
            AgentId: agentId,
            PipeName: pipeName)
    ],
    CreatedAtUtc: DateTimeOffset.UtcNow,
    StoppedAtUtc: null,
    State: SessionLifecycleState.Ready,
    DevtoolsPort: null,
    Lane: lane,
    SourceRoot: null,
    InstalledRoot: null,
    BuildStamp: buildStamp,
    Snapshot: false,
    Custody: custody);
SessionStore.Save(sessionRecord);

var readyLine = JsonSerializer.Serialize(new {
    ready = true,
    pipeName,
    launchId,
    agentId,
    custody,
    pid = processIdentity.Pid,
    processStartUtcTicks = processIdentity.StartTimeUtcTicks,
    createdAtUtc = sessionRecord.CreatedAtUtc.ToString("O"),
    docKey = initialDocKey,
    openIncarnationId,
    stateRoot
});
Console.Out.WriteLine(readyLine);
Console.Out.Flush();

var shutdownCts = new CancellationTokenSource();
Console.CancelKeyPress += (_, e) => { e.Cancel = true; shutdownCts.Cancel(); };
AppDomain.CurrentDomain.ProcessExit += (_, _) => shutdownCts.Cancel();

var stdinTask = Task.Run(async () => {
    try {
        while (await Console.In.ReadLineAsync(shutdownCts.Token) is not null) { }
    } catch (OperationCanceledException) { }
    shutdownCts.Cancel();
});

try {
    await Task.Delay(Timeout.InfiniteTimeSpan, shutdownCts.Token);
} catch (OperationCanceledException) { }
await stdinTask.ConfigureAwait(false);

static TrackedDocumentSummary BuildDoc(
    string keyId,
    string incarnationId,
    long openSeq,
    long revSeq,
    string pathName,
    string title,
    long? savedRevision,
    int? numberOfSaves,
    LinkedSourceObservation link,
    int keyEpoch = 0) {
    var key = new DocumentKey(
        Id: keyId,
        Kind: DocumentKind.Project,
        ModelPath: pathName,
        CentralPath: null,
        CloudProjectGuid: null,
        CloudModelGuid: null,
        Title: title,
        IsDetached: false,
        IsWorkshared: false,
        CloudRegion: null,
        IsCentral: false);
    var fence = new OpenFence(keyId, incarnationId, openSeq, revSeq, keyEpoch);
    var opening = new DocumentOpening(keyId, incarnationId, openSeq, title, pathName, false, false, false, false, null);
    var basis = DocumentBasis.Create(
        opening,
        fence,
        savedRevision: savedRevision,
        documentVersionGuid: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        numberOfSaves: numberOfSaves,
        fingerprint: $"fp-{revSeq}",
        linkedSources: [link]);
    return new TrackedDocumentSummary(key, fence, true, DateTimeOffset.UtcNow, basis);
}

static Dictionary<string, string> ParseArgs(string[] argv) {
    var map = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    for (var i = 0; i < argv.Length - 1; i++) {
        if (argv[i].StartsWith("--", StringComparison.Ordinal)) {
            map[argv[i][2..]] = argv[i + 1];
            i++;
        }
    }
    return map;
}

internal sealed class LambdaHandler(PeOperationDescriptor descriptor, Func<IPeOperationContext, PeOperationOutcome> invoke) : IPeOperationHandler {
    public PeOperationDescriptor Descriptor { get; } = descriptor;
    public PeOperationOutcome Execute(IPeOperationContext context) => invoke(context);
}
