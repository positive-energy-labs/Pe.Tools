using Newtonsoft.Json;
using Newtonsoft.Json.Converters;
using Newtonsoft.Json.Linq;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.HostContracts.SettingsStorage;
using Pe.Shared.RevitData;
using System.Runtime.Serialization;
using System.Security.Cryptography;
using System.Text;

namespace Pe.Shared.HostContracts.Run;

[JsonConverter(typeof(StringEnumConverter))]
public enum RunMode {
    [EnumMember(Value = "read")] Read,
    [EnumMember(Value = "preview")] Preview,
    [EnumMember(Value = "commit")] Commit
}

[JsonConverter(typeof(StringEnumConverter))]
public enum RunOutcome {
    [EnumMember(Value = "ok")] Ok,
    [EnumMember(Value = "refused")] Refused,
    [EnumMember(Value = "failed")] Failed,
    [EnumMember(Value = "cancelled")] Cancelled,
    [EnumMember(Value = "timed_out")] TimedOut
}

public sealed record RunWorkspaceOptions(
    string? WorkspaceKey = null,
    string? SourcePath = null,
    string? SourceName = null,
    ScriptPodSourceBundle? SourceBundle = null,
    string? PodDirectory = null,
    int TimeoutSeconds = 600,
    bool SuppressDialogs = true,
    bool UseWarmCache = true
);

public sealed record RunValidationIssue(string Path, string Code, string Message);

public sealed record RunRequest(
    string? Source = null,
    string? Member = null,
    JToken? Input = null,
    RunMode Mode = RunMode.Read,
    bool AllowIrreversible = false,
    IReadOnlyList<string>? OptIn = null,
    RunWorkspaceOptions? Workspace = null
) {
    public bool IsSourceRun => !string.IsNullOrWhiteSpace(this.Source)
        || !string.IsNullOrWhiteSpace(this.Workspace?.SourcePath);

    public bool IsMemberRun => !string.IsNullOrWhiteSpace(this.Member);

    public IReadOnlyList<RunValidationIssue> Validate() {
        var issues = new List<RunValidationIssue>();
        var hasInlineSource = !string.IsNullOrWhiteSpace(this.Source);
        var hasPodSource = !string.IsNullOrWhiteSpace(this.Workspace?.SourcePath);
        var hasMember = !string.IsNullOrWhiteSpace(this.Member);

        if (!Enum.IsDefined(typeof(RunMode), this.Mode))
            issues.Add(new("$.mode", "INVALID_MODE", $"Unsupported run mode '{this.Mode}'. Expected read, preview, or commit."));

        var sourceKinds = (hasInlineSource ? 1 : 0) + (hasPodSource ? 1 : 0) + (hasMember ? 1 : 0);
        if (sourceKinds == 0) {
            issues.Add(new("$", "RUN_TARGET_REQUIRED", "Specify exactly one of 'source' (or 'workspace.sourcePath') or 'member'."));
        } else if (hasMember && (hasInlineSource || hasPodSource)) {
            issues.Add(new("$", "RUN_TARGET_AMBIGUOUS", "Specify either 'source' or 'member', not both."));
        } else if (hasInlineSource && hasPodSource) {
            issues.Add(new("$", "RUN_SOURCE_AMBIGUOUS", "Specify either inline 'source' or 'workspace.sourcePath', not both."));
        }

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
        if (issues.Count == 0) return;
        var validationIssues = issues
            .Select(i => BridgeOperationExceptions.Issue(i.Path, i.Code, i.Message, null))
            .ToList();
        throw BridgeOperationExceptions.BadRequest(issues[0].Message, validationIssues);
    }
}

public sealed record RunArtifactHandle(
    string ArtifactPath,
    string Sha256,
    long Bytes
);

public sealed record RunError(
    string Code,
    string Message,
    bool Retryable = false,
    JToken? Detail = null
);

public sealed record RunIrreversibleGuardEvent(
    string EventName,
    string? DocumentTitle,
    bool Cancellable,
    bool Cancelled,
    string? Error = null
);

public sealed record RunRollbackResidue(
    long ElementId,
    string? UniqueId,
    string Kind,
    string Detail
);

public sealed record RunEnvelopeDiagnostics(
    RunMode Mode,
    bool OuterTransactionGroupOpened,
    bool OuterTransactionGroupSkipped,
    string? SkipReason,
    bool? Assimilated,
    bool? RolledBack,
    bool RecoveryUncertain,
    bool? PostRollbackRestored,
    IReadOnlyList<string> PostRollbackChecks,
    IReadOnlyList<RunRollbackResidue> PostRollbackResidue,
    bool ReadModeMutationBlocked,
    bool IrreversibleGuardAttached,
    IReadOnlyList<RunIrreversibleGuardEvent> BlockedIrreversibleEvents
);

public sealed record RunResponse(
    string RunId,
    RunOutcome Verdict,
    RunMode Mode,
    JToken? Result = null,
    RunArtifactHandle? ResultArtifact = null,
    string? Output = null,
    RunEnvelopeDiagnostics? Envelope = null,
    WriteReceipt? Changes = null,
    IReadOnlyList<ScriptDiagnostic>? Diagnostics = null,
    IReadOnlyList<ScriptFailure>? Failures = null,
    IReadOnlyList<ScriptArtifactData>? Artifacts = null,
    RunError? Error = null
) {
    public static RunResponse Ok(
        string runId,
        RunMode mode,
        JToken? result = null,
        RunArtifactHandle? resultArtifact = null,
        string? output = null,
        RunEnvelopeDiagnostics? envelope = null,
        WriteReceipt? changes = null,
        IReadOnlyList<ScriptDiagnostic>? diagnostics = null,
        IReadOnlyList<ScriptFailure>? failures = null,
        IReadOnlyList<ScriptArtifactData>? artifacts = null
    ) => new(runId, RunOutcome.Ok, mode, result, resultArtifact, output, envelope, changes, diagnostics, failures, artifacts, null);

    public static RunResponse Failure(
        string runId,
        RunOutcome verdict,
        RunMode mode,
        RunError error,
        string? output = null,
        RunEnvelopeDiagnostics? envelope = null,
        WriteReceipt? changes = null,
        IReadOnlyList<ScriptDiagnostic>? diagnostics = null,
        IReadOnlyList<ScriptFailure>? failures = null,
        IReadOnlyList<ScriptArtifactData>? artifacts = null
    ) => new(runId, verdict, mode, null, null, output, envelope, changes, diagnostics, failures, artifacts, error);
}

public static class RunWireLimits {
    public const int InlineResultMaxBytes = 1024 * 1024;
    public const string OperationKey = "pe.run";
}

public static class RunResultSpill {
    public static (JToken? InlineResult, RunArtifactHandle? Artifact) Materialize(
        string? resultJson,
        Func<string> allocateArtifactPath,
        int maxInlineBytes = RunWireLimits.InlineResultMaxBytes
    ) {
        if (string.IsNullOrWhiteSpace(resultJson) || string.Equals(resultJson!.Trim(), "null", StringComparison.Ordinal))
            return (null, null);

        var bytes = Encoding.UTF8.GetBytes(resultJson);
        if (bytes.Length <= maxInlineBytes)
            return (JToken.Parse(resultJson), null);

        var artifactPath = Path.GetFullPath(allocateArtifactPath());
        var directory = Path.GetDirectoryName(artifactPath);
        if (!string.IsNullOrWhiteSpace(directory))
            _ = Directory.CreateDirectory(directory);
        File.WriteAllBytes(artifactPath, bytes);
        var sha256 = ComputeSha256Hex(bytes);
        return (null, new RunArtifactHandle(artifactPath, sha256, bytes.Length));
    }

    public static string ComputeSha256Hex(byte[] bytes) {
        using var sha = SHA256.Create();
        var hash = sha.ComputeHash(bytes);
        var sb = new StringBuilder(hash.Length * 2);
        foreach (var b in hash)
            _ = sb.Append(b.ToString("x2"));
        return sb.ToString();
    }
}

public static class CsMemberId {
    public const string Prefix = "cs:";

    public static bool IsValid(string memberId) {
        if (string.IsNullOrWhiteSpace(memberId) || !memberId.StartsWith(Prefix, StringComparison.Ordinal))
            return false;
        var body = memberId.Substring(Prefix.Length);
        if (string.IsNullOrWhiteSpace(body) || body.IndexOfAny(['(', ')', '`', '<', '>', ' ', '\t', '\r', '\n']) >= 0)
            return false;
        var segments = body.Split('.');
        if (segments.Length < 2)
            return false;
        foreach (var segment in segments) {
            if (segment.Length == 0)
                return false;
            if (!(char.IsLetter(segment[0]) || segment[0] == '_'))
                return false;
            for (var i = 1; i < segment.Length; i++) {
                if (!(char.IsLetterOrDigit(segment[i]) || segment[i] == '_'))
                    return false;
            }
        }
        return true;
    }

    public static string FromMethod(System.Reflection.MethodInfo method) {
        if (method is null) throw new ArgumentNullException(nameof(method));
        var declaring = method.DeclaringType
            ?? throw new ArgumentException($"Method '{method.Name}' has no declaring type.", nameof(method));
        if (declaring.IsGenericType)
            declaring = declaring.GetGenericTypeDefinition();
        var fullName = declaring.FullName ?? declaring.Name;
        var cleanedType = StripArity(fullName.Replace('+', '.'));
        var cleanedMethod = StripArity(method.Name);
        return $"{Prefix}{cleanedType}.{cleanedMethod}";
    }

    private static string StripArity(string name) {
        var tick = name.IndexOf('`');
        if (tick < 0) return name;
        var sb = new StringBuilder(name.Length);
        for (var i = 0; i < name.Length; i++) {
            if (name[i] == '`') {
                i++;
                while (i < name.Length && char.IsDigit(name[i])) i++;
                i--;
                continue;
            }
            _ = sb.Append(name[i]);
        }
        return sb.ToString();
    }
}
