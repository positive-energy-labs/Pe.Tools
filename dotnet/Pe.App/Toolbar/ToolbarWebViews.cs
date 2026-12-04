using Autodesk.Revit.UI;
using Autodesk.Revit.UI.Events;
using Autodesk.Windows;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.App.Host;
using Pe.Revit.Global.Services.Host;
using Pe.Shared.Product;
using Serilog;
using System.IO;
using System.Net.Http;
using System.Text;
using System.Windows;
using System.Windows.Threading;

namespace Pe.App.Toolbar;

internal sealed class ToolbarWebViews : IDisposable {
    private readonly UIControlledApplication _application;
    private readonly string _tabName;
    private readonly Lazy<Task<CoreWebView2Environment>> _environment;
    private readonly Dictionary<HomeTier, RibbonStripHost> _strips;
    private readonly ToolbarContent _content;
    private UIApplication? _app;
    private RibbonControl? _ribbon;
    private CancellationTokenSource? _focus;
    private int _bridgeGeneration;
    private bool _disposed;

    internal ToolbarWebViews(UIControlledApplication application, string tabName) {
        this._application = application;
        this._tabName = tabName;
        var cache = ProductRuntimeLayout.Current.Cache.ResolveModuleCachePath("toolbar");
        var profile = Path.Combine(cache, "WebView2", application.ControlledApplication.VersionNumber);
        this._environment = new(() => CoreWebView2Environment.CreateAsync(userDataFolder: profile));
        this.Focus = new();
        this.Pane = new(this);
        this._strips = new() {
            [HomeTier.Firm] = new(this, "Firm", "firm"),
            [HomeTier.Project] = new(this, "Project", "project"),
            [HomeTier.User] = new(this, "Mine", "user")
        };
        this._content = new(this);

        application.RegisterDockablePane(WebViewPaneHost.PaneId, "PE Tools", this.Pane);
        application.Idling += this.AttachStrips;
        application.Idling += this.ObserveDrawingFocus;
        application.ThemeChanged += this.OnThemeChanged;
    }

    internal nint MainWindowHandle { get; private set; }
    internal WebViewPaneHost Pane { get; }
    internal StripPageFocus Focus { get; }
    internal Dispatcher Dispatcher { get; } = Dispatcher.CurrentDispatcher;
    internal RibbonStripHost Strip(HomeTier tier) => this._strips[tier];
    internal bool IsContentTarget(CapabilityTarget target) => this._content.IsTarget(target);
    internal (UIApplication App, CapabilityTarget Target)? Opening =>
        this._app is { } app && this._content.Target is { Session: not null } target ? (app, target) : null;

    internal CancellationToken BeginFocus() {
        this.CancelFocus();
        this._focus = new();
        return this._focus.Token;
    }

    private void CancelFocus() {
        this._focus?.Cancel();
        this._focus?.Dispose();
        this._focus = null;
    }

    internal Task<CoreWebView2Environment> GetEnvironmentAsync() {
        this.Dispatcher.VerifyAccess();
        ObjectDisposedException.ThrowIf(this._disposed, this);
        return this._environment.Value;
    }

    // Revit's UI theme (not Windows') as the scheme every Pe WebView prefers, so a Page that follows prefers-color-scheme
    // copies Revit, strip and pane alike.
    internal static CoreWebView2PreferredColorScheme RevitColorScheme =>
        UIThemeManager.CurrentTheme == UITheme.Dark
            ? CoreWebView2PreferredColorScheme.Dark
            : CoreWebView2PreferredColorScheme.Light;

    private void OnThemeChanged(object? sender, ThemeChangedEventArgs args) {
        if (args.ThemeChangedType != ThemeType.UITheme) return;
        foreach (var view in this._strips.Values.Select(strip => strip.Page).Append(this.Pane.Page))
            view?.FollowRevitTheme();
        // Revit swaps its ribbon brushes after this event; read them once that settles.
        _ = this.Dispatcher.BeginInvoke(DispatcherPriority.ContextIdle, () => {
            foreach (var strip in this._strips.Values) strip.ApplyTheme();
        });
    }

    private void AttachStrips(object? sender, IdlingEventArgs args) {
        if (ComponentManager.Ribbon is not { } ribbon) return;
        ribbon.Dispatcher.VerifyAccess();
        this._application.Idling -= this.AttachStrips;
        var tab = ribbon.Tabs.FirstOrDefault(tab => tab.Title == this._tabName);
        if (tab is null) {
            Log.Error("Could not attach toolbar panels to Revit ribbon tab {Tab}", this._tabName);
            return;
        }
        ribbon.Resources.Add(new DataTemplateKey(typeof(RibbonStripHost)), RibbonStripPresenter.CreateTemplate(typeof(RibbonStripHost)));
        this._ribbon = ribbon;
        foreach (var strip in this._strips.Values) strip.Attach(tab);
    }

    private void ObserveDrawingFocus(object? sender, IdlingEventArgs args) {
        if (sender is UIApplication app) {
            this._app = app;
            this.MainWindowHandle = app.MainWindowHandle;
            this.Focus.ObserveDrawingWindow(app);
            var target = CapabilityTarget.Capture(app);
            var generation = HostRuntime.ConnectionGeneration;
            var renew = generation != this._bridgeGeneration;
            this._bridgeGeneration = generation;
            this._content.Observe(app, target, renew);
        }
    }

    public void Dispose() {
        if (this._disposed) return;
        this._disposed = true;
        this._application.Idling -= this.AttachStrips;
        this._application.Idling -= this.ObserveDrawingFocus;
        this._application.ThemeChanged -= this.OnThemeChanged;
        this.CancelFocus();
        this._content.Dispose();
        foreach (var strip in this._strips.Values) strip.Remove();
        this._ribbon?.Resources.Remove(new DataTemplateKey(typeof(RibbonStripHost)));
        this._ribbon = null;
        this.Pane.Dispose();
    }
}

// Shared controller setup. Setting WebView2.Source before initialization would start its default
// environment instead of using the one owned by ToolbarWebViews.
internal sealed class ToolbarPageView : WebView2 {
    private sealed record NativeView(Uri Host, string Credential, IReadOnlySet<string> Origins, string Session, int Generation);

    private const string NativeViewHeader = "X-Pe-Native-View";
    private readonly ToolbarWebViews _owner;
    private readonly string _surface;
    private readonly string? _tier;
    private Uri? _destination;
    private ulong? _navigationId;
    private NativeView? _view;
    private Task<NativeView>? _registering;
    private string? _registeringSession;
    private int _registeringGeneration;
    private bool _configured;
    private bool _ready;
    private bool _navigating;
    private bool _disposed;
    private bool _syncingPane;

    internal ToolbarPageView(ToolbarWebViews owner, string? tier = null) {
        this._owner = owner;
        this._tier = tier;
        this._surface = tier is null ? "revit-pane" : "revit-strip";
        this.Loaded += this.Initialize;
    }

    private bool IsStrip => this._tier is not null;
    internal ulong NavigationVersion { get; private set; }

    internal void Navigate(Uri destination) {
        this.Dispatcher.VerifyAccess();
        if (!destination.IsAbsoluteUri || destination.Scheme is not ("http" or "https"))
            throw new ArgumentException("Expected an absolute HTTP or HTTPS URL.", nameof(destination));
        if (this.IsStrip && !ToolbarPageNavigation.IsCanonicalPage(destination))
            throw new ArgumentException("Expected a canonical hosted Page URL.", nameof(destination));
        if (this.IsStrip && ToolbarPageNavigation.ShouldSkipNavigation(
                destination, this._destination, this._ready, this._navigating)) return;
        this._destination = destination;
        this.NavigateToDestination(destination);
    }

    internal bool IsCurrentPage(string? source) =>
        this._ready && Uri.TryCreate(source, UriKind.Absolute, out var uri) && this.MatchesCurrentPage(uri);

    private bool MatchesCurrentPage(Uri? source) =>
        ToolbarPageNavigation.MatchesHostedPage(source, this._destination) &&
        (!this.IsStrip || source?.Query == this._destination?.Query);

    internal event Action<bool>? NavigationSettled;
    // A navigation to a new document was accepted (a reload included), before that document can use this view.
    internal event Action? NavigationAccepted;

    internal bool IsReadyFor(Uri destination) =>
        this._ready && ToolbarPageNavigation.MatchesDestination(this.Source, destination);

    private async void OnPaneMessage(object? sender, CoreWebView2WebMessageReceivedEventArgs args) {
        try {
            if (this._view is not { } view || !this.IsCurrentPane(view, args.Source, this.NavigationVersion) ||
                JToken.Parse(args.WebMessageAsJson) is not JObject message) return;
            if ((string?)message["kind"] == "pe.focus-return") {
                this._owner.Focus.Restore(this.Handle);
                return;
            }
            if ((string?)message["kind"] != "pe.pane-presented" || message["presentation"] is not JObject presentation ||
                this._syncingPane) return;
            var navigation = this.NavigationVersion;
            presentation["navigation"] = $"{navigation}:{args.Source}";
            this._syncingPane = true;
            try {
                using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(3));
                using var request = CapabilityCatalogClient.Request(HttpMethod.Post, new(view.Host, "/pe/native-view?pane"),
                    new(view.Session, null, null));
                request.Headers.Add(NativeViewHeader, view.Credential);
                request.Content = new StringContent(presentation.ToString(Formatting.None), Encoding.UTF8, "application/json");
                var answer = await CapabilityCatalogClient.SendAsync(request, timeout.Token);
                if (answer["intent"] is JObject intent && this.IsCurrentPane(view, args.Source, navigation))
                    this.CoreWebView2.PostWebMessageAsJson(new JObject {
                        ["kind"] = "pe.pane-press", ["intent"] = intent
                    }.ToString(Formatting.None));
            } finally { this._syncingPane = false; }
        } catch (Exception error) {
            Log.Debug(error, "Could not exchange the registered Revit pane presentation");
        }
    }

    private bool IsCurrentPane(NativeView view, string source, ulong navigation) =>
        !this._disposed && this._ready && this.IsVisible && this.IsEnabled &&
        this._view == view && view.Generation == HostRuntime.ConnectionGeneration &&
        this.NavigationVersion == navigation && this.CoreWebView2?.Source == source &&
        Uri.TryCreate(source, UriKind.Absolute, out var uri) &&
        view.Origins.Contains(uri.GetLeftPart(UriPartial.Authority));

    private async void NavigateToDestination(Uri destination) {
        this.NavigationVersion++;
        var version = this.NavigationVersion;
        this._navigationId = null;
        this._ready = false;
        this._navigating = true;
        this.IsEnabled = false;
        this.NavigationAccepted?.Invoke();
        try {
            if (!this._configured) return;
            if (this._owner.Opening?.Target is not { Session: { } session } target)
                throw new InvalidOperationException("No Revit session is connected.");
            var generation = HostRuntime.ConnectionGeneration;
            if (this._view is not { } view || view.Session != session || view.Generation != generation) {
                if (this._registering is null || this._registeringSession != session ||
                    this._registeringGeneration != generation) {
                    this._registeringSession = session;
                    this._registeringGeneration = generation;
                    this._registering = this.RegisterAsync(target, session, generation);
                }
                view = await this._registering;
            }
            if (this._disposed || version != this.NavigationVersion ||
                (this.IsStrip && !this._owner.IsContentTarget(target)) || generation != HostRuntime.ConnectionGeneration) return;
            if (!this.IsStrip && !view.Origins.Contains(destination.GetLeftPart(UriPartial.Authority))) {
                destination = new(view.Host, destination.PathAndQuery + destination.Fragment);
                this._destination = destination;
            }
            if (!view.Origins.Contains(destination.GetLeftPart(UriPartial.Authority)))
                throw new InvalidOperationException("The destination is outside this Revit view's Host origins.");
            this.CoreWebView2.Navigate(destination.AbsoluteUri);
        } catch (Exception error) {
            if (this._disposed || version != this.NavigationVersion) return;
            if (this._registering?.IsFaulted == true || this._registering?.IsCanceled == true)
                this._registering = null;
            this._navigating = false;
            this.NavigationSettled?.Invoke(false);
            Log.Warning(error, "Could not navigate the Revit toolbar WebView to {Destination}", destination);
        }
    }

    private async Task<NativeView> RegisterAsync(CapabilityTarget target, string session, int generation) {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var host = await CapabilityCatalogClient.ResolveHostAsync(timeout.Token);
        using var request = CapabilityCatalogClient.Request(HttpMethod.Post, new(host, "/pe/native-view"), target);
        request.Content = new StringContent(JsonConvert.SerializeObject(new { surface = this._surface, session }),
            Encoding.UTF8, "application/json");
        var answer = await CapabilityCatalogClient.SendAsync(request, timeout.Token);
        var view = new NativeView(host, (string?)answer["credential"] ?? throw new InvalidDataException("Missing view credential."),
            answer["origins"]!.Values<string>().OfType<string>().ToHashSet(StringComparer.OrdinalIgnoreCase),
            session, generation);
        if (this._disposed || this._registeringSession != session || this._registeringGeneration != generation)
            this.Retire(view);
        else {
            this.Retire(this._view);
            this._view = view;
        }
        return view;
    }

    private async void Retire(NativeView? view) {
        if (view is null) return;
        try {
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
            using var request = CapabilityCatalogClient.Request(HttpMethod.Delete, new(view.Host, "/pe/native-view"),
                new(view.Session, null, null));
            request.Headers.Add(NativeViewHeader, view.Credential);
            await CapabilityCatalogClient.SendAsync(request, timeout.Token);
        } catch (Exception error) {
            Log.Debug(error, "Could not retire a Revit view's Host registration");
        }
    }

    private async void Initialize(object sender, RoutedEventArgs args) {
        this.Loaded -= this.Initialize;
        try {
            // Let the visual acquire its HWND before starting the WPF WebView2 controller.
            await Dispatcher.Yield(DispatcherPriority.Loaded);
            if (this._disposed) return;
            var environment = await this._owner.GetEnvironmentAsync();
            if (this._disposed) return;
            await this.EnsureCoreWebView2Async(environment);
            if (this._disposed) return;
            var core = this.CoreWebView2;
            this.FollowRevitTheme();
            if (!this.IsStrip) {
                core.WebMessageReceived += this.OnPaneMessage;
            }
#if REVIT2026_OR_GREATER
            core.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All,
                CoreWebView2WebResourceRequestSourceKinds.Document);
#else
            core.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All);
#endif
            core.WebResourceRequested += this.Stamp;
            core.NavigationStarting += this.OnNavigationStarting;
            core.NavigationCompleted += this.OnNavigationCompleted;
            this._configured = true;
            if (this._destination is { } destination) this.NavigateToDestination(destination);
        } catch (Exception error) {
            this._navigating = false;
            this.NavigationSettled?.Invoke(false);
            if (!this._disposed) Log.Error(error, "Could not initialize the Revit toolbar WebView");
        }
    }

    private void Stamp(object? sender, CoreWebView2WebResourceRequestedEventArgs args) {
        if (this._view is not { } view || view.Generation != HostRuntime.ConnectionGeneration ||
            args.Request.Method != "GET" ||
            !Uri.TryCreate(args.Request.Uri, UriKind.Absolute, out var uri) ||
            !view.Origins.Contains(uri.GetLeftPart(UriPartial.Authority))) return;
        var headers = args.Request.Headers;
        if (headers.Contains("Origin") && headers.GetHeader("Origin") == "null") return;
        if (this.IsStrip
            ? args.ResourceContext == CoreWebView2WebResourceContext.Document && this.MatchesCurrentPage(uri)
            : uri.AbsolutePath == "/pe/native-view" ||
                args.ResourceContext == CoreWebView2WebResourceContext.Document && ToolbarPageNavigation.IsCanonicalPage(uri))
            headers.SetHeader(NativeViewHeader, view.Credential);
    }

    // Each live view sets its own profile's scheme; no profile handle outlives its view.
    internal void FollowRevitTheme() {
        try {
            if (!this._disposed && this.CoreWebView2 is { } core)
                core.Profile.PreferredColorScheme = ToolbarWebViews.RevitColorScheme;
        } catch (Exception error) {
            Log.Debug(error, "Could not apply Revit's theme to a toolbar WebView");
        }
    }

    private void OnNavigationStarting(object? sender, CoreWebView2NavigationStartingEventArgs args) {
        Uri.TryCreate(args.Uri, UriKind.Absolute, out var source);
        if (source is null ||
            this._view?.Origins.Contains(source.GetLeftPart(UriPartial.Authority)) != true ||
            this.IsStrip && !this.MatchesCurrentPage(source)) {
            args.Cancel = true;
            return;
        }
        this.NavigationVersion++;
        this._navigationId = args.NavigationId;
        this._ready = false;
        this._navigating = true;
        this.NavigationAccepted?.Invoke();
    }

    private void OnNavigationCompleted(object? sender, CoreWebView2NavigationCompletedEventArgs args) {
        if (args.NavigationId != this._navigationId) return;
        this._navigationId = null;
        this._navigating = false;
        this._ready = args.IsSuccess && args.HttpStatusCode < 400 &&
            (!this.IsStrip || this.MatchesCurrentPage(this.Source));
        this.IsEnabled = this._ready;
        this.NavigationSettled?.Invoke(this._ready);
    }

    protected override void Dispose(bool disposing) {
        // WPF disposes every HwndHost again when Revit's dispatcher shuts down, from a handler list captured before
        // this view was released; CoreWebView2 throws once the base is disposed, and that throw crashed Revit on close.
        if (this._disposed) return;
        this._disposed = true;
        this._ready = false;
        this._navigating = false;
        this.Loaded -= this.Initialize;
        this.Retire(this._view);
        this._view = null;
        if (this.CoreWebView2 is { } core) {
            core.WebMessageReceived -= this.OnPaneMessage;
            core.WebResourceRequested -= this.Stamp;
            core.NavigationStarting -= this.OnNavigationStarting;
            core.NavigationCompleted -= this.OnNavigationCompleted;
        }
        base.Dispose(disposing);
    }
}
