using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Mechanical;
using Pe.Shared.HostContracts.Run;
using PeSdk.Public.Ui;
using Serilog.Events;
using System.Runtime.CompilerServices;

namespace Pe.App.Shell;

public sealed record FindLookupResult(bool Found, bool CloseOnAdmit);

public sealed record FindInvokeReply(
    bool Forward,
    string Verdict,
    string? Code,
    string? Detail,
    string? ResultJson);

public delegate Task<FindInvokeReply> FindInvokeHandler(
    string opKey,
    Guid requestId,
    string bodyJson,
    string? expectedOpenId,
    Func<bool> isCurrent,
    Action? onAdmit,
    CancellationToken ct);

public delegate Task<FindUiReply> FindUiPortHandler(
    FindUiRequest request,
    Func<bool> isCurrent,
    Action? onAdmit,
    CancellationToken ct);

public sealed record HostLaunchSummary(
    bool Success,
    bool AlreadyRunning,
    bool StartedProcess,
    string Message,
    bool WatcherOwnsStartup = false);

public static class PeAppShell {
    private static int _connectionGeneration;
    private static long _ownershipSequence;
    private static long _currentOwner;

    public static PeProductHost? CurrentHost { get; set; }
    public static IUiDocumentTracker? Documents => CurrentHost?.DocumentTracker;
    public static RevitTaskQueue? TaskQueue => CurrentHost?.TaskQueue;
    public static string? ConnectedSessionId { get; set; }
    public static string? BuildStamp { get; set; }
    public static AddInId? ActiveAddInId { get; set; }

    public static int ConnectionGeneration => Volatile.Read(ref _connectionGeneration);
    public static int BumpConnectionGeneration() => Interlocked.Increment(ref _connectionGeneration);

    public static PeShellForwarderSlot<Func<DuctFittingAndAccessoryPressureDropData, bool>> LossServerSlot { get; } = new();
    public static PeShellUpdaterForwarder? ParameterLinksUpdater { get; set; }
    public static PeShellForwarderSlot<Action<LogEvent>> ReceiptExceptionSlot { get; } = new();
    public static PeShellForwarderSlot<Func<string?>> CurrentRequestIdSlot { get; } = new();
    public static PeShellForwarderSlot<Action<string>> SeedShortcutSlot { get; } = new();
    public static PeShellForwarderSlot<Func<string, FindLookupResult>> FindLookupSlot { get; } = new();
    public static PeShellForwarderSlot<FindInvokeHandler> FindInvokeSlot { get; } = new();
    public static PeShellForwarderSlot<FindUiPortHandler> FindUiPortSlot { get; } = new();
    public static PeShellForwarderSlot<Action> ClearToolbarFocusSlot { get; } = new();
    public static PeShellForwarderSlot<Func<HostLaunchSummary>> EnsureHostRunningSlot { get; } = new();
    public static PeShellForwarderSlot<Func<string, bool>> LaunchBrowserRouteSlot { get; } = new();

    public static PeShellCommandForwarder ApsAuthCommand { get; } = new("CmdApsAuth");
    public static PeShellCommandForwarder CacheParametersServiceCommand { get; } = new("CmdCacheParametersService");
    public static PeShellCommandForwarder CloseModelCommand { get; } = new("CmdCloseModel");
    public static PeShellCommandForwarder PeToolsCommand { get; } = new("CmdPeTools");

    [MethodImpl(MethodImplOptions.NoInlining)]
    public static long ClaimGenerationOwnership() {
        var token = Interlocked.Increment(ref _ownershipSequence);
        Volatile.Write(ref _currentOwner, token);
        return token;
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    public static bool ClearGenerationSlotsIfOwner(long ownerToken) {
        if (Interlocked.CompareExchange(ref _currentOwner, 0, ownerToken) != ownerToken)
            return false;
        LossServerSlot.Clear();
        ParameterLinksUpdater?.Clear();
        CurrentRequestIdSlot.Clear();
        SeedShortcutSlot.Clear();
        FindLookupSlot.Clear();
        FindInvokeSlot.Clear();
        FindUiPortSlot.Clear();
        ApsAuthCommand.Clear();
        CacheParametersServiceCommand.Clear();
        CloseModelCommand.Clear();
        PeToolsCommand.Clear();
        return true;
    }
}
