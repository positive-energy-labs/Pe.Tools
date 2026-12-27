using Autodesk.Revit.DB.Events;
using Autodesk.Revit.UI;
using Autodesk.Revit.UI.Events;
using Pe.App.Host;
using Pe.App.Shell;
using Pe.Revit.Public.Ui;
using Pe.Revit.ServiceClient;
using Pe.Shared.HostContracts.Transport;
using Pe.Shared.Product;
using Serilog;
using Serilog.Events;
using System.Diagnostics;
using System.Reflection;
using System.Text.Json.Nodes;

namespace Pe.App.Analytics;

internal static class RevitReceipts {
    private static readonly NativeReceiptBuffer Pending = new();
    private static CancellationTokenSource Shutdown = new();
    private static readonly SemaphoreSlim DrainGate = new(1, 1);
    private static readonly Assembly Payload = typeof(RevitReceipts).Assembly;
    internal static readonly string AppVersion = Payload
        .GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion ?? "unknown";
    private static string? _reportedHostVersion;
    private static string? _sessionBuild;

    internal static void Start(string? sessionBuild) {
        _sessionBuild = sessionBuild;
        if (Shutdown.IsCancellationRequested) Shutdown = new CancellationTokenSource();
    }

    private static JsonObject Emitter() => new() {
        ["version"] = AppVersion,
        ["build"] = _sessionBuild ?? Metadata("Pe.Build"),
        ["commit"] = Metadata("Pe.Commit"),
    };

    private static string? Metadata(string key) => Payload.GetCustomAttributes<AssemblyMetadataAttribute>()
        .SingleOrDefault(value => value.Key == key)?.Value;

    internal static void Boot(string revitVersion) {
        Log.Information("Native app boot: Version={Version}, RevitVersion={RevitVersion}", AppVersion, revitVersion);
        Submit(ReceiptEventIds.Usage(ReceiptEventIds.AppBoot, new JsonObject { ["revitVersion"] = revitVersion }));
    }

    internal static Action ObserveOpens(UIControlledApplication app, IUiDocumentTracker documents) {
        var controlled = app.ControlledApplication;
        var year = controlled.VersionNumber;
        var opens = new Stack<(string Id, Stopwatch Timer, int Count)>();
        void Opening(object? sender, DocumentOpeningEventArgs args) {
            try {
                var id = Guid.NewGuid().ToString();
                var count = documents.ListDocuments().Count;
                opens.Push((id, Stopwatch.StartNew(), count));
                Submit(ReceiptEventIds.Usage(ReceiptEventIds.DocumentOpen, new JsonObject {
                    ["revitVersion"] = year,
                    ["phase"] = "started",
                    ["openDocumentCount"] = count
                }), id);
            } catch (Exception error) { Log.Debug(error, "Could not observe document opening"); }
        }
        void Opened(object? sender, DocumentOpenedEventArgs args) {
            if (opens.Count == 0) return;
            var open = opens.Pop();
            try {
                Submit(ReceiptEventIds.Usage(ReceiptEventIds.DocumentOpen, new JsonObject {
                    ["revitVersion"] = year,
                    ["phase"] = "finished",
                    ["openDocumentCount"] = open.Count,
                    ["durationMs"] = open.Timer.ElapsedMilliseconds,
                    ["outcome"] = args.Status switch {
                        RevitAPIEventStatus.Succeeded => "succeeded",
                        RevitAPIEventStatus.Cancelled => "cancelled",
                        RevitAPIEventStatus.Failed => "failed",
                        _ => "unknown"
                    }
                }), open.Id);
            } catch (Exception error) { Log.Debug(error, "Could not observe document opened"); }
        }
        void Closing(object? sender, ApplicationClosingEventArgs args) =>
            Submit(ReceiptEventIds.Usage(ReceiptEventIds.Closing, new JsonObject { ["revitVersion"] = year }));
        controlled.DocumentOpening += Opening;
        controlled.DocumentOpened += Opened;
        app.ApplicationClosing += Closing;
        return () => {
            controlled.DocumentOpening -= Opening;
            controlled.DocumentOpened -= Opened;
            app.ApplicationClosing -= Closing;
        };
    }

    internal static void RibbonClick(string id) {
        var command = Payload.GetTypes().FirstOrDefault(type =>
            typeof(IExternalCommand).IsAssignableFrom(type) &&
            type.FullName != null && id.EndsWith(type.FullName, StringComparison.Ordinal));
        if (command != null)
            Submit(ReceiptEventIds.Usage(ReceiptEventIds.RibbonClick, new JsonObject { ["commandCode"] = command.Name }));
    }

    internal static void Fault(LogEvent logEvent) {
        var code = logEvent.Level == LogEventLevel.Fatal ? "process.uncaught" : "native.failed";
        var requestId = PeAppShell.CurrentRequestIdSlot.TryInvoke(fn => fn(), out var id) ? id : null;
        Submit(new JsonObject { ["kind"] = "diagnostic", ["code"] = code }, requestId);
    }

    internal static void Operation(string id, string key, string verdict) {
        try {
            using var process = Process.GetCurrentProcess();
            if (process.MainModule is not { } executable) return;
            Submit(new JsonObject {
                ["kind"] = "native",
                ["verdict"] = verdict,
                ["localRef"] = new JsonObject {
                    ["requestId"] = id,
                    ["key"] = key,
                    ["process"] = new JsonObject {
                        ["pid"] = process.Id,
                        ["processStartUtc"] = process.StartTime.ToUniversalTime().ToString("o"),
                        ["executable"] = executable.FileName
                    }
                }
            }, id);
        } catch (Exception error) {
            Log.Debug(error, "Could not forward the durable One Find receipt");
        }
    }

    private static void Submit(JsonObject body, string? requestId = null) {
        if (Shutdown.IsCancellationRequested) return;
        try {
            Pending.Enqueue(ReceiptEventIds.Producer(body, Emitter(), requestId));
            FlushPending();
        } catch {
        }
    }

    internal static void FlushPending() => _ = DrainAsync();

    private static async Task DrainAsync() {
        if (!await DrainGate.WaitAsync(0).ConfigureAwait(false)) return;
        var shutdown = Shutdown;
        var drained = false;
        try {
            var retries = 0;
            while (!shutdown.IsCancellationRequested && Pending.Peek() is { } fact) {
                using var deadline = CancellationTokenSource.CreateLinkedTokenSource(shutdown.Token);
                deadline.CancelAfter(TimeSpan.FromSeconds(2));
                var delivery = await RevitReceiptClient.ForwardAsync(fact, deadline.Token).ConfigureAwait(false);
                if (delivery == RevitReceiptClient.Delivery.Retry) {
                    if (retries == 6) return;
                    await Task.Delay(TimeSpan.FromSeconds(1 << retries++), shutdown.Token).ConfigureAwait(false);
                    continue;
                }
                retries = 0;
                Pending.Remove(fact);
                if (delivery == RevitReceiptClient.Delivery.Invalid)
                    Log.Warning("The host rejected a malformed native receipt (HTTP 400)");
            }
            drained = true;
        } catch {
        } finally {
            DrainGate.Release();
            if ((drained || !ReferenceEquals(shutdown, Shutdown)) && !Shutdown.IsCancellationRequested && Pending.Peek() != null)
                FlushPending();
        }
    }

    internal static void Stop() => Shutdown.Cancel();

    internal static void ReportHostVersion() {
        try {
            var host = PeServiceDiscovery.TryDiscover(ProductRuntimeLayout.Current.RootPath,
                HostEndpoint.RuntimeServiceName)?.Version;
            if (host == null || host == AppVersion || host == _reportedHostVersion) return;
            _reportedHostVersion = host;
            Log.Warning("Installed host {HostVersion} does not match add-in {AppVersion}.", host, AppVersion);
            Submit(ReceiptEventIds.Usage(ReceiptEventIds.VersionMismatch, new JsonObject { ["hostVersion"] = host }));
        } catch {
        }
    }
}
