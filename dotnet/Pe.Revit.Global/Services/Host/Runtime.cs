using Pe.Shared.HostContracts.Bridge;
using Pe.Shared.HostContracts.Protocol;
using Pe.Shared.StorageRuntime.Modules;
using Pe.Revit.Tasks;
using Serilog;
using System.Runtime.InteropServices;

namespace Pe.Revit.Global.Services.Host;

public record RuntimeActionResult(
    bool Success,
    string Message
);

public record RuntimeStatus(
    bool IsInitialized,
    bool IsConnected,
    string BridgeUri,
    int ProcessId,
    bool HasActiveDocument,
    string? ActiveDocumentTitle,
    int AvailableModuleCount,
    string? RevitVersion,
    string? RuntimeFramework,
    string? LastError
);

/// <summary>
///     Manual lifecycle for the external host bridge.
/// </summary>
public static class HostRuntime {
    private static readonly object Sync = new();
    private static BridgeAgent? _agent;
    /// <summary>The registered host bridge session, while connected.</summary>
    public static string? ConnectedSessionId => _agent is { IsConnected: true } agent ? agent.SessionId : null;
    private static int _connections;
    /// <summary>Counts accepted bridge registrations, including reconnects with the same session ID.</summary>
    public static int ConnectionGeneration => Volatile.Read(ref _connections);
    internal static void MarkConnected() => Interlocked.Increment(ref _connections);
    private static BridgeConnectionOptions? _connectionOptions;
    private static SettingsRuntimeRegistry? _moduleRegistry;
    private static RevitTaskQueue? _revitTaskQueue;
    private static (string? SessionId, string? BuildStamp) _provenance;
    private static Action<string?>? _onDisconnected;
    private static string? _lastError;

    public static void Initialize(
        RevitTaskQueue revitTaskQueue,
        string? sdkSessionId,
        string? buildStamp,
        Action<SettingsRuntimeRegistry>? configureModules = null,
        Action<string?>? onDisconnected = null
    ) {
        lock (Sync) {
            Log.Information("Host runtime initializing.");
            _connectionOptions = null;
            var registry = new SettingsRuntimeRegistry();
            configureModules?.Invoke(registry);
            _moduleRegistry = registry;
            _revitTaskQueue = revitTaskQueue;
            _provenance = (sdkSessionId, buildStamp);
            _onDisconnected = onDisconnected;
            _lastError = null;
            Log.Information(
                "Host runtime initialized: Modules={ModuleCount}",
                registry.GetModules().Count()
            );
        }
    }

    public static RuntimeActionResult Connect() {
        SettingsRuntimeRegistry? moduleRegistry;
        RevitTaskQueue? revitTaskQueue;
        (string? SessionId, string? BuildStamp) provenance;
        BridgeConnectionOptions connectionOptions;
        BridgeAgent? previousAgent;

        lock (Sync) {
            if (_moduleRegistry == null)
                return new RuntimeActionResult(false, "Host runtime is not initialized.");

            if (_revitTaskQueue == null)
                return new RuntimeActionResult(false, "Revit task queue is not initialized.");

            if (_agent is { IsConnected: true })
                return new RuntimeActionResult(true, "Bridge is already connected.");

            moduleRegistry = _moduleRegistry;
            revitTaskQueue = _revitTaskQueue;
            provenance = _provenance;
            // The host may start after payload initialization. Discover its verified owner on
            // every attempt so refusals stay retryable and replacement ports are never guessed.
            _connectionOptions = null;
            try {
                connectionOptions = _connectionOptions = BridgeConnectionOptions.FromEnvironment();
            } catch (Exception ex) {
                _lastError = ex.Message;
                Log.Warning(ex, "Host runtime could not resolve its configured host service.");
                return new RuntimeActionResult(false, ex.Message);
            }
            previousAgent = _agent;
            _agent = null;
        }

        var connectStopwatch = Stopwatch.StartNew();
        Log.Information(
            "Host runtime connect starting: BridgeUri={BridgeUri}, ConnectTimeoutMs={ConnectTimeoutMs}, Modules={ModuleCount}, ActiveDocument={ActiveDocumentTitle}",
            connectionOptions.BridgeUri,
            connectionOptions.ConnectTimeoutMs,
            moduleRegistry.GetModules().Count(),
            RevitUiSession.CurrentUIApplication.GetActiveDocument()?.Title
        );

        var disposeStopwatch = Stopwatch.StartNew();
        previousAgent?.Dispose();
        Log.Information(
            "Host runtime cleared existing bridge agent in {ElapsedMs} ms.",
            disposeStopwatch.ElapsedMilliseconds
        );

        BridgeAgent? newAgent = null;

        try {
            var createStopwatch = Stopwatch.StartNew();
            newAgent = new BridgeAgent(moduleRegistry, connectionOptions, revitTaskQueue,
                provenance.SessionId, provenance.BuildStamp, OnAgentDisconnected);

            lock (Sync) {
                _agent = newAgent;
                _lastError = null;
            }

            Log.Information(
                "Host runtime connect completed in {ElapsedMs} ms. Bridge agent created in {AgentCreateElapsedMs} ms.",
                connectStopwatch.ElapsedMilliseconds,
                createStopwatch.ElapsedMilliseconds
            );
            return new RuntimeActionResult(
                true,
                $"Connected to host bridge '{connectionOptions.BridgeUri}'."
            );
        } catch (Exception ex) {
            lock (Sync)
                _lastError = ex.Message;

            newAgent?.Dispose();
            Log.Error(
                ex,
                "Host runtime connect failed after {ElapsedMs} ms: BridgeUri={BridgeUri}, ConnectTimeoutMs={ConnectTimeoutMs}",
                connectStopwatch.ElapsedMilliseconds,
                connectionOptions.BridgeUri,
                connectionOptions.ConnectTimeoutMs
            );
            return new RuntimeActionResult(
                false,
                $"Failed to connect to host bridge '{connectionOptions.BridgeUri}': {ex.Message}"
            );
        }
    }

    public static RuntimeActionResult Disconnect() {
        lock (Sync) {
            if (_agent == null)
                return new RuntimeActionResult(true, "Bridge is already disconnected.");

            var disconnectStopwatch = Stopwatch.StartNew();
            Log.Information("Host runtime disconnect starting: BridgeUri={BridgeUri}",
                _connectionOptions?.BridgeUri);
            _agent.Dispose();
            _agent = null;
            Log.Information("Host runtime disconnect completed in {ElapsedMs} ms.",
                disconnectStopwatch.ElapsedMilliseconds);
            return new RuntimeActionResult(true, "Disconnected from host.");
        }
    }

    public static void Shutdown() {
        lock (Sync) {
            var shutdownStopwatch = Stopwatch.StartNew();
            Log.Information("Host runtime shutdown starting.");
            _agent?.Dispose();
            _agent = null;
            Log.Information("Host runtime shutdown completed in {ElapsedMs} ms.",
                shutdownStopwatch.ElapsedMilliseconds);
        }
    }

    private static void OnAgentDisconnected(string? reason) {
        Action<string?>? onDisconnected;
        lock (Sync) {
            _lastError = reason;
            onDisconnected = _onDisconnected;
        }

        onDisconnected?.Invoke(reason);
    }

    public static RuntimeStatus GetStatus() {
        lock (Sync) {
            if (_agent != null) {
                return _agent.GetStatus() with {
                    IsInitialized = _moduleRegistry != null,
                    BridgeUri = _connectionOptions?.BridgeUri.ToString() ?? string.Empty,
                    ProcessId = Process.GetCurrentProcess().Id,
                    LastError = _lastError ?? _agent.LastError
                };
            }

            var activeDocument = RevitUiSession.CurrentUIApplication.GetActiveDocument();
            return new RuntimeStatus(
                _moduleRegistry != null,
                false,
                _connectionOptions?.BridgeUri.ToString() ?? string.Empty,
                Process.GetCurrentProcess().Id,
                activeDocument != null,
                activeDocument?.Title,
                _moduleRegistry?.GetModules().Count() ?? 0,
                RevitUiSession.CurrentUIApplication.Application.VersionNumber,
                RuntimeInformation.FrameworkDescription,
                _lastError
            );
        }
    }
}
