using System.Buffers.Binary;
using System.Security.Cryptography;
using System.Text;
using Newtonsoft.Json;
using Pe.Shared.RevitData.Space;
using Pe.Space;
using Pe.Space.Ifc;

namespace Pe.Space.Runner;

/// <summary>
///     Thin portable process shell around <see cref="SpaceReplay" /> with zero Revit dependencies.
///     One dispatcher handles both one-shot (serve-of-one) and <c>--serve</c> persistent framing:
///     - <c>--serve</c>: repeat PESR v1 requests on stdin until clean EOF between frames; flush exactly one
///       PESR v1 response frame per request in order (UTF-8 response JSON, zero chunks); a whole frame whose JSON cannot be
///       read is answered with a typed gap and the runner reads on; malformed or truncated frames exit nonzero with a
///       stderr diagnostic.
///     - one-shot (default): read exactly one PESR v1 request (no trailing bytes) and write UTF-8 response JSON to stdout.
/// </summary>
public static class Program {
    private const int ExitOk = 0;
    private const int ExitInternalError = 1;
    private const int ExitProtocolError = 2;
    private const int ExitLimitExceeded = 3;
    private const int ExitInvalidJson = 4;

    private const uint ProtocolVersion = SpaceReplayProtocol.SchemaVersion;
    private const int MaxJsonBytes = SpaceReplayProtocol.MaxJsonBytes;
    private const int MaxChunkCount = 100_000;
    private const int MaxSingleChunkBytes = 64 * 1024 * 1024;
    private const long MaxTotalPayloadBytes = 256L * 1024 * 1024;
    private const int Sha256HexLength = 64;

    private static readonly UTF8Encoding Utf8Strict = new(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true);
    private static readonly JsonSerializerSettings JsonSettings = SpaceReplayProtocol.CreateJsonSettings();

    public static int Main(string[] args) {
        if (!TryParseArgs(args, out var serve, out var stagingRoot, out var ifcHelper, out var ifcHelperScratchDir, out var argError)) {
            Console.Error.WriteLine($"space-runner: {argError}");
            return ExitProtocolError;
        }

        stagingRoot ??= ResolveStagingRootFromEnv();
        var helperScratchRoot = !string.IsNullOrWhiteSpace(ifcHelperScratchDir)
            ? ifcHelperScratchDir
            : (!string.IsNullOrWhiteSpace(stagingRoot) ? Path.Combine(stagingRoot!, ".ifc-helper") : null);
        var cache = new SpaceReplayCache();
        using var shutdownCts = new CancellationTokenSource();
        ConsoleCancelEventHandler onCancel = (_, e) => {
            e.Cancel = true;
            try { shutdownCts.Cancel(); } catch (ObjectDisposedException) { }
        };
        EventHandler onProcessExit = (_, _) => {
            try { shutdownCts.Cancel(); } catch (ObjectDisposedException) { }
        };
        Console.CancelKeyPress += onCancel;
        AppDomain.CurrentDomain.ProcessExit += onProcessExit;

        try {
            using var stdin = Console.OpenStandardInput();
            using var stdout = Console.OpenStandardOutput();

            if (!serve) {
                if (!TryReadFramedRequest(stdin, out var requestJson, out var chunks))
                    throw new ProtocolException(ExitProtocolError, "Truncated stdin frame header (expected 12 bytes).");
                Span<byte> trailing = stackalloc byte[1];
                if (stdin.Read(trailing) != 0)
                    throw new ProtocolException(ExitProtocolError, "Unexpected trailing bytes after framed stdin payload.");

                var jsonBytes = Dispatch(requestJson, chunks, cache, stagingRoot, ifcHelper, helperScratchRoot, shutdownCts.Token);
                stdout.Write(jsonBytes, 0, jsonBytes.Length);
                stdout.Flush();
                return ExitOk;
            }

            while (!shutdownCts.IsCancellationRequested && TryReadFramedRequest(stdin, out var requestJson, out var chunks)) {
                var jsonBytes = Dispatch(requestJson, chunks, cache, stagingRoot, ifcHelper, helperScratchRoot, shutdownCts.Token);
                WriteFramedResponse(stdout, jsonBytes);
                stdout.Flush();
            }

            return ExitOk;
        } catch (ProtocolException ex) {
            Console.Error.WriteLine($"space-runner: {ex.Message}");
            return ex.ExitCode;
        } catch (Exception ex) {
            Console.Error.WriteLine($"space-runner: unhandled error: {ex}");
            return ExitInternalError;
        } finally {
            Console.CancelKeyPress -= onCancel;
            AppDomain.CurrentDomain.ProcessExit -= onProcessExit;
        }
    }

    private static bool TryParseArgs(
        string[] args,
        out bool serve,
        out string? stagingRoot,
        out IfcHelperCommand? ifcHelper,
        out string? ifcHelperScratchDir,
        out string? error
    ) {
        serve = false;
        stagingRoot = null;
        ifcHelper = null;
        ifcHelperScratchDir = null;
        error = null;
        string? helperExe = null;
        var helperArgs = new List<string>();
        for (var i = 0; i < args.Length; i++) {
            var arg = args[i];
            if (arg == "--serve") {
                serve = true;
            } else if (arg == "--staging-root") {
                if (i + 1 >= args.Length || string.IsNullOrWhiteSpace(args[i + 1])) {
                    error = "--staging-root requires a non-empty directory path.";
                    return false;
                }
                stagingRoot = args[++i];
            } else if (arg == "--ifc-helper-scratch-dir") {
                if (i + 1 >= args.Length || string.IsNullOrWhiteSpace(args[i + 1])) {
                    error = "--ifc-helper-scratch-dir requires a non-empty directory path.";
                    return false;
                }
                var scratch = args[++i];
                if (!Path.IsPathRooted(scratch)) {
                    error = "--ifc-helper-scratch-dir must be an absolute path.";
                    return false;
                }
                ifcHelperScratchDir = scratch;
            } else if (arg == "--ifc-helper") {
                if (i + 1 >= args.Length || string.IsNullOrWhiteSpace(args[i + 1])) {
                    error = "--ifc-helper requires an absolute executable path.";
                    return false;
                }
                var candidate = args[++i];
                if (!Path.IsPathRooted(candidate)) {
                    error = "--ifc-helper must be an absolute path.";
                    return false;
                }
                helperExe = candidate;
            } else if (arg == "--ifc-helper-arg") {
                if (i + 1 >= args.Length) {
                    error = "--ifc-helper-arg requires a value.";
                    return false;
                }
                helperArgs.Add(args[++i]);
            } else {
                error = $"Unknown CLI argument '{arg}'. Supported: [--serve] [--staging-root <dir>] [--ifc-helper-scratch-dir <abs-dir>] [--ifc-helper <abs-exe>] [--ifc-helper-arg <arg>].";
                return false;
            }
        }
        if (helperArgs.Count > 0 && helperExe is null) {
            error = "--ifc-helper-arg requires --ifc-helper.";
            return false;
        }
        if (helperExe is not null)
            ifcHelper = new IfcHelperCommand(helperExe, helperArgs);
        return true;
    }

    private static string? ResolveStagingRootFromEnv() {
        var explicitRoot = Environment.GetEnvironmentVariable("PE_SPACE_STAGING_ROOT");
        if (!string.IsNullOrWhiteSpace(explicitRoot)) return explicitRoot;
        var runtimeRoot = Environment.GetEnvironmentVariable("PE_HOST_RUNTIME_ROOT");
        if (!string.IsNullOrWhiteSpace(runtimeRoot)) return Path.Combine(runtimeRoot, "cache", "space-staging");
        return null;
    }

    private static byte[] Dispatch(
        string requestJson,
        Dictionary<string, byte[]> chunks,
        SpaceReplayCache cache,
        string? stagingRoot,
        IfcHelperCommand? ifcHelper,
        string? helperScratchRoot,
        CancellationToken cancellation
    ) {
        Func<Action<Stream>, (SpaceStagedFile File, SpaceStagingReceipt? Receipt)>? stageScene =
            string.IsNullOrWhiteSpace(stagingRoot) ? null : write => StageSceneFile(stagingRoot!, write);
        Func<byte[], string, IReadOnlyList<Aabb>, int, double, CancellationToken, IfcHelperResult>? invokeHelper =
            ifcHelper is null ? null : (bytes, sha, boxes, threads, timeout, ct) => IfcHelperClient.Run(ifcHelper, helperScratchRoot, bytes, sha, boxes, threads, timeout, ct);

        // A request whose JSON cannot be read is a typed gap for its own frame (SpaceReplay.ExecuteJson), so one bad frame
        // never ends a persistent runner; only a broken frame (framing, UTF-8) is fatal.
        var response = SpaceReplay.ExecuteJson(
            requestJson, chunks, cache, stageScene, cancellation,
            reconcileIfcDirect: (snap, nativeChunks, req, ct) => {
                Func<SpaceObservationSnapshot, IReadOnlyDictionary<string, byte[]>, SpaceStagingReceipt>? stageIfcSnapshot =
                    string.IsNullOrWhiteSpace(stagingRoot)
                        ? null
                        : (reconciledSnap, map) => StageIfcSnapshot(stagingRoot!, reconciledSnap, map, req.OutputStagingToken);
                return IfcDirectReconciler.Execute(snap, nativeChunks, req, invokeHelper, stageIfcSnapshot, cancellation: ct);
            });
        if (response.Status == SpaceReplayStatus.Gap && response.Gap is { } gap) {
            Console.Error.WriteLine($"space-runner: replay gap kind={gap.Kind} reason={gap.Reason}");
        }

        return Utf8Strict.GetBytes(JsonConvert.SerializeObject(response, JsonSettings));
    }

    private static SpaceStagingReceipt StageIfcSnapshot(
        string stagingRoot,
        SpaceObservationSnapshot snapshot,
        IReadOnlyDictionary<string, byte[]> chunks,
        string? requestedToken = null
    ) {
        if (requestedToken is not null && !IfcDirectReconciler.IsValidStagingToken(requestedToken))
            throw new ArgumentException("OutputStagingToken must be 32 lowercase hex characters.", nameof(requestedToken));
        var token = requestedToken ?? Guid.NewGuid().ToString("N");
        var folder = Path.Combine(stagingRoot, token);
        var chunksFolder = Path.Combine(folder, "chunks");
        Directory.CreateDirectory(chunksFolder);
        try {
            var snapshotPath = Path.Combine(folder, "snapshot.json");
            using (var output = File.Create(snapshotPath))
                SpaceReplayProtocol.WriteJson(output, snapshot);
            SpaceStagedFile stagedSnapshot;
            using (var input = File.OpenRead(snapshotPath)) {
                var sha = Convert.ToHexString(SHA256.HashData(input)).ToLowerInvariant();
                stagedSnapshot = new SpaceStagedFile(sha, new FileInfo(snapshotPath).Length);
            }

            var stagedChunks = new List<SpaceStagedFile>(chunks.Count);
            foreach (var pair in chunks.OrderBy(kv => kv.Key, StringComparer.OrdinalIgnoreCase)) {
                var sha = pair.Key.ToLowerInvariant();
                var path = Path.Combine(chunksFolder, $"{sha}.pesg");
                File.WriteAllBytes(path, pair.Value);
                stagedChunks.Add(new SpaceStagedFile(sha, pair.Value.LongLength));
            }
            return new SpaceStagingReceipt(token, stagedSnapshot, stagedChunks, null);
        } catch {
            try { if (Directory.Exists(folder)) Directory.Delete(folder, true); } catch { }
            throw;
        }
    }

    private static (SpaceStagedFile File, SpaceStagingReceipt? Receipt) StageSceneFile(string stagingRoot, Action<Stream> write) {
        var token = Guid.NewGuid().ToString("N");
        var folder = Path.Combine(stagingRoot, token);
        Directory.CreateDirectory(folder);
        try {
            var path = Path.Combine(folder, "scene.psc1");
            using (var output = File.Create(path)) write(output);
            using var input = File.OpenRead(path);
            var sha = Convert.ToHexString(SHA256.HashData(input)).ToLowerInvariant();
            var staged = new SpaceStagedFile(sha, new FileInfo(path).Length);
            return (staged, new SpaceStagingReceipt(token, null, [], staged));
        } catch {
            try { if (Directory.Exists(folder)) Directory.Delete(folder, true); } catch { }
            throw;
        }
    }

    private static void WriteFramedResponse(Stream stdout, byte[] jsonBytes) {
        Span<byte> header = stackalloc byte[12];
        header[0] = (byte)'P';
        header[1] = (byte)'E';
        header[2] = (byte)'S';
        header[3] = (byte)'R';
        BinaryPrimitives.WriteUInt32LittleEndian(header.Slice(4, 4), ProtocolVersion);
        BinaryPrimitives.WriteUInt32LittleEndian(header.Slice(8, 4), (uint)jsonBytes.Length);
        stdout.Write(header);
        stdout.Write(jsonBytes, 0, jsonBytes.Length);
        Span<byte> zeroChunks = stackalloc byte[4];
        BinaryPrimitives.WriteUInt32LittleEndian(zeroChunks, 0u);
        stdout.Write(zeroChunks);
    }

    /// <summary>Reads the next PESR v1 frame completely (header, UTF-8 JSON body, and all chunks) so --serve
    /// stays frame-aligned even when strict JSON decoding rejects unknown members. Returns false ONLY on clean
    /// 0-byte EOF before the header; any partial/malformed frame throws <see cref="ProtocolException" />.</summary>
    private static bool TryReadFramedRequest(
        Stream stdin,
        out string requestJson,
        out Dictionary<string, byte[]> chunks
    ) {
        requestJson = null!;
        chunks = null!;

        Span<byte> header = stackalloc byte[12];
        var first = stdin.Read(header.Slice(0, 1));
        if (first == 0) return false;
        if (!ReadExact(stdin, header.Slice(1)))
            throw new ProtocolException(ExitProtocolError, "Truncated stdin frame header (expected 12 bytes).");

        if (header[0] != (byte)'P' || header[1] != (byte)'E' || header[2] != (byte)'S' || header[3] != (byte)'R')
            throw new ProtocolException(ExitProtocolError, "Invalid stdin frame magic (expected 'PESR').");

        var version = BinaryPrimitives.ReadUInt32LittleEndian(header.Slice(4, 4));
        if (version != ProtocolVersion)
            throw new ProtocolException(ExitProtocolError, $"Unsupported stdin frame protocol version {version} (expected {ProtocolVersion}).");

        var jsonLength = BinaryPrimitives.ReadUInt32LittleEndian(header.Slice(8, 4));
        if (jsonLength == 0 || jsonLength > MaxJsonBytes)
            throw new ProtocolException(jsonLength == 0 ? ExitProtocolError : ExitLimitExceeded,
                $"Invalid JSON request length {jsonLength} (allowed 1..{MaxJsonBytes}).");

        long totalBytes = 12L + jsonLength;
        var jsonBuffer = new byte[jsonLength];
        if (!ReadExact(stdin, jsonBuffer))
            throw new ProtocolException(ExitProtocolError, $"Truncated JSON request body (expected {jsonLength} bytes).");

        string jsonText;
        try { jsonText = Utf8Strict.GetString(jsonBuffer); }
        catch (DecoderFallbackException ex) { throw new ProtocolException(ExitInvalidJson, $"Request JSON is not valid UTF-8: {ex.Message}"); }

        Span<byte> u32 = stackalloc byte[4];
        if (!ReadExact(stdin, u32))
            throw new ProtocolException(ExitProtocolError, "Truncated stdin frame: missing chunk count.");
        var chunkCount = BinaryPrimitives.ReadUInt32LittleEndian(u32);
        if (chunkCount > MaxChunkCount)
            throw new ProtocolException(ExitLimitExceeded, $"Chunk count {chunkCount} exceeds maximum {MaxChunkCount}.");

        var chunkMap = new Dictionary<string, byte[]>((int)chunkCount, StringComparer.OrdinalIgnoreCase);
        Span<byte> shaBuf = stackalloc byte[Sha256HexLength];
        for (uint i = 0; i < chunkCount; i++) {
            if (!ReadExact(stdin, u32))
                throw new ProtocolException(ExitProtocolError, $"Truncated stdin frame: missing SHA-256 length for chunk {i}.");
            var shaLen = BinaryPrimitives.ReadUInt32LittleEndian(u32);
            if (shaLen != Sha256HexLength)
                throw new ProtocolException(ExitProtocolError, $"Invalid SHA-256 digest length {shaLen} for chunk {i} (expected {Sha256HexLength}).");
            if (!ReadExact(stdin, shaBuf))
                throw new ProtocolException(ExitProtocolError, $"Truncated stdin frame: missing SHA-256 digest for chunk {i}.");

            var shaHex = Encoding.ASCII.GetString(shaBuf).ToLowerInvariant();
            if (!IsHex64(shaHex))
                throw new ProtocolException(ExitProtocolError, $"Invalid non-hex SHA-256 digest for chunk {i}.");

            if (!ReadExact(stdin, u32))
                throw new ProtocolException(ExitProtocolError, $"Truncated stdin frame: missing byte length for chunk {i}.");
            var chunkLen = BinaryPrimitives.ReadUInt32LittleEndian(u32);
            if (chunkLen > MaxSingleChunkBytes)
                throw new ProtocolException(ExitLimitExceeded, $"Chunk {i} size {chunkLen} exceeds maximum {MaxSingleChunkBytes}.");

            totalBytes += 8L + Sha256HexLength + chunkLen;
            if (totalBytes > MaxTotalPayloadBytes)
                throw new ProtocolException(ExitLimitExceeded, $"Total framed stdin payload exceeds maximum {MaxTotalPayloadBytes} bytes.");

            var chunkBytes = new byte[chunkLen];
            if (!ReadExact(stdin, chunkBytes))
                throw new ProtocolException(ExitProtocolError, $"Truncated stdin frame: missing body for chunk {i} (expected {chunkLen} bytes).");

            if (!chunkMap.TryAdd(shaHex, chunkBytes))
                throw new ProtocolException(ExitProtocolError, $"Duplicate chunk digest '{shaHex}' in stdin frame.");
        }

        requestJson = jsonText;
        chunks = chunkMap;
        return true;
    }

    private static bool ReadExact(Stream stream, Span<byte> buffer) {
        var offset = 0;
        while (offset < buffer.Length) {
            var read = stream.Read(buffer.Slice(offset));
            if (read == 0) return false;
            offset += read;
        }
        return true;
    }

    private static bool IsHex64(string value) {
        if (value.Length != Sha256HexLength) return false;
        foreach (var ch in value) {
            if (!((ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f'))) return false;
        }
        return true;
    }

    private sealed class ProtocolException(int exitCode, string message) : Exception(message) {
        public int ExitCode { get; } = exitCode;
    }
}
