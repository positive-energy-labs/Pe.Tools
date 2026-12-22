using System.ComponentModel;
using Newtonsoft.Json;
using Newtonsoft.Json.Converters;
using Newtonsoft.Json.Linq;

namespace Pe.Shared.HostContracts.Scripting;

public record ScriptWorkspaceBootstrapRequest(
    string WorkspaceKey = "default"
);

[Description("Bootstrap output. ProductAgentsPath and MachinePropsPath are machine state outside every home. The workspace paths belong to the Pod in its content home.")]
public record ScriptWorkspaceBootstrapData(
    string WorkspaceKey,
    string ProductHomePath,
    string ProductAgentsPath,
    string WorkspaceRootPath,
    string WorkspaceAgentsPath,
    string WorkspaceReadmePath,
    string ProjectFilePath,
    string PodManifestPath,
    string MachinePropsPath,
    string RevitVersion,
    string TargetFramework,
    string RuntimeAssemblyPath,
    List<string> GeneratedFiles
);

[Description("WorkspaceKey selects a Pod when SourceBundle is absent. Native execution uses the captured manifest ID and the directory supplied by the host. Scripts own their transactions.")]
public record ExecuteRevitScriptRequest(
    string? ScriptContent = null,
    string? SourcePath = null,
    string WorkspaceKey = "default",
    string? SourceName = null,
    int TimeoutSeconds = 600,
    ScriptPodSourceBundle? SourceBundle = null,
    JObject? Input = null,
    [property: Description("Answer Revit dialogs during unattended execution.")]
    bool SuppressDialogs = true,
    [property: Description("Preview changes in a rollback group on the writable target document only. Changes to other documents and files can persist.")]
    bool Rollback = false,
    string? PodDirectory = null
);

public record ScriptPodSourceFile(string Path, string BytesBase64);

public record ScriptPodSourceBundle(List<ScriptPodSourceFile> Files);

public record ScriptArtifactData(
    string Name,
    string RelativePath,
    string FullPath,
    string ContentType,
    long SizeBytes
);

public record ExecuteRevitScriptData(
    ScriptExecutionStatus Status,
    string Output,
    List<ScriptDiagnostic> Diagnostics,
    string RevitVersion,
    string TargetFramework,
    string? ContainerTypeName,
    string ExecutionId,
    List<ScriptArtifactData>? Artifacts = null,
    object? Data = null,
    PodReceipt? Attribution = null,
    ScriptChanges? Changes = null,
    [property: Description("Failures Revit raised during execution and their outcomes. Null when the script never started.")]
    List<ScriptFailure>? Failures = null
);

[Description("Element ids of one kind of change. `Ids` holds at most 2,000 and `Total` counts them all.")]
public record ScriptChangedIds(List<long> Ids, int Total);

[Description("Net element changes observed in the target document. Kept is false after confirmed rollback and null when retention is uncertain. Commits can survive failure or cancellation. OtherDocuments reports changes in other documents separately.")]
public record ScriptChanges(
    ScriptChangedIds Added,
    ScriptChangedIds Modified,
    ScriptChangedIds Deleted,
    List<string> Transactions,
    bool? Kept,
    string Summary,
    string? Undo = null,
    string? Ungrouped = null,
    bool Overlapped = false,
    string? DocumentKey = null,
    List<ScriptDocumentChange>? OtherDocuments = null,
    string? OpenId = null
);

[Description("Observed transactions and element counts in another document. A null Kept means the final state is uncertain.")]
public record ScriptDocumentChange(string? DocumentKey, string? OpenId, string Title, List<string> Transactions,
    int Added, int Modified, int Deleted, bool? Kept);

[Description("What became of a failure Revit raised during a script run.")]
[JsonConverter(typeof(StringEnumConverter))]
public enum ScriptFailureOutcome {
    RolledBack,
    Dismissed,
    Committed,
    Unknown
}

[Description("One failure in Revit's words. DefinitionId is the Revit failure definition GUID. Severity is Warning, Error or DocumentCorruption.")]
public record ScriptFailure(
    string Message,
    string Severity,
    string DefinitionId,
    List<long> ElementIds,
    string Transaction,
    ScriptFailureOutcome Outcome,
    string? DocumentKey = null
);

[Description("Source of a run. A saved member, a supplied draft or operation input without a member.")]
[JsonConverter(typeof(StringEnumConverter))]
public enum PodRunOrigin {
    SavedMember,
    SuppliedDraft,
    Operation
}

[Description("A run's settled outcome. Cancellation does not establish rollback.")]
[JsonConverter(typeof(StringEnumConverter))]
public enum PodRunOutcome {
    Succeeded,
    Failed,
    Cancelled
}

[Description("The run's source, outcome and outputs. Only a saved member carries MemberSha256. A supplied draft records its own bytes and hash in input.json. Operation input names no member.")]
public sealed record PodReceipt {
    private PodReceipt(string? podId, string? memberPath, string? memberSha256, PodRunOrigin origin,
        string operation, string? planHash, PodRunOutcome outcome, List<string> outputs, string? reason) {
        (this.PodId, this.MemberPath, this.MemberSha256, this.Origin) = (podId, memberPath, memberSha256, origin);
        (this.Operation, this.PlanHash, this.Outcome, this.Outputs, this.Reason) = (operation, planHash, outcome, outputs, reason);
    }

    public string? PodId { get; }
    public string? MemberPath { get; }
    public string? MemberSha256 { get; }
    public PodRunOrigin Origin { get; }
    public string Operation { get; init; }
    public string? PlanHash { get; init; }
    public PodRunOutcome Outcome { get; init; }
    public List<string> Outputs { get; init; }
    private readonly string? _reason;
    public string? Reason { get => this._reason; init => this._reason = value is "" ? null : value; }

    public static PodReceipt ForSavedMember(string? podId, string path, string sha256, string operation,
        string? planHash, PodRunOutcome outcome, List<string> outputs, string? reason) =>
        new(podId, path, sha256, PodRunOrigin.SavedMember, operation, planHash, outcome, outputs, reason);

    public static PodReceipt ForOperation(string? podId, string operation, string? planHash,
        PodRunOutcome outcome, List<string> outputs, string? reason) =>
        new(podId, null, null, PodRunOrigin.Operation, operation, planHash, outcome, outputs, reason);

    public static PodReceipt ForSource(PodCapturedSourceData root, string operation, string? planHash, PodRunOutcome outcome, List<string> outputs, string? reason) =>
        root.Origin switch {
            PodRunOrigin.SavedMember => ForSavedMember(root.Id, root.Path, root.Sha256, operation, planHash, outcome, outputs, reason),
            PodRunOrigin.SuppliedDraft => new(root.Id, null, null, root.Origin, operation, planHash, outcome, outputs, reason),
            _ => throw new ArgumentException("A captured source must be a saved member or supplied draft.", nameof(root))
        };
}

public record PodMemberComposeRequest(string? Pod, string Path, string? Content = null, PodCapturedSourceData? Source = null);

public record PodMemberComposeData(string? Composed, PodCapturedSourceData Source, List<ScriptDiagnostic> Diagnostics, List<PodConsumedSourceData> Dependencies);

public record PodCapturedSourceData(
    string? Id,
    [property: JsonProperty(Required = Required.Always)] string Path,
    [property: JsonProperty(Required = Required.Always)] string Sha256,
    [property: JsonProperty(Required = Required.Always)] string BytesBase64,
    [property: JsonProperty(Required = Required.Always)] PodRunOrigin Origin);

public record PodConsumedSourceData(
    [property: JsonProperty(Required = Required.Always)] string Id,
    [property: JsonProperty(Required = Required.Always)] string Path,
    [property: JsonProperty(Required = Required.Always)] string Sha256,
    [property: JsonProperty(Required = Required.Always)] string BytesBase64);

[JsonConverter(typeof(StringEnumConverter))]
public enum ScriptExecutionStatus {
    Succeeded,
    ReferenceResolutionFailed,
    CompilationFailed,
    RuntimeFailed,
    Rejected,
    Cancelled,
    TimedOut
}

[JsonConverter(typeof(StringEnumConverter))]
public enum ScriptDiagnosticSeverity {
    Info,
    Warning,
    Error
}

public record ScriptDiagnostic(
    string Stage,
    ScriptDiagnosticSeverity Severity,
    string Message,
    string? Source = null
);
