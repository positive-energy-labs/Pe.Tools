using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.Bcl.Compat;
using Pe.Revit.Scripting.Pods;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.StorageRuntime;
#if NET8_0_OR_GREATER
using System.Text.Json;
#endif

namespace Pe.Revit.Scripting.Storage;

public sealed class ScriptArtifactWriter {
    private const int MaxArtifactCount = 100;
    private const long MaxArtifactBytes = 10 * 1024 * 1024;
    private const long MaxTotalArtifactBytes = 50 * 1024 * 1024;

    private readonly List<ScriptArtifactData> _artifacts = [];
    private readonly string? _podId;
    private string? _resolvedRunRoot;
    private long _totalBytes;

    public ScriptArtifactWriter(string? podId) => this._podId = podId;

    public IReadOnlyList<ScriptArtifactData> Artifacts => this._artifacts;

    private string RunRoot => this._resolvedRunRoot ??= PodRuns.NewRunFolder(this._podId);

    internal void WriteSource(PodReceipt receipt, string executionId, string? name) {
        var source = receipt.MemberPath is { } path
            ? new JObject {
                ["kind"] = "pod-bundle",
                ["pod"] = receipt.PodId,
                ["path"] = path,
                ["sha256"] = receipt.MemberSha256
            }
            : new JObject {
                ["kind"] = "operation",
                ["name"] = name
            };
        var payload = new JObject {
            ["operation"] = "scripting.execute",
            ["executionId"] = executionId,
            ["source"] = source
        };
        StoredFile.WriteAtomic(Path.Combine(this.RunRoot, "input.json"), System.Text.Encoding.UTF8.GetBytes(payload.ToString(Formatting.None)));
    }

    internal ScriptArtifactData WriteReceipt(PodReceipt receipt) {
        var path = PodRuns.WriteReceiptIn(this.RunRoot, receipt, []);
        return new ScriptArtifactData("receipt.json", "receipt.json", path, "application/json", new FileInfo(path).Length);
    }

    public ScriptArtifactData WriteText(string relativePath, string content, string contentType = "text/plain") =>
        this.WriteArtifact(relativePath, content ?? string.Empty, contentType);

    public ScriptArtifactData WriteJson<T>(string relativePath, T value) =>
        this.WriteArtifact(
            EnsureExtension(relativePath, ".json"),
#if NET8_0_OR_GREATER
            System.Text.Json.JsonSerializer.Serialize(value, new JsonSerializerOptions { WriteIndented = true }),
#else
            JsonConvert.SerializeObject(value, Formatting.Indented),
#endif
            "application/json"
        );

    public ScriptArtifactData WriteCsv(string relativePath, IEnumerable<string> lines) =>
        this.WriteArtifact(
            EnsureExtension(relativePath, ".csv"),
            string.Join(Environment.NewLine, lines ?? []),
            "text/csv"
        );

    private ScriptArtifactData WriteArtifact(string relativePath, string content, string contentType) {
        if (this._artifacts.Count >= MaxArtifactCount)
            throw new InvalidOperationException($"A script may write at most {MaxArtifactCount} artifacts.");

        var byteCount = System.Text.Encoding.UTF8.GetByteCount(content);
        if (byteCount > MaxArtifactBytes)
            throw new InvalidOperationException("A script artifact may not exceed 10 MiB.");
        if (this._totalBytes + byteCount > MaxTotalArtifactBytes)
            throw new InvalidOperationException("Script artifacts may not exceed 50 MiB total per execution.");

        var fullPath = this.ResolveArtifactPath(relativePath);
        _ = Directory.CreateDirectory(Path.GetDirectoryName(fullPath)!);
        File.WriteAllText(fullPath, content);

        var artifact = new ScriptArtifactData(
            Path.GetFileName(fullPath),
            BclCompat.GetRelativePath(this.RunRoot, fullPath).Replace(Path.DirectorySeparatorChar, '/'),
            fullPath,
            contentType,
            new FileInfo(fullPath).Length
        );
        this._artifacts.Add(artifact);
        this._totalBytes += artifact.SizeBytes;
        return artifact;
    }

    private string ResolveArtifactPath(string relativePath) {
        if (Path.IsPathRooted(relativePath ?? string.Empty))
            throw new ArgumentException("Artifact paths must be relative to the script output run directory.", nameof(relativePath));

        var normalized = SettingsPathing.NormalizeRelativePath(relativePath, nameof(relativePath));
        if (string.IsNullOrWhiteSpace(normalized))
            throw new ArgumentException("Artifact relative path is required.", nameof(relativePath));
        var name = Path.GetFileName(normalized);
        if (string.Equals(name, "receipt.json", StringComparison.OrdinalIgnoreCase)
            || string.Equals(name, "input.json", StringComparison.OrdinalIgnoreCase))
            throw new ArgumentException($"{name} belongs to the run. Name the artifact something else.", nameof(relativePath));

        var root = Path.GetFullPath(this.RunRoot);
        var fullPath = Path.GetFullPath(Path.Combine(root, normalized.Replace('/', Path.DirectorySeparatorChar)));
        EnsurePathUnderRoot(fullPath, root, nameof(relativePath));
        return fullPath;
    }

    private static string EnsureExtension(string relativePath, string extension) =>
        Path.HasExtension(relativePath) ? relativePath : relativePath + extension;

    private static void EnsurePathUnderRoot(string path, string rootPath, string paramName) {
        var normalizedRoot = Path.GetFullPath(rootPath).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar) + Path.DirectorySeparatorChar;
        var normalizedPath = Path.GetFullPath(path);
        if (!normalizedPath.StartsWith(normalizedRoot, StringComparison.OrdinalIgnoreCase))
            throw new ArgumentException("Artifact path escapes the script output run directory.", paramName);
    }
}
