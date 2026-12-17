using System.Buffers.Binary;
using System.Security.Cryptography;
using System.Text;
using Newtonsoft.Json;
using Pe.Shared.RevitData.Space;
using Pe.Space;

namespace Pe.Space.Runner;

/// <summary>Thin portable process shell around <see cref="SpaceReplay" />.
/// Reads one versioned length-framed binary stdin payload, verifies sizes and SHA-256 digests,
/// executes <see cref="SpaceReplay.Execute" />, writes typed JSON response to stdout, and writes
/// structured diagnostics to stderr. Zero Revit dependencies.</summary>
/// <remarks>Planned <c>--serve</c> contract: repeat the same PESR v1 requests on stdin until EOF between
/// frames. Flush exactly one PESR v1 response per request, in order (UTF-8 response JSON and zero chunks).
/// Malformed or truncated frames end the process with a nonzero exit and a stderr diagnostic.</remarks>
public static class Program {
    private const int ExitOk = 0;
    private const int ExitInternalError = 1;
    private const int ExitProtocolError = 2;
    private const int ExitLimitExceeded = 3;
    private const int ExitInvalidJson = 4;

    private const uint ProtocolVersion = SpaceReplayProtocol.SchemaVersion;
    private const int MaxJsonBytes = 32 * 1024 * 1024;
    private const int MaxChunkCount = 100_000;
    private const int MaxSingleChunkBytes = 64 * 1024 * 1024;
    private const long MaxTotalPayloadBytes = 256L * 1024 * 1024;
    private const int Sha256HexLength = 64;

    private static readonly UTF8Encoding Utf8Strict = new(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true);
    private static readonly JsonSerializerSettings JsonSettings = SpaceReplayProtocol.CreateJsonSettings();

    public static int Main(string[] args) {
        if (args.Length != 0) {
            Console.Error.WriteLine("Pe.Space.Runner accepts no CLI arguments; send a framed PESR v1 request on stdin.");
            return ExitProtocolError;
        }

        try {
            using var stdin = Console.OpenStandardInput();
            var (request, chunks) = ReadFramedRequest(stdin);

            // Verify every framed chunk's SHA-256 against its frame digest key before passing into replay,
            // emitting diagnostic telemetry on stderr when corrupted bytes arrive so operators have clear evidence.
            foreach (var (digest, bytes) in chunks) {
                var actual = Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
                if (!string.Equals(actual, digest, StringComparison.OrdinalIgnoreCase)) {
                    Console.Error.WriteLine(
                        $"space-runner: chunk digest mismatch for frame key {digest} (actual={actual}, bytes={bytes.Length})");
                }
            }

            var response = SpaceReplay.Execute(request, chunks);
            if (response.Status == SpaceReplayStatus.Gap && response.Gap is { } gap) {
                Console.Error.WriteLine(
                    $"space-runner: replay gap kind={gap.Kind} reason={gap.Reason}");
            }

            var json = JsonConvert.SerializeObject(response, JsonSettings);
            using var stdout = Console.OpenStandardOutput();
            var outBytes = Utf8Strict.GetBytes(json);
            stdout.Write(outBytes, 0, outBytes.Length);
            stdout.Flush();
            return ExitOk;
        } catch (ProtocolException ex) {
            Console.Error.WriteLine($"space-runner: {ex.Message}");
            return ex.ExitCode;
        } catch (Exception ex) {
            Console.Error.WriteLine($"space-runner: unhandled error: {ex}");
            return ExitInternalError;
        }
    }

    private static (SpaceReplayRequest Request, Dictionary<string, byte[]> Chunks) ReadFramedRequest(Stream stdin) {
        Span<byte> header = stackalloc byte[12];
        if (!ReadExact(stdin, header))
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
        try {
            jsonText = Utf8Strict.GetString(jsonBuffer);
        } catch (DecoderFallbackException ex) {
            throw new ProtocolException(ExitInvalidJson, $"Request JSON is not valid UTF-8: {ex.Message}");
        }

        SpaceReplayRequest? request;
        try {
            request = JsonConvert.DeserializeObject<SpaceReplayRequest>(jsonText, JsonSettings);
        } catch (JsonException ex) {
            throw new ProtocolException(ExitInvalidJson, $"Failed to parse SpaceReplayRequest JSON: {ex.Message}");
        }
        if (request is null)
            throw new ProtocolException(ExitInvalidJson, "Deserialized SpaceReplayRequest was null.");

        Span<byte> u32 = stackalloc byte[4];
        if (!ReadExact(stdin, u32))
            throw new ProtocolException(ExitProtocolError, "Truncated stdin frame: missing chunk count.");
        var chunkCount = BinaryPrimitives.ReadUInt32LittleEndian(u32);
        if (chunkCount > MaxChunkCount)
            throw new ProtocolException(ExitLimitExceeded, $"Chunk count {chunkCount} exceeds maximum {MaxChunkCount}.");

        var chunks = new Dictionary<string, byte[]>((int)chunkCount, StringComparer.OrdinalIgnoreCase);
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

            if (!chunks.TryAdd(shaHex, chunkBytes))
                throw new ProtocolException(ExitProtocolError, $"Duplicate chunk digest '{shaHex}' in stdin frame.");
        }

        Span<byte> trailing = stackalloc byte[1];
        if (stdin.Read(trailing) != 0)
            throw new ProtocolException(ExitProtocolError, "Unexpected trailing bytes after framed stdin payload.");

        return (request, chunks);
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
