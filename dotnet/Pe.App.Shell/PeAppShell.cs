using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Mechanical;
using Pe.Revit.Public.Db;
using Pe.Revit.Public.Identity;
using Pe.Revit.Public.Ui;
using Pe.Revit.Public.Wire;
using Serilog.Events;
using System.Collections.Concurrent;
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
    private static readonly ConcurrentDictionary<(string IncarnationId, long OpenSequence), (string Key, int Epoch)> DocumentKeyEpochs = new();

    public static PeProductHost? CurrentHost { get; set; }
    public static IUiDocumentTracker? Documents => CurrentHost?.DocumentTracker;
    public static RevitTaskQueue? TaskQueue => CurrentHost?.TaskQueue;
    public static string? ConnectedSessionId { get; set; }
    public static string? BuildStamp { get; set; }
    public static AddInId? ActiveAddInId { get; set; }

    public static int ResolveDocumentKeyEpoch(string incarnationId, long openSequence, string documentKeyId) {
        if (string.IsNullOrWhiteSpace(incarnationId) || string.IsNullOrWhiteSpace(documentKeyId))
            return 0;
        var slot = (incarnationId, openSequence);
        var updated = DocumentKeyEpochs.AddOrUpdate(
            slot,
            static (_, key) => (key, 0),
            static (_, prev, key) => string.Equals(prev.Key, key, StringComparison.Ordinal)
                ? prev
                : (key, prev.Epoch + 1),
            documentKeyId);
        return updated.Epoch;
    }

    public static void RemoveDocumentKeyEpochsByKey(string? documentKeyId) {
        if (string.IsNullOrWhiteSpace(documentKeyId)) return;
        foreach (var pair in DocumentKeyEpochs) {
            if (string.Equals(pair.Value.Key, documentKeyId, StringComparison.Ordinal))
                _ = DocumentKeyEpochs.TryRemove(pair.Key, out _);
        }
    }

    public static void ClearDocumentKeyEpochs() => DocumentKeyEpochs.Clear();

    public static IDisposable WireDocumentKeyEpochs(IUiDocumentTracker documents) {
        void OnOpened(TrackedDocumentSummary summary) =>
            _ = ResolveDocumentKeyEpoch(summary.Fence.OpenIncarnationId, summary.Fence.OpenSequence, summary.Key.Id);
        void OnLineageChanged(DocumentLineageEvent lineage) {
            if (lineage.Document is { } summary)
                _ = ResolveDocumentKeyEpoch(summary.Fence.OpenIncarnationId, summary.Fence.OpenSequence, summary.Key.Id);
        }
        void OnClosed(DocsCloseResult closed) =>
            RemoveDocumentKeyEpochsByKey(closed.DocumentKeyId);

        foreach (var existing in documents.ListDocuments()) {
            _ = ResolveDocumentKeyEpoch(existing.Fence.OpenIncarnationId, existing.Fence.OpenSequence, existing.Key.Id);
        }

        documents.Opened += OnOpened;
        documents.LineageChanged += OnLineageChanged;
        documents.Closed += OnClosed;
        return new KeyEpochWiring(documents, OnOpened, OnLineageChanged, OnClosed);
    }

    private sealed class KeyEpochWiring(
        IUiDocumentTracker documents,
        Action<TrackedDocumentSummary> onOpened,
        Action<DocumentLineageEvent> onLineageChanged,
        Action<DocsCloseResult> onClosed) : IDisposable {
        private int _disposed;
        public void Dispose() {
            if (Interlocked.Exchange(ref _disposed, 1) != 0) return;
            documents.Opened -= onOpened;
            documents.LineageChanged -= onLineageChanged;
            documents.Closed -= onClosed;
        }
    }

    public static int ConnectionGeneration => Volatile.Read(ref _connectionGeneration);
    public static int BumpConnectionGeneration() => Interlocked.Increment(ref _connectionGeneration);

    public static PeShellForwarderSlot<Func<DuctFittingAndAccessoryPressureDropData, bool>> LossServerSlot { get; } = new();
    public static PeShellUpdaterForwarder? ParameterLinksUpdater { get; set; }
    public static PeShellForwarderSlot<Action<LogEvent>> ReceiptExceptionSlot { get; } = new();
    public static PeShellForwarderSlot<Func<string?>> CurrentRequestIdSlot { get; } = new();
    public static PeShellForwarderSlot<Action<string>> SeedShortcutSlot { get; } = new();
    public static PeShellForwarderSlot<Func<string, FindLookupResult>> FindLookupSlot { get; } = new();
    public static PeShellForwarderSlot<FindInvokeHandler> FindInvokeSlot { get; } = new();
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
        ApsAuthCommand.Clear();
        CacheParametersServiceCommand.Clear();
        CloseModelCommand.Clear();
        PeToolsCommand.Clear();
        return true;
    }
}
