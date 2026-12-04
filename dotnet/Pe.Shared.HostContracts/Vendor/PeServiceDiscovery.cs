// PeServiceDiscovery.cs — the SDK-owned platform-neutral C# discovery client (SDK-LEDGER A10).
//
// OWNED BY Pe.Revit.Sdk — DO NOT FORK. Copy this file verbatim into a consumer that CANNOT
// reference Pe.Revit.Loader (platform-neutral Shared projects under the D8 build guard); the SDK
// ships it inside the Pe.Revit.Sdk nupkg under clients/csharp/ so there is exactly ONE
// implementation per language. Dependency-free — BCL only, net48-safe, no BCL-JSON.
//
// READ-ONLY projection of the service primitive: discovery (which port does the live owner of
// service <name> hold?) and worktree-scoped naming. Writing, claiming, eviction, and spawn stay
// with Pe.Revit.Loader (C#) / pe-service.ts (TS) — this file must never grow a write path.
//
// Discovery verifies the recorded process start before returning its address.
//
// SourceServiceName is a cross-language byte contract (clients/contract-vectors.json
// `sourceServiceName` cases): normalization is full-path → forward slashes → no trailing slash →
// lowercase(invariant), then sha256 over UTF-8, first 12 hex chars.

#nullable enable

using System;
using System.Diagnostics;
using System.IO;
using System.Globalization;
using System.ComponentModel;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

namespace Pe.Revit.ServiceClient;

// Shared projects use the SDK source without referencing the Revit loader. Keep this copy
// internal so Revit projects have only the loader's public service discovery types.

/// <summary>The live owner's coordinates projected from a service file: the actually bound port.</summary>
internal sealed class DiscoveredService {
    public DiscoveredService(string name, string instanceId, string processStartUtc, int pid, int port, string lane, string version, string? health = null, string? sessionId = null, string? sourceRoot = null, string? executablePath = null) {
        Name = name;
        InstanceId = instanceId;
        ProcessStartUtc = processStartUtc;
        Pid = pid;
        Port = port;
        Lane = lane;
        Version = version;
        Health = health;
        SessionId = sessionId;
        SourceRoot = sourceRoot;
        ExecutablePath = executablePath;
    }

    public string Name { get; }
    public string InstanceId { get; }
    public string ProcessStartUtc { get; }
    public bool ProcessIsLive => PeServiceDiscovery.ProcessMatches(Pid, ProcessStartUtc);
    public int Pid { get; }
    public int Port { get; }
    public string Lane { get; }
    public string Version { get; }

    /// <summary>Schema 3, optional: the relative HTTP path that answers 2xx/3xx while the service is
    /// up. Null on a schema-2 file, which is a reason to fall back to a TCP probe — never a reason to
    /// call the service down.</summary>
    public string? Health { get; }

    /// <summary>Schema 3, optional: the Revit session this host belongs to, when the host knew it.</summary>
    public string? SessionId { get; }
    public string? SourceRoot { get; }
    public string? ExecutablePath { get; }
}

/// <summary>Optional companion endpoint published with a service's own record.</summary>
internal sealed class ServiceSidecar(string origin, int pid, string processStartUtc) {
    public string Origin { get; } = origin;
    public int Pid { get; } = pid;
    public string ProcessStartUtc { get; } = processStartUtc;
}

internal static class PeServiceDiscovery {
    internal static DateTime? StartTime(string? value) =>
        DateTimeOffset.TryParse(value, CultureInfo.InvariantCulture,
            DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out var time) ? time.UtcDateTime : null;

    private static readonly string[] WireStartFormats = ["yyyy-MM-dd'T'HH:mm:ss.FFFFFFF'Z'", "yyyy-MM-dd'T'HH:mm:ss.FFFFFFFzzz"];

    private static DateTimeOffset? WireStart(string? value) =>
        DateTimeOffset.TryParseExact(value, WireStartFormats, CultureInfo.InvariantCulture,
            DateTimeStyles.AssumeUniversal, out var time) ? time : null;

    /// <summary>Compare two service records by scoped name, launch ID and process start.</summary>
    public static bool SameIncarnation(string leftName, string? leftId, string? leftStart,
        string rightName, string? rightId, string? rightStart) =>
        string.Equals(leftName, rightName, StringComparison.OrdinalIgnoreCase)
        && !string.IsNullOrEmpty(leftId) && string.Equals(leftId, rightId, StringComparison.Ordinal)
        && WireStart(leftStart) is { } start && start == WireStart(rightStart);

    internal static bool ProcessMatches(Process process, string? start) =>
        !process.HasExited && process.StartTime.ToUniversalTime() == StartTime(start);

    internal static bool ProcessMatches(int pid, string? start) {
        try {
            using var process = Process.GetProcessById(pid);
            _ = process.Handle;
            return ProcessMatches(process, start);
        } catch (Exception ex) when (ex is ArgumentException or InvalidOperationException or Win32Exception or NotSupportedException) {
            return false;
        }
    }

    private const int SchemaVersion = 3;

    /// <summary>Every schema this reader accepts. A schema-2 file predates <c>health</c>/<c>sessionId</c>
    /// and is read with both null; rejecting it would blind a consumer to every service that has not
    /// restarted since the bump. Same rule as the loader's ServiceFile reader and pe-service.ts.</summary>
    private static readonly int[] ReadableSchemaVersions = { 2, SchemaVersion };

    /// <summary>Canonical checkout-root form for identity hashing: absolute, forward slashes, no
    /// trailing slash, lowercase. Byte-identical to the TS client's <c>normalizeSourceRoot</c>.</summary>
    public static string NormalizeSourceRoot(string sourceRoot) =>
        Path.GetFullPath(sourceRoot)
            .Replace('\\', '/')
            .TrimEnd('/')
            .ToLowerInvariant();

    /// <summary>Worktree-scoped service name for a source-run service:
    /// <c>&lt;baseName&gt;-source-&lt;12 hex of sha256(normalized root)&gt;</c>.</summary>
    public static string SourceServiceName(string baseName, string sourceRoot) {
        using var sha256 = SHA256.Create();
        var hash = sha256.ComputeHash(Encoding.UTF8.GetBytes(NormalizeSourceRoot(sourceRoot)));
        var suffix = new StringBuilder(12);
        for (var i = 0; i < 6; i++)
            suffix.Append(hash[i].ToString("x2"));
        return $"{baseName}-source-{suffix}";
    }

    /// <summary>The service file path: <c>&lt;appBase&gt;/state/service/&lt;name&gt;.json</c>.</summary>
    public static string ServiceFilePath(string appBase, string name) =>
        Path.Combine(appBase, "state", "service", name + ".json");

    /// <summary>Discover the live owner of service <paramref name="name"/> under
    /// <paramref name="appBase"/>: the file's pid/port when the schema matches and the exact recorded process is running. Absent, unreadable, schema-mismatched, or dead-owner files all read as null —
    /// never throws, never an address without a live owner.</summary>
    public static DiscoveredService? TryDiscover(string appBase, string name) {
        string text;
        try {
            var path = ServiceFilePath(appBase, name);
            if (!File.Exists(path))
                return null;
            text = File.ReadAllText(path);
        } catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) {
            return null;
        }

        // Regex-field parse (net48 has no BCL JSON) — the same minimal projection the loader uses.
        var schema = IntField(text, "schemaVersion");
        var pid = IntField(text, "pid");
        var port = IntField(text, "port");
        var instanceId = StringField(text, "instanceId");
        var start = StringField(text, "processStartUtc");
        if (schema is null || Array.IndexOf(ReadableSchemaVersions, schema.Value) < 0
            || pid is null || port is not (> 0 and <= 65535) || string.IsNullOrEmpty(instanceId)
            || start is null || !ProcessMatches(pid.Value, start))
            return null;
        return new DiscoveredService(
            name, instanceId!, start, pid.Value,
            port.Value,
            StringField(text, "lane") ?? "",
            StringField(text, "version") ?? "",
            StringField(text, "health"),
            StringField(text, "sessionId"),
            StringField(text, "sourceRoot"),
            StringField(text, "executablePath")
        );
    }

    private static int? IntField(string json, string name) {
        var match = Regex.Match(json, $"\"{Regex.Escape(name)}\"\\s*:\\s*(-?\\d+)");
        return match.Success && int.TryParse(match.Groups[1].Value, out var value) ? value : null;
    }

    private static string? StringField(string json, string name) {
        var match = Regex.Match(json, $"\"{Regex.Escape(name)}\"\\s*:\\s*\"((?:[^\"\\\\]|\\\\.)*)\"");
        return match.Success ? Regex.Unescape(match.Groups[1].Value) : null;
    }
}
