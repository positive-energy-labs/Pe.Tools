using Autodesk.Revit.DB.Events;
using Autodesk.Revit.DB.ExtensibleStorage;
using Autodesk.Revit.UI;
using Pe.App.Analytics;
using Pe.App.Commands.PeTools;
using Pe.App.Host;
using Pe.App.Toolbar;
using Pe.Revit.FamilyFoundry;
using Pe.Revit.Global.Services.Document;
using Pe.Revit.Global.Services.Host;
using Pe.Revit.Global.Services.ParameterLinks;
using Pe.Revit.Loader;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Tasks;
using Pe.Revit.SettingsRuntime.Modules;
using Pe.Shared.HostContracts.Transport;
using Pe.Shared.Product;
using Pe.Shared.StorageRuntime;
using Serilog;
using Serilog.Core;
using Serilog.Events;
using Serilog.Formatting.Display;
using System.IO;
using System.Reflection;

namespace Pe.App;

/// <summary>
///     The real application, hosted two ways: by <see cref="Application"/> in the dev lane
///     (Revit loads Pe.App directly, hot reload intact) and by Pe.Revit.Loader in the installed
///     lane (versioned payload staged until Revit restart).
///     Shutdown must release every exclusive resource
///     (bridge socket, Revit event subscriptions); leaked memory is fine, leaked handles are not.
/// </summary>
public sealed class AppCore : IPePayload {
    private static RevitTaskQueue? _revitTaskQueue;
    internal static RevitTaskQueue ApiQueue => _revitTaskQueue
        ?? throw new InvalidOperationException("The Revit API queue is unavailable.");
    private IDisposable? _sdkOperations;
    private readonly List<IDisposable> _subscriptions = [];
    private HostStartupReadiness? _devHostStartup;
#if REVIT2025_OR_GREATER
    internal static ToolbarWebViews? Toolbar { get; private set; }
    private Action? _cancelShortcutSeed;
#endif

    public void Startup(PePayloadContext context) {
        // The SDK decided the lane and roots at load time; every state path (including the log
        // below) derives from the record Capture builds, so a fault here predates Serilog.
        try {
            TsHostLauncher.Capture(context);
        } catch (Exception error) {
            File.WriteAllText(Path.Combine(Path.GetTempPath(), "Pe.Tools-startup-fault.txt"),
                $"{DateTime.UtcNow:o} Pe.Tools could not establish its runtime owner (lane '{context.Lane}').\r\n{error}\r\n");
            throw;
        }
        CreateLogger();
        RevitReceipts.Start(context.BuildStamp);

        var app = context.Application;

        // The SDK document tracker is the app's single document-event surface: identity, MRU,
        // and caches subscribe here instead of raw Revit events.
        var documents = context.Documents;
        // One change order per opening: caches (DocShadow, the sync record) observe it and Space reads its sequence.
        // Parameter Links keeps its own tracker subscription below; it reacts to changes, it caches nothing.
        var changes = Pe.Revit.Documents.DocumentChanges.Wire(documents);
        this._subscriptions.Add(changes);
        DocumentTrackerAccessor.Current = documents;
        this._subscriptions.Add(DocumentCacheMaintenance.Wire(documents, changes));
        Pe.Revit.Space.SpaceWorld.Wire(documents, work => {
            EventHandler<Autodesk.Revit.UI.Events.IdlingEventArgs>? once = null;
            once = (_, _) => {
                app.Idling -= once;
                try { work(); } catch (Exception ex) { Log.Debug(ex, "Space idle work failed"); }
            };
            app.Idling += once;
        });
        documents.ViewActivated += (doc, viewId) => {
#if REVIT2025_OR_GREATER
            Toolbar?.Focus.ClearDrawingWindow();
#endif
            MruViewBuffer.Instance.RecordViewActivation(doc, viewId);
            // Tab coloring hooks lazily here: the docking manager only exists once a document is open.
            RevitTabColorizer.EnsureStarted();
        };
        documents.Closed += key => MruViewBuffer.Instance.RemoveDocumentViews(key);

        var revitTaskQueue = new RevitTaskQueue(app);
        _revitTaskQueue = revitTaskQueue;

        RevitReceipts.Boot(context.Application.ControlledApplication.VersionNumber);
        // Raw Revit pre-events, not the SDK tracker: the tracker carries no cancellable save event.
        this._subscriptions.Add(Pe.Revit.Scripting.Execution.ScriptSaveHold.Register(context.Application.ControlledApplication));
        // An element version digest at each synchronize (the raw event carries the sync's status; see the store).
        this._subscriptions.Add(SyncDigestStore.Wire(documents, app.ControlledApplication, changes));
        Autodesk.Windows.ComponentManager.ItemExecuted += OnRibbonItemExecuted;

        HostRuntime.Initialize(
            revitTaskQueue,
            registry => {
                registry.RegisterModules(RevitSettingsRuntimeRegistration.StructuralModules);
                registry.RegisterRootBindings(RevitSettingsRuntimeRegistration.RootBindings);
                registry.RegisterModules(FamilyModelSettingsRegistration.StructuralModules);
                registry.RegisterRootBindings(FamilyModelSettingsRegistration.RootBindings);
            }
        );
        // The SDK HTTP/SSE bridge is the single native door: `pe-revit op run` and Pe.Host both enter here.
        this._sdkOperations = SdkOperations.Bind(context.Operations, revitTaskQueue);
        this.StartHostReadiness();

        const string ribbonTab = "PE TOOLS";
        ButtonRegistry.BuildRibbon(context, ribbonTab);
#if REVIT2025_OR_GREATER
        Toolbar = new ToolbarWebViews(app, ribbonTab);
        // Revit finishes building its keyboard shortcut registry after add-in startup.
        void SeedOneFindOnIdle(object? sender, Autodesk.Revit.UI.Events.IdlingEventArgs args) {
            app.Idling -= SeedOneFindOnIdle;
            this._cancelShortcutSeed = null;
            CmdOneFind.SeedDefaultShortcut(app.ControlledApplication.VersionNumber);
        }
        this._cancelShortcutSeed = () => app.Idling -= SeedOneFindOnIdle;
        app.Idling += SeedOneFindOnIdle;
#endif

        // The live reader of a fitting family's own loss coefficient (pressure-drop ledger, 2026-10-08). Revit hands
        // the server an element id with no document, so it resolves across the SDK tracker's open documents.
        try {
            Pe.Revit.Global.Lib.Mep.PeLossServer.Register();
        } catch (Exception ex) {
            Log.Error(ex, "Pe loss server registration failed; ducts.apply refuses pe-server writes until it registers");
        }

        ParameterLinksService.Instance.Initialize(app.ActiveAddInId, documents);
    }

    private void StartHostReadiness() {
        var runtime = ProductRuntimeLayout.Current;
        if (runtime.Lane == ProductLane.Installed) {
            // Installed host lifetime belongs to login/tray and explicit open, never respawned behind Quit.
            _ = Task.Run(() => {
                RevitReceipts.ReportHostVersion();
                RevitReceipts.FlushPending();
            });
            return;
        }

        var startup = new HostStartupReadiness(runtime, TsHostLauncher.DevStartupTimeout);
        this._devHostStartup = startup;
        HostEndpoint.DevHostStartup = startup;
        _ = Task.Run(() => {
            var launch = TsHostLauncher.EnsureRunning();
            if (launch.Success || launch.WatcherOwnsStartup) {
                startup.Succeed();
                Log.Information("Dev host startup ready: {Message}", launch.Message);
            } else {
                startup.Fail(launch.Message);
                Log.Warning("Could not start local dev host on startup: {Message}", launch.Message);
            }
            RevitReceipts.FlushPending();
        });
    }

    public void Shutdown() {
        // PayloadLifecycle also calls Shutdown on partial startup. Release the change source even
        // if unrelated UI teardown fails, and continue through independent raw handlers.
        foreach (var subscription in this._subscriptions) {
            try { subscription.Dispose(); }
            catch (Exception error) { Log.Warning(error, "Failed to release document subscription"); }
        }
        this._subscriptions.Clear();
        DocumentTrackerAccessor.Current = null;
#if REVIT2025_OR_GREATER
        this._cancelShortcutSeed?.Invoke();
        this._cancelShortcutSeed = null;
        Toolbar?.Dispose();
        Toolbar = null;
#endif
        AppDomain.CurrentDomain.UnhandledException -= OnUnhandledException;
        Autodesk.Windows.ComponentManager.ItemExecuted -= OnRibbonItemExecuted;
        RevitTabColorizer.Stop(); // unhook LayoutUpdated from Revit's docking manager (leaked handles are not fine)

        RevitReceipts.Stop();
        this._devHostStartup?.Fail("Revit shut down before the local dev host finished starting.");
        if (ReferenceEquals(HostEndpoint.DevHostStartup, this._devHostStartup))
            HostEndpoint.DevHostStartup = null;
        this._devHostStartup = null;

        ParameterLinksService.Instance.Shutdown();
        HostRuntime.Shutdown();
        this._sdkOperations?.Dispose();
        this._sdkOperations = null;
        var queue = _revitTaskQueue;
        _revitTaskQueue = null;
        queue?.Dispose();
        Log.CloseAndFlush();
    }

    /// <summary>
    ///     Ribbon buttons bind Revit straight to command classes (no runtime wrapper), so click
    ///     analytics hook the one UI-level seam: AdWindows item execution, filtered to our commands.
    /// </summary>
    private static void OnRibbonItemExecuted(object? sender,
        Autodesk.Internal.Windows.RibbonItemExecutedEventArgs e) {
        var id = e.Item?.Id;
        if (id == null || !id.Contains("Pe.App.Commands")) return;
        RevitReceipts.RibbonClick(id);
    }

    private static void CreateLogger() {
        const string outputTemplate = "{Timestamp:yyyy-MM-dd HH:mm:ss} [{Level:u3}] {Message:lj}{NewLine}{Exception}";
        var appLogFile = StorageClient.Default.Global().RevitAppLog();

        Log.Logger = new LoggerConfiguration()
            .WriteTo.Sink(new RevitAppLogSink(appLogFile, outputTemplate), LogEventLevel.Debug)
            .WriteTo.Sink(new DebugLogSink(outputTemplate), LogEventLevel.Debug)
            .WriteTo.Sink(new RevitReceiptExceptionSink(), LogEventLevel.Error)
            .MinimumLevel.Debug()
            .CreateLogger();

        AppDomain.CurrentDomain.UnhandledException += OnUnhandledException;
    }

    private static void OnUnhandledException(object sender, UnhandledExceptionEventArgs args) =>
        Log.Fatal(args.ExceptionObject as Exception, "Domain unhandled exception");
}

internal sealed class RevitAppLogSink(ManagedLogFile logFile, string outputTemplate) : ILogEventSink {
    private readonly MessageTemplateTextFormatter _formatter = new(outputTemplate);
    private readonly ManagedLogFile _logFile = logFile;

    public void Emit(LogEvent logEvent) {
        using var writer = new StringWriter();
        this._formatter.Format(logEvent, writer);
        this._logFile.Append(writer.ToString());
    }
}

internal sealed class DebugLogSink(string outputTemplate) : ILogEventSink {
    private readonly MessageTemplateTextFormatter _formatter = new(outputTemplate);

    public void Emit(LogEvent logEvent) {
        using var writer = new StringWriter();
        this._formatter.Format(logEvent, writer);
        System.Diagnostics.Debug.Write(writer.ToString());
    }
}
