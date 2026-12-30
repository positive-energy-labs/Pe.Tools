using Newtonsoft.Json;
using Newtonsoft.Json.Converters;
using Newtonsoft.Json.Linq;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.RevitData;
using System.Reflection;
using System.Runtime.Serialization;
using System.Security.Cryptography;
using System.Text;

namespace Pe.Shared.HostContracts.Run;

[JsonConverter(typeof(StringEnumConverter))]
public enum RunMode { [EnumMember(Value = "read")] Read, [EnumMember(Value = "preview")] Preview, [EnumMember(Value = "commit")] Commit }

[JsonConverter(typeof(StringEnumConverter))]
public enum RunOutcome { [EnumMember(Value = "ok")] Ok, [EnumMember(Value = "refused")] Refused, [EnumMember(Value = "failed")] Failed, [EnumMember(Value = "cancelled")] Cancelled, [EnumMember(Value = "timed_out")] TimedOut }

public sealed record RunWorkspaceOptions(string? WorkspaceKey = null, string? SourcePath = null, string? SourceName = null, ScriptPodSourceBundle? SourceBundle = null, string? PodDirectory = null, int TimeoutSeconds = 600, bool SuppressDialogs = true, bool UseWarmCache = true);
public sealed record RunValidationIssue(string Path, string Code, string Message);
public sealed record RunArtifactHandle(string ArtifactPath, string Sha256, long Bytes);
public sealed record RunError(string Code, string Message, bool Retryable = false, JToken? Detail = null);
public sealed record RunIrreversibleGuardEvent(string EventName, string? DocumentTitle, bool Cancellable, bool Cancelled, string? Error = null);
public sealed record RunRollbackResidue(long ElementId, string? UniqueId, string Kind, string Detail);
public sealed record OuterTransactionGroupDecision(bool OpenGroup, bool AssimilateOnSuccess, string? SkipReason);
public sealed record PostRollbackEvaluation(bool Restored, IReadOnlyList<string> Checks, IReadOnlyList<RunRollbackResidue> Residue);
public sealed record PreviewRefusal(string Code, string Message);

public sealed record RunEnvelopeDiagnostics(
    RunMode Mode, bool OuterTransactionGroupOpened, bool OuterTransactionGroupSkipped, string? SkipReason,
    bool? Assimilated, bool? RolledBack, bool RecoveryUncertain, bool? PostRollbackRestored,
    IReadOnlyList<string> PostRollbackChecks, IReadOnlyList<RunRollbackResidue> PostRollbackResidue,
    bool ReadModeMutationBlocked, bool IrreversibleGuardAttached, IReadOnlyList<RunIrreversibleGuardEvent> BlockedIrreversibleEvents) {
    public static RunEnvelopeDiagnostics Skipped(RunMode mode, string reason = "not-started") =>
        new(mode, false, true, reason, null, null, false, null, [], [], false, false, []);
}

public sealed record RunRequest(
    string? Source = null, string? Member = null, JToken? Input = null, RunMode Mode = RunMode.Read,
    bool AllowIrreversible = false, IReadOnlyList<string>? OptIn = null, RunWorkspaceOptions? Workspace = null) {
    public bool IsSourceRun => !string.IsNullOrWhiteSpace(this.Source) || !string.IsNullOrWhiteSpace(this.Workspace?.SourcePath);
    public bool IsMemberRun => !string.IsNullOrWhiteSpace(this.Member);

    public IReadOnlyList<RunValidationIssue> Validate() {
        var issues = new List<RunValidationIssue>();
        bool hasInline = !string.IsNullOrWhiteSpace(this.Source), hasPod = !string.IsNullOrWhiteSpace(this.Workspace?.SourcePath), hasMember = !string.IsNullOrWhiteSpace(this.Member);
        if (!Enum.IsDefined(typeof(RunMode), this.Mode))
            issues.Add(new("$.mode", "INVALID_MODE", $"Unsupported run mode '{this.Mode}'. Expected read, preview, or commit."));
        if (!hasInline && !hasPod && !hasMember)
            issues.Add(new("$", "RUN_TARGET_REQUIRED", "Specify exactly one of 'source' (or 'workspace.sourcePath') or 'member'."));
        else if (hasMember && (hasInline || hasPod))
            issues.Add(new("$", "RUN_TARGET_AMBIGUOUS", "Specify either 'source' or 'member', not both."));
        else if (hasInline && hasPod)
            issues.Add(new("$", "RUN_SOURCE_AMBIGUOUS", "Specify either inline 'source' or 'workspace.sourcePath', not both."));
        if (hasMember && !CsMemberId.IsValid(this.Member!))
            issues.Add(new("$.member", "INVALID_MEMBER_ID", $"Member ID '{this.Member}' must be a canonical 'cs:<TypePath>.<Method>' identifier with no arity."));
        if (this.AllowIrreversible && this.Mode != RunMode.Commit)
            issues.Add(new("$.allowIrreversible", "ALLOW_IRREVERSIBLE_REQUIRES_COMMIT", "'allowIrreversible' is only valid when mode is 'commit'."));
        if (this.Workspace is { TimeoutSeconds: < 0 })
            issues.Add(new("$.workspace.timeoutSeconds", "INVALID_TIMEOUT", "'workspace.timeoutSeconds' cannot be negative."));
        return issues;
    }

    public void ThrowIfInvalid() {
        var issues = this.Validate();
        if (issues.Count != 0)
            throw BridgeOperationExceptions.BadRequest(issues[0].Message, issues.Select(i => BridgeOperationExceptions.Issue(i.Path, i.Code, i.Message, null)).ToList());
    }
}

public sealed record RunTelemetry(IReadOnlyList<string> ReferencedSymbols, IReadOnlyList<string> RawRevitCalls, IReadOnlyList<string> ExperimentalDiagnostics) {
    public static readonly RunTelemetry Empty = new([], [], []);
    public static RunTelemetry ForMember(CsMemberDescriptor member) =>
        new([member.MemberId], [], member.ExperimentalDiagnosticId is { } id ? [id] : []);
}

public sealed record RunResponse(
    string RunId, RunOutcome Verdict, RunMode Mode, RunEnvelopeDiagnostics Envelope, JToken? Result = null, RunArtifactHandle? ResultArtifact = null,
    string? Output = null, WriteReceipt? Changes = null,
    IReadOnlyList<ScriptDiagnostic>? Diagnostics = null, IReadOnlyList<ScriptFailure>? Failures = null,
    IReadOnlyList<ScriptArtifactData>? Artifacts = null, RunError? Error = null) {
    public IReadOnlyList<string> ReferencedSymbols { get; init; } = [];
    public IReadOnlyList<string> RawRevitCalls { get; init; } = [];
    public IReadOnlyList<string> ExperimentalDiagnostics { get; init; } = [];
    public string EffectiveTier => this.ExperimentalDiagnostics.Count > 0 ? "experimental" : "stable";
    public string? FailureClass => this.Error?.Code;

    public RunResponse WithTelemetry(RunTelemetry telemetry) => this with {
        ReferencedSymbols = telemetry.ReferencedSymbols, RawRevitCalls = telemetry.RawRevitCalls,
        ExperimentalDiagnostics = telemetry.ExperimentalDiagnostics
    };

    public static RunResponse Ok(string runId, RunMode mode, JToken? result = null, RunArtifactHandle? resultArtifact = null, string? output = null, RunEnvelopeDiagnostics? envelope = null, WriteReceipt? changes = null, IReadOnlyList<ScriptDiagnostic>? diagnostics = null, IReadOnlyList<ScriptFailure>? failures = null, IReadOnlyList<ScriptArtifactData>? artifacts = null) =>
        new(runId, RunOutcome.Ok, mode, envelope ?? RunEnvelopeDiagnostics.Skipped(mode), result, resultArtifact, output, changes, diagnostics, failures, artifacts, null);

    public static RunResponse Failure(string runId, RunOutcome verdict, RunMode mode, RunError error, string? output = null, RunEnvelopeDiagnostics? envelope = null, WriteReceipt? changes = null, IReadOnlyList<ScriptDiagnostic>? diagnostics = null, IReadOnlyList<ScriptFailure>? failures = null, IReadOnlyList<ScriptArtifactData>? artifacts = null) =>
        new(runId, verdict, mode, envelope ?? RunEnvelopeDiagnostics.Skipped(mode), null, null, output, changes, diagnostics, failures, artifacts, error);
}

public static class RunWireLimits {
    public const int InlineResultMaxBytes = 1024 * 1024;
    public const string OperationKey = "pe.run";
}

public static class RunResultSpill {
    public static (JToken? InlineResult, RunArtifactHandle? Artifact) Materialize(string? resultJson, Func<string> allocateArtifactPath, int maxInlineBytes = RunWireLimits.InlineResultMaxBytes) {
        if (string.IsNullOrWhiteSpace(resultJson) || string.Equals(resultJson!.Trim(), "null", StringComparison.Ordinal)) return (null, null);
        var bytes = Encoding.UTF8.GetBytes(resultJson);
        if (bytes.Length <= maxInlineBytes) return (JToken.Parse(resultJson), null);
        var path = Path.GetFullPath(allocateArtifactPath());
        if (Path.GetDirectoryName(path) is { Length: > 0 } dir) _ = Directory.CreateDirectory(dir);
        File.WriteAllBytes(path, bytes);
        return (null, new RunArtifactHandle(path, ComputeSha256Hex(bytes), bytes.Length));
    }

    public static string ComputeSha256Hex(byte[] bytes) {
        using var sha = SHA256.Create();
        return string.Concat(sha.ComputeHash(bytes).Select(b => b.ToString("x2")));
    }
}

public static class CsMemberId {
    public const string Prefix = "cs:";

    public static bool IsValid(string memberId) {
        if (string.IsNullOrWhiteSpace(memberId) || !memberId.StartsWith(Prefix, StringComparison.Ordinal)) return false;
        var body = memberId.Substring(Prefix.Length);
        if (string.IsNullOrWhiteSpace(body) || body.IndexOfAny(['(', ')', '`', '<', '>', ' ', '\t', '\r', '\n']) >= 0) return false;
        var segments = body.Split('.');
        return segments.Length >= 2 && segments.All(s => s.Length > 0 && (char.IsLetter(s[0]) || s[0] == '_') && s.All(c => char.IsLetterOrDigit(c) || c == '_'));
    }

    public static string FromMethod(MethodInfo method) {
        var declaring = method?.DeclaringType ?? throw new ArgumentException("Method requires a declaring type.", nameof(method));
        if (declaring.IsGenericType) declaring = declaring.GetGenericTypeDefinition();
        return $"{Prefix}{StripArity((declaring.FullName ?? declaring.Name).Replace('+', '.'))}.{StripArity(method.Name)}";
    }

    private static string StripArity(string name) =>
        name.IndexOf('`') < 0 ? name : System.Text.RegularExpressions.Regex.Replace(name, @"`\d+", "");
}

public static class RunEnvelopePolicy {
    public const string PreviewWorksharedAttachedCode = "PREVIEW_WORKSHARED_ATTACHED";
    public const string PreviewRefusedCode = "PREVIEW_REFUSED";
    public const string ReadModeMutationBlockedCode = "READ_MODE_MUTATION_BLOCKED";
    public const string IrreversibleEventBlockedCode = "IRREVERSIBLE_EVENT_BLOCKED";
    public const string PreviewRollbackUncertainCode = "PREVIEW_ROLLBACK_UNCERTAIN";

    public static PreviewRefusal? ValidateDocumentForMode(RunMode mode, bool hasDocument, bool isWorkshared, bool isDetached, bool isReadOnly, bool isModifiable, bool selfManagedRollback = false) {
        if (mode != RunMode.Preview || selfManagedRollback) return null;
        if (!hasDocument) return new(PreviewRefusedCode, "Preview mode requires an open Revit document.");
        // FOOTGUN: ExportImage and preview edits on attached workshared models borrow views/elements rollback cannot release and flip VersionGuid with zero IDs.
        if (isWorkshared && !isDetached)
            return new(PreviewWorksharedAttachedCode, "Preview mode is refused on attached-to-central workshared models because Revit rollback does not release borrowed views or elements and can flip VersionGuid or modified state with zero changed element IDs. Reopen with openAs: \"detached-discard-worksets\" and retry.");
        if (isReadOnly) return new(PreviewRefusedCode, "Preview mode requires a writable document.");
        return isModifiable ? new(PreviewRefusedCode, "Finish the open transaction before running in preview mode.") : null;
    }

    public static OuterTransactionGroupDecision DecideOuterTransactionGroup(RunMode mode, bool allowIrreversible, bool hasDocument, bool isReadOnly, bool isModifiable, bool selfManagedRollback = false) =>
        !hasDocument ? new(false, false, "no-document")
        : selfManagedRollback ? new(false, false, "self-managed-rollback")
        : mode == RunMode.Commit && allowIrreversible ? new(false, false, "allow-irreversible")
        : mode == RunMode.Read && isReadOnly ? new(false, false, "read-only-document")
        : mode == RunMode.Read && isModifiable ? new(false, false, "document-already-modifiable")
        : mode == RunMode.Commit ? new(true, true, null)
        : new(true, false, null);

    public static bool ShouldAttachIrreversibleGuards(bool allowIrreversible) => !allowIrreversible;

    public static Predicate<T?> BlockCloseOfOpenDocuments<T>(IEnumerable<T> documents) where T : class {
        var openAtStart = documents.ToArray();
        return closing => closing is null || openAtStart.Any(doc => ReferenceEquals(doc, closing));
    }

    public static PostRollbackEvaluation EvaluatePostRollbackChecks(
        bool rolledBack, bool isModifiable, bool dirtyBefore, bool dirtyAfter,
        IReadOnlyList<(long ElementId, string? UniqueId)> survivingAdded, IReadOnlyList<long> missingDeleted) {
        var residue = new List<RunRollbackResidue>();
        if (!rolledBack) residue.Add(new(0, null, "rollback-failed", "The outer TransactionGroup rollback did not close cleanly."));
        if (isModifiable) residue.Add(new(0, null, "modifiable", "A transaction remained open after rollback."));
        if (dirtyBefore != dirtyAfter) residue.Add(new(0, null, "document-dirty-after-rollback", "The document dirty state changed across rollback."));
        foreach (var (id, uid) in survivingAdded) residue.Add(new(id, uid, "still-present", "A created element survived rollback."));
        foreach (var id in missingDeleted) residue.Add(new(id, null, "still-missing", "A deleted element was not restored."));
        return new(rolledBack && residue.Count == 0, ["rollback-status", "document-not-modifiable", "document-dirty-state", "added-absent", "deleted-present"], residue);
    }
}
