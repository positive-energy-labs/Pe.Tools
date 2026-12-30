using PeSdk.Public.Ui;
using Serilog;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;

namespace Pe.Revit.Global.Services.Host;

public record RuntimeActionResult(
    bool Success,
    string Message
);

public record RuntimeStatus(
    bool IsInitialized,
    int ProcessId,
    bool HasActiveDocument,
    string? ActiveDocumentTitle,
    int AvailableModuleCount,
    string? RevitVersion,
    string? RuntimeFramework
);

public static class HostRuntime {
    private sealed record Session(int ModuleCount, string? Id);
    private static volatile Session? _session;
    public static string? ConnectedSessionId => _session?.Id;

    internal static void Initialize(int moduleCount, string? sessionId) =>
        _session = new(moduleCount, string.IsNullOrWhiteSpace(sessionId) ? ComputeProcessSessionId() : sessionId!.Trim());

    internal static void Shutdown() => _session = null;

    public static RuntimeStatus GetStatus() {
        var session = _session;
        var ui = RevitUiSession.CurrentUIApplication;
        var active = ui.GetActiveDocument();
        using var process = Process.GetCurrentProcess();
        return new(session is not null, process.Id, active is not null, active?.Title, session?.ModuleCount ?? 0,
            ui.Application.VersionNumber, RuntimeInformation.FrameworkDescription);
    }

    internal static string ComputeSessionId(int processId, long processStartUtcUnixMs) {
        var bytes = Encoding.UTF8.GetBytes($"{processId}:{processStartUtcUnixMs}");
        using var sha = SHA256.Create();
        var digest = sha.ComputeHash(bytes);
        var sb = new StringBuilder("session-", 24);
        for (var i = 0; i < 8; i++)
            _ = sb.Append(digest[i].ToString("x2"));
        return sb.ToString();
    }

    private static string? ComputeProcessSessionId() {
        try {
            using var process = Process.GetCurrentProcess();
            var startMs = new DateTimeOffset(process.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds();
            return startMs > 0 ? ComputeSessionId(process.Id, startMs) : null;
        } catch (Exception ex) {
            Log.Warning(ex, "Could not compute Revit process session id.");
            return null;
        }
    }
}
