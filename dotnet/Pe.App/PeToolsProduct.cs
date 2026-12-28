using Autodesk.Revit.DB;
using Autodesk.Revit.UI;
using Pe.App.Analytics;
using Pe.App.Commands.PeTools;
using Pe.App.Host;
using Pe.App.Shell;
using Pe.App.Toolbar;
using Pe.Revit.Public.Identity;
using Pe.Revit.Public.Operations;
using Pe.Revit.Public.Ui;
using Pe.Revit.Public.Wire;
using Pe.Shared.HostContracts.Transport;
using Pe.Shared.Product;
using Pe.Shared.StorageRuntime;
using Serilog;
using Serilog.Core;
using Serilog.Events;
using Serilog.Formatting.Display;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;

namespace Pe.App;

[PeRevitProduct(ProductId = "Pe.Tools", ProductSlug = "PeTools")]
public sealed class PeToolsProduct : IPeProduct {
    private static readonly Guid ParameterLinksUpdaterGuid = new("c5faec49-1498-4cec-95b8-c4eba02b20ff");
    private static readonly ProductId Id = new("Pe.Tools", "PeTools", "Pe.Tools");
    private static readonly string Version = typeof(PeToolsProduct).Assembly
        .GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion ?? "1.0.0";

    private Action? _stopOpenTelemetry;
    private IDisposable? _keyEpochWiring;
    private RevitActivityObserver? _observations;
    private HostStartupReadiness? _devHostStartup;
#if !NET8_0_OR_GREATER
    private IPeShellGeneration? _net48Generation;
#endif
#if REVIT2025_OR_GREATER
    internal static ToolbarWebViews? Toolbar { get; private set; }
    private Action? _cancelShortcutSeed;
#endif

    public ProductId ProductId => Id;
    public string ProductVersion => Version;

    public PeProductMetadata Metadata { get; } = new(
        Id,
        Version,
        "2.0.0",
        typeof(PeToolsProduct).Assembly.GetName().Name ?? "Pe.App",
        "Pe.App.PeToolsRevitApplication",
        Array.Empty<string>());

    public void RegisterDbOperations(PeOperationCatalog catalog) { }

    public void RegisterOperations(PeOperationCatalog catalog) { }

    public void OnStartup(PeProductStartupContext context) {
        try {
            TsHostLauncher.Capture(context);
        } catch (Exception error) {
            File.WriteAllText(Path.Combine(Path.GetTempPath(), "Pe.Tools-startup-fault.txt"),
                $"{DateTime.UtcNow:o} Pe.Tools could not establish its runtime owner (lane '{context.Lane}').\r\n{error}\r\n");
            throw;
        }

        PeAppShell.CurrentHost = context.Host;
        PeAppShell.BuildStamp = context.BuildStamp;
        PeAppShell.ActiveAddInId = context.Application.ActiveAddInId;
        PeAppShell.ConnectedSessionId = ResolveSessionId(context.Metadata.ProductId.Slug);
        PeAppShell.EnsureHostRunningSlot.Bind(() => {
            var r = TsHostLauncher.EnsureRunning();
            return new HostLaunchSummary(r.Success, r.AlreadyRunning, r.StartedProcess, r.Message, r.WatcherOwnsStartup);
        });
        PeAppShell.LaunchBrowserRouteSlot.Bind(route => PeToolsBrowser.TryLaunchRoute(route));

        CreateLogger();
        PeAppShell.ReceiptExceptionSlot.Bind(RevitReceipts.Fault);
        RevitReceipts.Start(context.BuildStamp);

        var app = context.Application;
        var documents = context.Documents;
        this._keyEpochWiring = PeAppShell.WireDocumentKeyEpochs(documents);
        this._observations = new RevitActivityObserver(documents, context.BuildStamp);

        RevitReceipts.Boot(app.ControlledApplication.VersionNumber);
        this._stopOpenTelemetry = RevitReceipts.ObserveOpens(app, documents);
        Autodesk.Windows.ComponentManager.ItemExecuted += OnRibbonItemExecuted;

        const string ribbonTab = "PE TOOLS";
        ButtonRegistry.BuildRibbon(app, ribbonTab);
#if REVIT2025_OR_GREATER
        Toolbar = new ToolbarWebViews(app, ribbonTab);
        PeAppShell.ClearToolbarFocusSlot.Bind(() => Toolbar?.Focus.ClearDrawingWindow());
        void SeedOneFindOnIdle(object? sender, Autodesk.Revit.UI.Events.IdlingEventArgs args) {
            app.Idling -= SeedOneFindOnIdle;
            this._cancelShortcutSeed = null;
            CmdOneFind.SeedDefaultShortcut(app.ControlledApplication.VersionNumber);
        }
        this._cancelShortcutSeed = () => app.Idling -= SeedOneFindOnIdle;
        app.Idling += SeedOneFindOnIdle;
#endif

        try {
            PeLossServerShellForwarder.Register();
        } catch (Exception ex) {
            Log.Error(ex, "Pe loss server registration failed; ducts.apply refuses pe-server writes until it registers");
        }

        var updaterForwarder = new PeShellUpdaterForwarder(
            new UpdaterId(app.ActiveAddInId, ParameterLinksUpdaterGuid),
            ChangePriority.MEPSystems,
            "Pe.Tools Parameter Links",
            "Keeps configured Revit parameters synchronized.");
        PeAppShell.ParameterLinksUpdater = updaterForwarder;
        try {
            if (!UpdaterRegistry.IsUpdaterRegistered(updaterForwarder.GetUpdaterId()))
                UpdaterRegistry.RegisterUpdater(updaterForwarder, true);
        } catch (Exception ex) {
            Log.Error(ex, "Parameter Links shell updater registration failed");
        }

        LoadInitialGeneration(context);
        this.StartHostReadiness();
    }

    private void LoadInitialGeneration(PeProductStartupContext context) {
        var host = context.Host ?? throw new InvalidOperationException("PeProductHost is required during startup.");
#if NET8_0_OR_GREATER
        var asmDir = context.AssemblyDirectory ?? Path.GetDirectoryName(typeof(PeToolsProduct).Assembly.Location) ?? AppContext.BaseDirectory;
        var generationDir = Path.Combine(asmDir, "generation");
        EnsureDefaultSharedAssembliesLoaded(asmDir);
        var genDllPath = Path.Combine(generationDir, "Pe.App.Generation.dll");
        var result = host.GenerationManager!
            .ReloadAsync(new GenerationReloadInput(genDllPath, Revision: "initial"), host)
            .GetAwaiter()
            .GetResult();
        if (!result.Ok)
            throw new InvalidOperationException($"Initial collectible generation load failed ({result.Status}): {result.Diagnostic}");
#else
        var gen = new Pe.App.Generation.PeAppGeneration();
        this._net48Generation = gen;
        using var tx = host.Catalog.BeginScopeTransaction(GenerationReloadManager.GenerationCatalogScope);
        gen.Initialize(host);
        tx.Commit();
#endif
    }

#if NET8_0_OR_GREATER
    private static void EnsureDefaultSharedAssembliesLoaded(string shellDir) {
        if (!Directory.Exists(shellDir)) return;
        var loaded = new HashSet<string>(
            System.Runtime.Loader.AssemblyLoadContext.Default.Assemblies
                .Where(static a => !a.IsDynamic && a.GetName().Name is { Length: > 0 })
                .Select(static a => a.GetName().Name!),
            StringComparer.OrdinalIgnoreCase);

        foreach (var dll in Directory.EnumerateFiles(shellDir, "*.dll", SearchOption.TopDirectoryOnly)) {
            var name = Path.GetFileNameWithoutExtension(dll);
            if (string.IsNullOrWhiteSpace(name) || loaded.Contains(name)) continue;
            if (IsCollectibleGenerationAssembly(name) || IsLazyHostAssembly(name)) continue;
            try {
                _ = System.Runtime.Loader.AssemblyLoadContext.Default.LoadFromAssemblyPath(dll);
                _ = loaded.Add(name);
            } catch {
            }
        }
    }

    private static bool IsLazyHostAssembly(string simpleName) =>
        string.Equals(simpleName, "Pe.App", StringComparison.OrdinalIgnoreCase)
        || string.Equals(simpleName, "Pe.Revit.WebView", StringComparison.OrdinalIgnoreCase)
        || simpleName.StartsWith("PeSdk.", StringComparison.OrdinalIgnoreCase)
        || simpleName.StartsWith("Microsoft.", StringComparison.OrdinalIgnoreCase)
        || simpleName.StartsWith("System.", StringComparison.OrdinalIgnoreCase)
        || simpleName.StartsWith("RevitAPI", StringComparison.OrdinalIgnoreCase)
        || simpleName.StartsWith("UIFramework", StringComparison.OrdinalIgnoreCase);

    private static bool IsCollectibleGenerationAssembly(string simpleName) =>
        string.Equals(simpleName, "Pe.App.Generation", StringComparison.OrdinalIgnoreCase)
        || string.Equals(simpleName, "Pe.Revit", StringComparison.OrdinalIgnoreCase)
        || (simpleName.StartsWith("Pe.Revit.", StringComparison.OrdinalIgnoreCase)
            && !string.Equals(simpleName, "Pe.Revit.ServiceClient", StringComparison.OrdinalIgnoreCase)
            && !string.Equals(simpleName, "Pe.Revit.WebView", StringComparison.OrdinalIgnoreCase))
        || string.Equals(simpleName, "Pe.Space", StringComparison.OrdinalIgnoreCase);
#endif

    private void StartHostReadiness() {
        var runtime = ProductRuntimeLayout.Current;
        if (runtime.Lane == ProductLane.Installed) {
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

    public void OnShutdown(UIControlledApplication application) {
#if !NET8_0_OR_GREATER
        try { this._net48Generation?.Dispose(); }
        catch { }
        this._net48Generation = null;
#endif
#if REVIT2025_OR_GREATER
        this._cancelShortcutSeed?.Invoke();
        this._cancelShortcutSeed = null;
        PeAppShell.ClearToolbarFocusSlot.Clear();
        Toolbar?.Dispose();
        Toolbar = null;
#endif
        AppDomain.CurrentDomain.UnhandledException -= OnUnhandledException;
        Autodesk.Windows.ComponentManager.ItemExecuted -= OnRibbonItemExecuted;

        if (PeAppShell.ParameterLinksUpdater is { } updater) {
            updater.Clear();
            try {
                if (UpdaterRegistry.IsUpdaterRegistered(updater.GetUpdaterId()))
                    UpdaterRegistry.UnregisterUpdater(updater.GetUpdaterId());
            } catch (Exception ex) {
                Log.Warning(ex, "Parameter Links: shell updater unregister failed");
            }
            PeAppShell.ParameterLinksUpdater = null;
        }

        this._observations?.Dispose();
        this._observations = null;
        this._keyEpochWiring?.Dispose();
        this._keyEpochWiring = null;
        PeAppShell.ClearDocumentKeyEpochs();
        this._stopOpenTelemetry?.Invoke();
        this._stopOpenTelemetry = null;
        RevitReceipts.Stop();
        PeAppShell.ReceiptExceptionSlot.Clear();
        PeAppShell.EnsureHostRunningSlot.Clear();
        PeAppShell.LaunchBrowserRouteSlot.Clear();
        this._devHostStartup?.Fail("Revit shut down before the local dev host finished starting.");
        if (ReferenceEquals(HostEndpoint.DevHostStartup, this._devHostStartup))
            HostEndpoint.DevHostStartup = null;
        this._devHostStartup = null;
        PeAppShell.CurrentHost = null;
        PeAppShell.ConnectedSessionId = null;
        Log.CloseAndFlush();
    }

    private static void OnRibbonItemExecuted(
        object? sender,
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
            .WriteTo.Sink(new ShellReceiptExceptionSink(), LogEventLevel.Error)
            .MinimumLevel.Debug()
            .CreateLogger();

        AppDomain.CurrentDomain.UnhandledException += OnUnhandledException;
    }

    private static void OnUnhandledException(object sender, UnhandledExceptionEventArgs args) =>
        Log.Fatal(args.ExceptionObject as Exception, "Domain unhandled exception");

    private static string? ResolveSessionId(string? productSlug) =>
        TryReadLaunchId(productSlug) ?? BuildUserOwnedLaunchId(productSlug) ?? ComputeProcessSessionId();

    private static string? TryReadLaunchId(string? productSlug) {
        try {
            var intentDir = Environment.GetEnvironmentVariable("PE_REVIT_INTENT_DIR");
            if (string.IsNullOrWhiteSpace(intentDir) || !Directory.Exists(intentDir)) return null;
            var preferred = !string.IsNullOrWhiteSpace(productSlug)
                ? Path.Combine(intentDir, $"{productSlug}.intent.json")
                : null;
            var path = preferred is not null && File.Exists(preferred)
                ? preferred
                : Directory.EnumerateFiles(intentDir, "*.intent.json", SearchOption.TopDirectoryOnly).FirstOrDefault();
            if (path is null) return null;
            var token = Newtonsoft.Json.Linq.JObject.Parse(File.ReadAllText(path))
                .GetValue("launchId", StringComparison.OrdinalIgnoreCase);
            return token is Newtonsoft.Json.Linq.JValue { Value: string launchId } && !string.IsNullOrWhiteSpace(launchId)
                ? launchId.Trim()
                : null;
        } catch {
            return null;
        }
    }

    private static string? BuildUserOwnedLaunchId(string? productSlug) {
        if (string.IsNullOrWhiteSpace(productSlug)) return null;
        try {
            using var process = Process.GetCurrentProcess();
            var startTicks = process.StartTime.ToUniversalTime().Ticks;
            return startTicks > 0 ? $"user-{productSlug}-{process.Id}-{startTicks}" : null;
        } catch {
            return null;
        }
    }

    private static string? ComputeProcessSessionId() {
        try {
            using var process = Process.GetCurrentProcess();
            var startMs = new DateTimeOffset(process.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds();
            if (startMs <= 0) return null;
            var bytes = Encoding.UTF8.GetBytes($"{process.Id}:{startMs}");
            using var sha = SHA256.Create();
            var digest = sha.ComputeHash(bytes);
            var sb = new StringBuilder("session-", 24);
            for (var i = 0; i < 8; i++)
                _ = sb.Append(digest[i].ToString("x2"));
            return sb.ToString();
        } catch {
            return null;
        }
    }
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
