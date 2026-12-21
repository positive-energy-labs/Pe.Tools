using Newtonsoft.Json.Linq;
using Pe.Bcl.Compat;
using Pe.Shared.HostContracts.Transport;
using Pe.Shared.Scripting.Execution;
using Pe.Revit.Scripting.Storage;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.Scripting.Diagnostics;
using Pe.Shared.Scripting.Pods;
using Pe.Shared.StorageRuntime;
using System.Security.Cryptography;
using System.Text;

namespace Pe.Revit.Scripting.Pods;

/// <summary>One member composed on request: its composed JSON (null on error), its own diagnostics, and consumed fragments.</summary>
public sealed record PodMemberComposition(
    string? Composed,
    PodCapturedSource Source,
    IReadOnlyList<ScriptDiagnostic> Diagnostics,
    IReadOnlyList<PodConsumedDependency> Dependencies
) {
    /// <summary>The consumed bytes as wire data: what a run keeps and what the bridge returns.</summary>
    public PodComposedSource ToSource() => new(
        new PodCapturedSourceData(this.Source.Id, this.Source.Path, this.Source.Sha256, Convert.ToBase64String(this.Source.Bytes), this.Source.Origin),
        [.. this.Dependencies.Select(d => new PodConsumedSourceData(d.PodId, d.Path, d.Sha256, Convert.ToBase64String(d.Bytes)))]);
}

public sealed record PodCapturedSource(
    string? Id,
    string Path,
    string Sha256,
    byte[] Bytes,
    string Content,
    PodRunOrigin Origin
);

public sealed record PodCapture(string Id, string Folder, string Directory, ScriptPodSourceBundle MemberBundle);
public sealed record PodCaptureResult(PodCapture? Capture, string? Code, string? Reason);

/// <summary>
///     Native composition and bundle validation. The host alone admits package membership, and the host alone
///     says where a pod is: a pod lives in any of three homes (ADR 0037), so native code never joins a folder
///     name onto the user's Pods. It takes the absolute folder from the host's capture.
/// </summary>
public sealed class ScriptPodPreparationService(Func<string, object, JObject>? admission = null) {
    // These two reads are host-local; neither may enter the Revit bridge while native code awaits it.
    private JObject ReadAdmission(string key, object request) {
        try {
            return admission is null
                ? TsHostCallClient.Call<JObject>(key, request, TimeSpan.FromSeconds(10))
                : admission(key, request);
        } catch (OperationCanceledException exception) {
            // This dependency owns only its HTTP deadline, never the script's cancellation token.
            throw new InvalidDataException($"Host admission '{key}' exceeded its 10s dependency deadline.", exception);
        }
    }

    public PodCaptureResult Capture(string podId) {
        try {
            var capture = this.ReadAdmission("pod.capture", new { pod = podId }).ToObject<PodCapture>()
                ?? throw new InvalidDataException("Host returned no package capture.");
            // The directory is the host's word. It is checked only for shape: absolute, and ending in the folder it names.
            if (capture.Id != podId || !Path.IsPathRooted(capture.Directory)
                || !string.Equals(Path.GetFileName(Path.GetFullPath(capture.Directory)), capture.Folder, StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException("Host package capture identity or local folder disagrees.");
            return new(capture, null, null);
        } catch (Exception exception) {
            return new(null, "package.unavailable", exception.Message);
        }
    }

    /// <summary>
    ///     The absolute folder of the one admitted pod with this manifest id, in whichever home holds it. The host
    ///     refuses an unknown id and an id two folders claim, and its reason is the error.
    /// </summary>
    public string ResolveFolder(string podId) {
        var admitted = this.Capture(podId);
        return admitted.Capture is { } capture
            ? Path.GetFullPath(capture.Directory)
            : throw new InvalidDataException($"No admitted pod has id '{podId}': {admitted.Reason}");
    }

    /// <summary>
    ///     Where bootstrap seeds: the admitted pod's own folder when the host knows a pod by this folder name or
    ///     this id, in whichever home holds it, else a new pod in the user home. Asking first is what keeps
    ///     bootstrap from minting a second pod with an id another home already holds, which refuses both.
    /// </summary>
    public string ResolveBootstrapFolder(string workspaceKey) {
        var ids = (this.ReadAdmission("pod.list", new { })["pods"] ?? new JArray())
            .Where(row => string.Equals(row.Value<string>("folder"), workspaceKey, StringComparison.OrdinalIgnoreCase)
                          || row.Value<string>("id") == workspaceKey)
            .Select(row => row.Value<string>("id")!).Distinct(StringComparer.Ordinal).ToList();
        return ids.Count switch {
            0 => RevitScriptingStorageLocations.ResolveNewPodFolder(workspaceKey),
            1 => this.ResolveFolder(ids[0]),
            _ => throw new InvalidDataException($"'{workspaceKey}' names more than one admitted pod ({string.Join(", ", ids)}); bootstrap one by its id.")
        };
    }

    internal static PodCapturedSource CaptureComposeSource(PodMemberComposeRequest request) {
        var source = request.Source ?? throw new InvalidDataException("Captured compose source is required.");
        if (source.Origin is not (PodRunOrigin.SavedMember or PodRunOrigin.SuppliedDraft))
            throw new InvalidDataException("Captured compose source must be a saved member or supplied draft.");
        var content = request.Content ?? throw new InvalidDataException("Captured compose source requires content.");
        var bytes = Convert.FromBase64String(source.BytesBase64);
        if (source.Id != request.Pod || source.Path != request.Path || source.Sha256 != Sha256(bytes)
            || !bytes.SequenceEqual(Encoding.UTF8.GetBytes(content)))
            throw new InvalidDataException("Captured compose source bytes, hash, pod, path, and content disagree.");
        return new PodCapturedSource(source.Id, source.Path, source.Sha256, bytes, content, source.Origin);
    }

    /// <summary>Composes one member from the draft when given, else from disk. Only this member's diagnostics return.</summary>
    public PodMemberComposition Compose(string? podId, string path, string? draftContent, PodCapturedSource? capturedSource = null) {
        if (podId is null && draftContent is null)
            throw new InvalidDataException("A saved member requires a pod id.");
        path = podId is null
            ? SettingsPathing.NormalizeRelativePath(path, nameof(path))
            : NormalizeMemberPath(path);
        if (path.Length == 0)
            throw new InvalidDataException("A draft path is required.");
        var snapshots = new Dictionary<string, IReadOnlyDictionary<string, byte[]>>(StringComparer.Ordinal);
        byte[] ReadMember(string owner, string memberPath) {
            if (!snapshots.TryGetValue(owner, out var files)) {
                var admitted = this.Capture(owner);
                if (admitted.Capture is not { } capture) throw new InvalidDataException($"{admitted.Code}: {admitted.Reason}");
                files = ScriptPodSourceNormalizer.DecodeFiles(capture.MemberBundle);
                snapshots.Add(owner, files);
            }
            return files.TryGetValue(memberPath, out var bytes) ? bytes
                : throw new InvalidDataException($"No admitted member '{memberPath}' in pod '{owner}'.");
        }
        var source = capturedSource ?? CaptureRoot();
        var result = PodComposer.Compose(path, source.Content, Resolve);
        return new PodMemberComposition(result.Content, source, result.Diagnostics, result.Dependencies);

        PodCapturedSource CaptureRoot() {
            var bytes = draftContent is null
                ? ReadMember(podId!, path)
                : Encoding.UTF8.GetBytes(draftContent);
            return new PodCapturedSource(
                podId,
                path,
                Sha256(bytes),
                bytes,
                draftContent ?? Encoding.UTF8.GetString(bytes),
                draftContent is null ? PodRunOrigin.SavedMember : PodRunOrigin.SuppliedDraft);
        }

        bool Resolve(string reference, out PodConsumedDependency dependency, out string reason) {
            dependency = null!;
            if (!TryParseReference(reference, out var referencedId, out var referencedPath, out reason))
                return false;
            try {
                if (referencedId == "local" && podId is null) {
                    reason = $"Reference '{reference}' needs a pod context; choose a pod or use an explicit @<id>/ reference.";
                    return false;
                }
                var owner = referencedId == "local" ? podId! : referencedId;
                var bytes = ReadMember(owner, referencedPath);
                dependency = new PodConsumedDependency(owner, referencedPath, Sha256(bytes), bytes, Encoding.UTF8.GetString(bytes));
                return true;
            } catch (Exception exception) when (exception is InvalidDataException or IOException or UnauthorizedAccessException or InvalidOperationException) {
                reason = $"Reference '{reference}': {exception.Message}";
                return false;
            }
        }
    }

    /// <summary>`@&lt;id&gt;/&lt;path&gt;` names `settings/&lt;path&gt;` in that pod; `.json` is implied when absent.</summary>
    public static bool TryParseReference(string reference, out string podId, out string path, out string reason) {
        podId = string.Empty;
        path = string.Empty;
        reason = string.Empty;
        var separator = reference.IndexOf('/');
        if (reference.Length == 0 || reference[0] != '@' || separator < 2 || separator == reference.Length - 1) {
            reason = $"Directive reference '{reference}' must be '@local/<path>' or '@<pod-id>/<path>'.";
            return false;
        }
        podId = reference.Substring(1, separator - 1);
        var relative = reference.Substring(separator + 1).Replace('\\', '/');
        if ((podId != "local" && !Pe.Shared.Product.ScriptingWorkspaceLayout.IsWorkspaceSlug(podId))
            || relative.StartsWith("/", StringComparison.Ordinal)
            || relative.Split('/').Any(segment => segment is "" or "." or "..")) {
            reason = $"Directive reference '{reference}' is not a safe pod reference.";
            return false;
        }
        path = "settings/" + (relative.EndsWith(".json", StringComparison.OrdinalIgnoreCase) ? relative : relative + ".json");
        return true;
    }

    public static string Sha256(byte[] bytes) {
        using var sha = SHA256.Create();
        return BitConverter.ToString(sha.ComputeHash(bytes)).Replace("-", string.Empty).ToLowerInvariant();
    }

    public static string NormalizeMemberPath(string path) {
        try { return ScriptPodSourceNormalizer.ValidateMemberPath(path); }
        catch (ArgumentException exception) { throw new InvalidDataException(exception.Message, exception); }
    }

    public static string FullPath(string folder, string path) {
        var fullPath = Path.GetFullPath(Path.Combine(folder, path.Replace('/', Path.DirectorySeparatorChar)));
        var root = Path.GetFullPath(folder).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
        if (!fullPath.StartsWith(root, StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException($"Member path escapes the pod folder: {path}");
        return fullPath;
    }

    /// <summary>
    ///     The absolute path of a live file a pod carries, for a running script's `PodFile`. Refuses a path that
    ///     leaves the pod (by `..`, a rooted path, or a link anywhere on the way) and a file that is not there.
    /// </summary>
    public static string MemberFile(string podFolder, string relativePath) {
        podFolder = Path.GetFullPath(podFolder);
        var path = FullPath(podFolder, NormalizeMemberPath((relativePath ?? string.Empty).Replace('\\', '/')));
        for (var at = path; at is not null && at.Length > podFolder.Length; at = Path.GetDirectoryName(at))
            if ((File.Exists(at) || Directory.Exists(at)) && (File.GetAttributes(at) & FileAttributes.ReparsePoint) != 0)
                throw new InvalidDataException($"PodFile cannot follow a link: {relativePath}");
        return File.Exists(path) ? path : throw new FileNotFoundException($"This Pod has no file '{relativePath}'.", path);
    }
}
