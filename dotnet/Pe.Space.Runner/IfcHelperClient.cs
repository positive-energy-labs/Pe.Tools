using System.Diagnostics;
using System.Globalization;
using System.Text;
using Newtonsoft.Json;
using Pe.Shared.RevitData.Space;
using Pe.Space.Ifc;

namespace Pe.Space.Runner;

/// <summary>Explicit CLI-configured separate-process command for <c>pe-ifc-helper</c> (LGPL-3.0 boundary).
/// Never resolved from environment variables, PATH, or current working directory.</summary>
public sealed record IfcHelperCommand(string Executable, IReadOnlyList<string> BaseArgs);

/// <summary>
///     Spawns the separate out-of-process <c>IfcOpenShell</c> helper (<c>pe-ifc-helper</c>), enforces bounded
///     wall-clock timeout and process-tree termination, closes stdin immediately, and reads verified <c>PESG</c> v1
///     chunks and manifest JSON from an ephemeral temp directory.
/// </summary>
public static class IfcHelperClient {
    private const int ExitInvalidArgs = 2;
    private const int ExitRuntimeUnavailable = 3;
    private const int ExitIfcOpenError = 4;
    private const int Sha256HexLength = 64;
    private static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false);

    public static IfcHelperResult Run(
        IfcHelperCommand command,
        string? helperScratchRoot,
        byte[] immutableIfcBytes,
        string expectedSha256,
        IReadOnlyList<Aabb> localScopeBoxes,
        int threads,
        double timeoutSeconds,
        CancellationToken cancellation
    ) {
        var clock = Stopwatch.StartNew();
        if (string.IsNullOrWhiteSpace(command.Executable) || !Path.IsPathRooted(command.Executable) || !File.Exists(command.Executable)) {
            return new IfcHelperResult(false, "ifc-helper-unavailable",
                "Configured IfcOpenShell helper executable does not exist.", null, clock.Elapsed.TotalMilliseconds);
        }
        if (string.IsNullOrWhiteSpace(helperScratchRoot)) {
            return new IfcHelperResult(false, "ifc-helper-unavailable",
                "Pe.Space.Runner requires --staging-root or --ifc-helper-scratch-dir for separate IfcOpenShell helper scratch.", null, clock.Elapsed.TotalMilliseconds);
        }

        var tempDir = Path.Combine(helperScratchRoot, Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        try {
            // Write immutable copy of the exact hashed bytes into private scratch so helper parses identical bytes (zero TOCTOU).
            var immutableIfcPath = Path.Combine(tempDir, "input.ifc");
            File.WriteAllBytes(immutableIfcPath, immutableIfcBytes);

            var scopeJsonPath = Path.Combine(tempDir, "scope-boxes.json");
            var scopeArray = localScopeBoxes.Select(b => new[] { b.MinX, b.MinY, b.MinZ, b.MaxX, b.MaxY, b.MaxZ }).ToArray();
            File.WriteAllText(scopeJsonPath, JsonConvert.SerializeObject(scopeArray), Utf8NoBom);

            var outDir = Path.Combine(tempDir, "out");
            Directory.CreateDirectory(outDir);

            var psi = new ProcessStartInfo {
                FileName = command.Executable,
                UseShellExecute = false,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                CreateNoWindow = true,
            };
            foreach (var arg in command.BaseArgs)
                psi.ArgumentList.Add(arg);
            psi.ArgumentList.Add("--ifc");
            psi.ArgumentList.Add(immutableIfcPath);
            psi.ArgumentList.Add("--expected-sha256");
            psi.ArgumentList.Add(expectedSha256);
            psi.ArgumentList.Add("--out-dir");
            psi.ArgumentList.Add(outDir);
            psi.ArgumentList.Add("--scope-boxes-json");
            psi.ArgumentList.Add(scopeJsonPath);
            psi.ArgumentList.Add("--threads");
            psi.ArgumentList.Add(threads.ToString(CultureInfo.InvariantCulture));
            psi.ArgumentList.Add("--timeout-seconds");
            psi.ArgumentList.Add(timeoutSeconds.ToString("0.###", CultureInfo.InvariantCulture));

            using var proc = Process.Start(psi);
            if (proc is null) {
                return new IfcHelperResult(false, "ifc-helper-unavailable",
                    "Failed to start IfcOpenShell helper process.", null, clock.Elapsed.TotalMilliseconds);
            }

            // Never leave stdin open to a child process.
            try { proc.StandardInput.Close(); } catch { }

            var stdoutTask = proc.StandardOutput.ReadToEndAsync();
            var stderrTask = proc.StandardError.ReadToEndAsync();

            var graceSeconds = Math.Min(5.0, Math.Max(2.0, timeoutSeconds * 0.25));
            var hardDeadlineMs = (int)Math.Min(int.MaxValue, (timeoutSeconds + graceSeconds) * 1000.0);
            using var linkedCts = CancellationTokenSource.CreateLinkedTokenSource(cancellation);
            linkedCts.CancelAfter(hardDeadlineMs);

            var timedOutHard = false;
            try {
                proc.WaitForExitAsync(linkedCts.Token).GetAwaiter().GetResult();
            } catch (OperationCanceledException) {
                timedOutHard = !cancellation.IsCancellationRequested;
                try { proc.Kill(entireProcessTree: true); } catch { }
                try { proc.WaitForExit(3000); } catch { }
                if (cancellation.IsCancellationRequested)
                    throw;
            }

            var stderr = string.Empty;
            try { stderr = stderrTask.Wait(1000) ? stderrTask.Result.Trim() : string.Empty; } catch { }
            try { stdoutTask.Wait(500); } catch { }

            if (timedOutHard) {
                return new IfcHelperResult(false, "ifc-helper-timeout",
                    "Separate IfcOpenShell helper exceeded its wall-clock deadline and was terminated.", null, clock.Elapsed.TotalMilliseconds);
            }

            if (proc.ExitCode != 0) {
                var reason = proc.ExitCode switch {
                    ExitRuntimeUnavailable => "ifc-helper-runtime-unavailable",
                    ExitIfcOpenError => "ifc-unsupported-file",
                    ExitInvalidArgs => "ifc-helper-invalid-args",
                    _ => "ifc-helper-failed"
                };
                var diag = string.IsNullOrWhiteSpace(stderr)
                    ? $"IfcOpenShell helper exited with code {proc.ExitCode}."
                    : $"IfcOpenShell helper exited with code {proc.ExitCode}: {stderr}";
                return new IfcHelperResult(false, reason, diag, null, clock.Elapsed.TotalMilliseconds);
            }

            var manifestPath = Path.Combine(outDir, "manifest.json");
            if (!File.Exists(manifestPath)) {
                return new IfcHelperResult(false, "ifc-helper-failed",
                    "IfcOpenShell helper exited 0 without writing manifest.json.", null, clock.Elapsed.TotalMilliseconds);
            }

            var rawManifest = JsonConvert.DeserializeObject<HelperManifestDto>(File.ReadAllText(manifestPath, Encoding.UTF8));
            if (rawManifest is null || rawManifest.ProtocolVersion != 1 || string.IsNullOrWhiteSpace(rawManifest.FileSha256)) {
                return new IfcHelperResult(false, "ifc-helper-failed",
                    "IfcOpenShell helper wrote an invalid or unsupported manifest.", null, clock.Elapsed.TotalMilliseconds);
            }

            var chunksDir = Path.Combine(outDir, "chunks");
            var chunks = new Dictionary<string, byte[]>(StringComparer.OrdinalIgnoreCase);
            var elements = new List<IfcHelperElement>(rawManifest.Elements?.Count ?? 0);
            var failed = new List<IfcHelperFailedElement>(rawManifest.FailedElements?.Count ?? 0);
            var malformedRows = 0;
            var missingChunks = 0;

            if (rawManifest.Elements is null) {
                return new IfcHelperResult(false, "ifc-helper-corrupt-output",
                    "IfcOpenShell helper manifest omitted the elements array.", null, clock.Elapsed.TotalMilliseconds);
            }

            foreach (var e in rawManifest.Elements) {
                if (e is null || string.IsNullOrWhiteSpace(e.GlobalId) || e.LocalBox is not { Length: 6 }
                    || string.IsNullOrWhiteSpace(e.ChunkSha256) || !IsHex64(e.ChunkSha256) || e.TriangleCount <= 0) {
                    malformedRows++;
                    if (e is { GlobalId: { Length: > 0 } gid })
                        failed.Add(new IfcHelperFailedElement(gid, e.IfcClass ?? "IfcProduct", e.Category ?? "Generic Models", "malformed-row"));
                    continue;
                }
                var box = new Aabb(e.LocalBox[0], e.LocalBox[1], e.LocalBox[2], e.LocalBox[3], e.LocalBox[4], e.LocalBox[5]);
                if (!SpaceCoverage.IsValidExtent(box)) {
                    malformedRows++;
                    failed.Add(new IfcHelperFailedElement(e.GlobalId, e.IfcClass ?? "IfcProduct", e.Category ?? "Generic Models", "invalid-bounds"));
                    continue;
                }
                var sha = e.ChunkSha256.ToLowerInvariant();
                if (!chunks.ContainsKey(sha)) {
                    var chunkPath = Path.Combine(chunksDir, $"{sha}.pesg");
                    if (!File.Exists(chunkPath)) {
                        missingChunks++;
                        failed.Add(new IfcHelperFailedElement(e.GlobalId, e.IfcClass ?? "IfcProduct", e.Category ?? "Generic Models", "missing-chunk"));
                        continue;
                    }
                    chunks[sha] = File.ReadAllBytes(chunkPath);
                }
                elements.Add(new IfcHelperElement(
                    e.GlobalId,
                    e.IfcClass ?? "IfcBuildingElementProxy",
                    e.Category ?? "Generic Models",
                    ParseHeightRole(e.HeightRole),
                    box,
                    e.TriangleCount,
                    sha,
                    e.ChunkBytes));
            }

            foreach (var f in rawManifest.FailedElements ?? []) {
                if (f is null || string.IsNullOrWhiteSpace(f.GlobalId)) {
                    malformedRows++;
                    continue;
                }
                failed.Add(new IfcHelperFailedElement(
                    f.GlobalId, f.IfcClass ?? "IfcProduct", f.Category ?? "Generic Models", f.Reason ?? "failed"));
            }

            var output = new IfcHelperOutput(
                rawManifest.HelperVersion ?? "pe-ifc-helper/1",
                rawManifest.IfcOpenShellVersion ?? "unknown",
                rawManifest.FileSha256.ToLowerInvariant(),
                rawManifest.FileBytes,
                rawManifest.Schema ?? "UNKNOWN",
                rawManifest.TimedOut,
                rawManifest.OpenMs,
                rawManifest.GeomMs,
                rawManifest.VmRssBytes,
                rawManifest.ExpectedPhysicalElements,
                rawManifest.AcquiredElements,
                rawManifest.EmittedElements,
                rawManifest.DuplicateGlobalIds ?? [],
                elements,
                failed,
                chunks,
                UnidentifiedProductCount: rawManifest.UnidentifiedProducts,
                IteratorErrorCount: rawManifest.IteratorErrors,
                MalformedRowCount: malformedRows,
                MissingChunkCount: missingChunks,
                MesherLinearDeflectionFt: rawManifest.MesherLinearDeflectionFt);

            return new IfcHelperResult(true, null, null, output, clock.Elapsed.TotalMilliseconds);
        } catch (OperationCanceledException) {
            throw;
        } catch (Exception ex) {
            return new IfcHelperResult(false, "ifc-helper-failed",
                $"IfcOpenShell helper invocation failed ({ex.GetType().Name}).", null, clock.Elapsed.TotalMilliseconds);
        } finally {
            try { if (Directory.Exists(tempDir)) Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    private static HeightRole ParseHeightRole(string? text) {
        if (string.IsNullOrWhiteSpace(text) || string.Equals(text, "None", StringComparison.OrdinalIgnoreCase))
            return HeightRole.None;
        var role = HeightRole.None;
        foreach (var part in text.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)) {
            if (Enum.TryParse<HeightRole>(part, ignoreCase: true, out var parsed))
                role |= parsed;
        }
        return role;
    }

    private static bool IsHex64(string value) {
        if (value.Length != Sha256HexLength) return false;
        foreach (var ch in value) {
            var ok = (ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F');
            if (!ok) return false;
        }
        return true;
    }

    private sealed class HelperManifestDto {
        [JsonProperty("protocolVersion")] public int ProtocolVersion { get; set; }
        [JsonProperty("helperVersion")] public string? HelperVersion { get; set; }
        [JsonProperty("ifcOpenShellVersion")] public string? IfcOpenShellVersion { get; set; }
        [JsonProperty("mesherLinearDeflectionFt")] public double MesherLinearDeflectionFt { get; set; }
        [JsonProperty("fileSha256")] public string? FileSha256 { get; set; }
        [JsonProperty("fileBytes")] public long FileBytes { get; set; }
        [JsonProperty("schema")] public string? Schema { get; set; }
        [JsonProperty("timedOut")] public bool TimedOut { get; set; }
        [JsonProperty("openMs")] public double OpenMs { get; set; }
        [JsonProperty("geomMs")] public double GeomMs { get; set; }
        [JsonProperty("vmRssBytes")] public long VmRssBytes { get; set; }
        [JsonProperty("expectedPhysicalElements")] public int ExpectedPhysicalElements { get; set; }
        [JsonProperty("acquiredElements")] public int AcquiredElements { get; set; }
        [JsonProperty("emittedElements")] public int EmittedElements { get; set; }
        [JsonProperty("duplicateGlobalIds")] public List<string>? DuplicateGlobalIds { get; set; }
        [JsonProperty("unidentifiedProducts")] public int UnidentifiedProducts { get; set; }
        [JsonProperty("iteratorErrors")] public int IteratorErrors { get; set; }
        [JsonProperty("elements")] public List<HelperElementDto>? Elements { get; set; }
        [JsonProperty("failedElements")] public List<HelperFailedDto>? FailedElements { get; set; }
    }

    private sealed class HelperElementDto {
        [JsonProperty("globalId")] public string? GlobalId { get; set; }
        [JsonProperty("ifcClass")] public string? IfcClass { get; set; }
        [JsonProperty("category")] public string? Category { get; set; }
        [JsonProperty("heightRole")] public string? HeightRole { get; set; }
        [JsonProperty("localBox")] public double[]? LocalBox { get; set; }
        [JsonProperty("triangleCount")] public int TriangleCount { get; set; }
        [JsonProperty("chunkSha256")] public string? ChunkSha256 { get; set; }
        [JsonProperty("chunkBytes")] public long ChunkBytes { get; set; }
    }

    private sealed class HelperFailedDto {
        [JsonProperty("globalId")] public string? GlobalId { get; set; }
        [JsonProperty("ifcClass")] public string? IfcClass { get; set; }
        [JsonProperty("category")] public string? Category { get; set; }
        [JsonProperty("reason")] public string? Reason { get; set; }
    }
}
