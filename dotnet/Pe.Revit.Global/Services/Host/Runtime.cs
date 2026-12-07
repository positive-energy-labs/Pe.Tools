using Pe.Revit.Tasks;
using Pe.Shared.StorageRuntime.Modules;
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

/// <summary>
///     In-process runtime registry and process session identity for the Revit add-in.
/// </summary>
public static class HostRuntime {
    private static readonly object Sync = new();
    private static readonly Lazy<string?> ProcessSessionId = new(ComputeProcessSessionId);
    private static SettingsRuntimeRegistry? _moduleRegistry;
    private static int _generation;

    /// <summary>The broker session id for this Revit process incarnation, matching TS <c>computeBridgeSessionId</c>.</summary>
    public static string? ConnectedSessionId => _moduleRegistry is null ? null : ProcessSessionId.Value;

    /// <summary>Non-zero once initialized; increments on re-initialization.</summary>
    public static int ConnectionGeneration => Volatile.Read(ref _generation);

    internal static SettingsRuntimeRegistry RequireModuleRegistry() => RequireModuleRegistry(_moduleRegistry);

    internal static SettingsRuntimeRegistry RequireModuleRegistry(SettingsRuntimeRegistry? registry) => registry
        ?? throw new InvalidOperationException("HostRuntime.Initialize must run before binding product operations.");

    public static void Initialize(
        RevitTaskQueue revitTaskQueue,
        Action<SettingsRuntimeRegistry>? configureModules = null
    ) {
        _ = revitTaskQueue ?? throw new ArgumentNullException(nameof(revitTaskQueue));
        lock (Sync) {
            Log.Information("Host runtime initializing.");
            var registry = new SettingsRuntimeRegistry();
            configureModules?.Invoke(registry);
            _moduleRegistry = registry;
            Interlocked.Increment(ref _generation);
            Log.Information(
                "Host runtime initialized: Modules={ModuleCount}",
                registry.GetModules().Count()
            );
        }
    }

    public static void Shutdown() {
        lock (Sync) {
            Log.Information("Host runtime shutdown.");
            _moduleRegistry = null;
        }
    }

    public static RuntimeStatus GetStatus() {
        lock (Sync) {
            var activeDocument = RevitUiSession.CurrentUIApplication.GetActiveDocument();
            return new RuntimeStatus(
                _moduleRegistry != null,
                Process.GetCurrentProcess().Id,
                activeDocument != null,
                activeDocument?.Title,
                _moduleRegistry?.GetModules().Count() ?? 0,
                RevitUiSession.CurrentUIApplication.Application.VersionNumber,
                RuntimeInformation.FrameworkDescription
            );
        }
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
