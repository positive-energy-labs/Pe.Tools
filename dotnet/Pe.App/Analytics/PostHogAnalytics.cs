using Autodesk.Revit.DB.Events;
using Autodesk.Revit.UI;
using Autodesk.Revit.UI.Events;
using Newtonsoft.Json.Linq;
using Pe.Revit.Loader.Documents;
using Pe.App.Host;
using Pe.Revit.Global.Services.Host;
using Pe.Revit.ServiceClient;
using Pe.Shared.HostContracts.Transport;
using Pe.Shared.Product;
using Serilog;
using Serilog.Core;
using Serilog.Events;
using System.Diagnostics;
using System.Reflection;

namespace Pe.App.Analytics;

/// <summary>Local-first native facts. Only the admitted host owns export identity and vendor egress.</summary>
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

    private static JObject Emitter() => new() {
        ["version"] = AppVersion,
        ["build"] = _sessionBuild ?? Metadata("Pe.Build"),
        ["commit"] = Metadata("Pe.Commit"),
    };

    private static string? Metadata(string key) => Payload.GetCustomAttributes<AssemblyMetadataAttribute>()
        .SingleOrDefault(value => value.Key == key)?.Value;

    internal static void Boot(string revitVersion) {
        Log.Information("Native app boot: Version={Version}, RevitVersion={RevitVersion}", AppVersion, revitVersion);
        Submit(ReceiptEventIds.Usage(ReceiptEventIds.AppBoot, new JObject { ["revitVersion"] = revitVersion }));
    }

    // The tracker owns admitted documents. Only the raw before/after events also cover
    // opens that fail before admission. Never read the path or a failed event's Document.
    internal static Action ObserveOpens(UIControlledApplication app, IDocumentTracker documents) {
        var controlled = app.ControlledApplication;
        var year = controlled.VersionNumber;
        var opens = new Stack<(string Id, Stopwatch Timer, int Count)>();
        void Opening(object? sender, DocumentOpeningEventArgs args) {
            try {
                var id = Guid.NewGuid().ToString();
                var count = documents.Open.Count(doc => !doc.IsLinked);
                opens.Push((id, Stopwatch.StartNew(), count));
                Submit(ReceiptEventIds.Usage(ReceiptEventIds.DocumentOpen, new JObject {
                    ["revitVersion"] = year, ["phase"] = "started", ["openDocumentCount"] = count
                }), id);
            } catch (Exception error) { Log.Debug(error, "Could not observe document opening"); }
        }
        void Opened(object? sender, DocumentOpenedEventArgs args) {
            if (opens.Count == 0) return;
            var open = opens.Pop();
            try {
                Submit(ReceiptEventIds.Usage(ReceiptEventIds.DocumentOpen, new JObject {
                    ["revitVersion"] = year, ["phase"] = "finished", ["openDocumentCount"] = open.Count,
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
            Submit(ReceiptEventIds.Usage(ReceiptEventIds.Closing, new JObject { ["revitVersion"] = year }));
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
            typeof(Autodesk.Revit.UI.IExternalCommand).IsAssignableFrom(type) &&
            type.FullName != null && id.EndsWith(type.FullName, StringComparison.Ordinal));
        if (command != null)
            Submit(ReceiptEventIds.Usage(ReceiptEventIds.RibbonClick, new JObject { ["commandCode"] = command.Name }));
    }

    internal static void Fault(LogEvent logEvent) {
        var code = logEvent.Level == LogEventLevel.Fatal ? "process.uncaught" : "native.failed";
        Submit(new JObject { ["kind"] = "diagnostic", ["code"] = code }, RevitReceiptTransport.CurrentRequestId);
    }

    internal static void Operation(string id, string key, string verdict) {
        try {
            using var process = Process.GetCurrentProcess();
            if (process.MainModule is not { } executable) return;
            Submit(new JObject {
                ["kind"] = "native", ["verdict"] = verdict,
                ["localRef"] = new JObject {
                    ["requestId"] = id, ["key"] = key,
                    ["process"] = new JObject {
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

    private static void Submit(JObject body, string? requestId = null) {
        if (Shutdown.IsCancellationRequested) return;
        try {
            Pending.Enqueue(ReceiptEventIds.Producer(body, Emitter(), requestId));
            FlushPending();
        } catch {
            // The raw boot/error record was already written locally. Never recurse through the error sink.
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
                // Boot can precede service discovery and fleet admission. Retry the same receipt
                // without waiting for another ribbon command or blocking the Revit thread.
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
            // Shutdown cancels the pending drain.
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
            Submit(ReceiptEventIds.Usage(ReceiptEventIds.VersionMismatch, new JObject { ["hostVersion"] = host }));
        } catch {
            // Service discovery must never affect native startup or reconnection.
        }
    }
}

/// <summary>The file sink precedes this sink. Free text, stack traces and source paths remain there.</summary>
internal sealed class RevitReceiptExceptionSink : ILogEventSink {
    public void Emit(LogEvent logEvent) {
        if (logEvent.Level >= LogEventLevel.Error && logEvent.Exception != null)
            RevitReceipts.Fault(logEvent);
    }
}
