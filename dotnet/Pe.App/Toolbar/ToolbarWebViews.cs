using Autodesk.Revit.UI;
using Autodesk.Revit.UI.Events;
using Autodesk.Windows;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.App.Host;
using Pe.Shared.Product;
using Serilog;
using System.IO;
using System.Net.Http;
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
    private CancellationTokenSource? _focus;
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
        foreach (var strip in this._strips.Values) strip.Attach(tab);
    }

    private void ObserveDrawingFocus(object? sender, IdlingEventArgs args) {
        if (sender is UIApplication app) {
            this._app = app;
            this.Focus.ObserveDrawingWindow(app);
            this._content.Observe(app);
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
        this.Pane.Dispose();
    }
}

// Shared controller setup. Setting WebView2.Source before initialization would start its default
// environment instead of using the one owned by ToolbarWebViews.
internal sealed class ToolbarPageView : WebView2 {
    private sealed record PaneFrame(Uri Source, string Proof, ulong Version, CapabilityTarget Target);

    private const string NativeViewHeader = "X-Pe-Native-View";
    private readonly ToolbarWebViews _owner;
    private readonly string _surface;
    private readonly string? _tier;
    private Uri? _destination;
    private Uri? _navigationStart;
    private ulong? _navigationId;
    private PaneFrame? _paneFrame;
    private bool _configured;
    private bool _ready;
    private bool _navigating;
    private bool _redirected;
    private bool _disposed;

    internal ToolbarPageView(ToolbarWebViews owner, string? tier = null) {
        this._owner = owner;
        this._tier = tier;
        this._surface = tier is null ? "revit-pane" : "revit-strip";
        this.Loaded += this.Initialize;
    }

    private bool IsStrip => this._tier is not null;
    internal ulong NavigationVersion { get; private set; }

    internal void Navigate(Uri destination, bool reloadPage = false) {
        this.Dispatcher.VerifyAccess();
        if (!destination.IsAbsoluteUri || destination.Scheme is not ("http" or "https"))
            throw new ArgumentException("Expected an absolute HTTP or HTTPS URL.", nameof(destination));
        if (this.IsStrip && !ToolbarPageNavigation.IsCanonicalPage(destination))
            throw new ArgumentException("Expected a canonical hosted Page URL.", nameof(destination));
        if (this.IsStrip
            ? ToolbarPageNavigation.ShouldSkipNavigation(destination, this._destination, this._ready, this._navigating)
            : (!reloadPage && this.IsReadyFor(destination)) ||
              (this._navigating && ToolbarPageNavigation.MatchesPane(this._navigationStart, destination, null))) return;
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

    // Same-document SPA moves change Core.Source without settling another navigation.
    internal bool IsReadyFor(Uri destination) =>
        this._ready && (this.IsStrip ? ToolbarPageNavigation.MatchesDestination(this.Source, destination) :
            Uri.TryCreate(this.CoreWebView2?.Source, UriKind.Absolute, out var current) &&
            ToolbarPageNavigation.MatchesPane(current, destination, this._redirected ? this._navigationStart : null));

    internal async Task<bool> HasMountedPage(string? claimedProof = null) {
        if (this._disposed || this._paneFrame is not { } frame ||
            (claimedProof is not null && claimedProof != frame.Proof) ||
            this.CoreWebView2 is not { } core ||
            !Uri.TryCreate(core.Source, UriKind.Absolute, out var shell) ||
            !ToolbarPageNavigation.MatchesPaneFrame(shell, frame.Source)) return false;
        var result = await core.ExecuteScriptAsync("""
            (() => {
                const frames = document.querySelectorAll('iframe[data-page-viewer]');
                if (frames.length !== 1) return null;
                const frame = frames[0], page = frame.contentDocument;
                if (frame.closest('[hidden], [inert]') || !frame.checkVisibility({ visibilityProperty: true }) ||
                    page?.readyState !== 'complete' ||
                    frame.src.split('#')[0] !== page.URL.split('#')[0]) return null;
                const meta = page.querySelector('meta[name="pe-native-view"][data-surface="revit-pane"]');
                return meta && { source: page.URL, proof: meta.content };
            })()
            """);
        return !this._disposed && this._paneFrame == frame && core.Source == shell.OriginalString &&
            this._owner.IsContentTarget(frame.Target) &&
            ToolbarPageNavigation.IsMountedPaneFrame(frame.Source, frame.Proof, frame.Version,
                this.NavigationVersion, JToken.Parse(result) as JObject);
    }

    private async void OnPaneMessage(object? sender, CoreWebView2WebMessageReceivedEventArgs args) {
        try {
            if (!this.IsVisible || this.CoreWebView2 is not { } core || core.Source != args.Source ||
                JToken.Parse(args.WebMessageAsJson) is not JObject message ||
                (string?)message["kind"] is not ("pe.focus-return" or "pe.pane-frame") ||
                (string?)message["proof"] is not { Length: > 0 } proof ||
                !await this.HasMountedPage(proof) || !this.IsVisible || core.Source != args.Source) return;
            if ((string?)message["kind"] == "pe.focus-return")
                this._owner.Focus.Restore(this.Handle);
            else
                core.PostWebMessageAsJson(JsonConvert.SerializeObject(new { kind = "pe.pane-frame", proof }));
        } catch (Exception error) {
            Log.Debug(error, "Could not verify the Revit pane frame");
        }
    }

    private void NavigateToDestination(Uri destination) {
        this.NavigationVersion++;
        this._navigationId = null;
        this._navigationStart = destination;
        this._redirected = false;
        this._ready = false;
        this._navigating = true;
        this.NavigationAccepted?.Invoke();
        try {
            if (!this._configured) return;
            this.CoreWebView2.Navigate(destination.AbsoluteUri);
        } catch {
            this._navigating = false;
            this.NavigationSettled?.Invoke(false);
            throw;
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
                core.SourceChanged += this.OnPaneSourceChanged;
                core.WebMessageReceived += this.OnPaneMessage;
            }
            core.AddWebResourceRequestedFilter("*/pages/*", CoreWebView2WebResourceContext.Document);
            core.WebResourceRequested += this.BootstrapPage;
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

    private void OnPaneSourceChanged(object? sender, CoreWebView2SourceChangedEventArgs args) {
        if (args.IsNewDocument) return;
        this.NavigationVersion++;
        this._paneFrame = null;
    }

    private async void BootstrapPage(object? sender, CoreWebView2WebResourceRequestedEventArgs args) {
        if (sender is not CoreWebView2 core || this._destination is not { } destination ||
            args.Request.Method != "GET" ||
            !Uri.TryCreate(args.Request.Uri, UriKind.Absolute, out var source) ||
            !ToolbarPageNavigation.IsCanonicalPage(source) ||
            (this.IsStrip ? !this.MatchesCurrentPage(source) :
                !args.Request.Headers.Contains("Sec-Fetch-Dest") ||
                args.Request.Headers.GetHeader("Sec-Fetch-Dest") != "iframe" ||
                !Uri.TryCreate(core.Source, UriKind.Absolute, out var shell) ||
                !ToolbarPageNavigation.MatchesPaneFrame(shell, source) ||
                !ToolbarPageNavigation.MatchesPane(shell, new(destination, source.PathAndQuery),
                    this._redirected ? this._navigationStart : null))) return;
        using var deferral = args.GetDeferral();
        var version = this.NavigationVersion;
        try {
            var target = this._owner.Opening?.Target ?? throw new InvalidOperationException("No Revit opening.");
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(8));
            using var request = CapabilityCatalogClient.Request(HttpMethod.Get, new(destination, source.PathAndQuery), target);
            var claim = new JObject {
                ["surface"] = this._surface, ["origin"] = source.GetLeftPart(UriPartial.Authority)
            };
            if (this._tier is not null) claim["tier"] = this._tier;
            request.Headers.Add(NativeViewHeader, claim.ToString(Formatting.None));
            if (target.Fence is { } fence)
                request.Headers.Add("x-pe-document-fence", Uri.EscapeDataString(
                    JsonConvert.SerializeObject(new { incarnationId = fence.IncarnationId, openId = fence.OpenId, keyEpoch = fence.KeyEpoch })));
            var answer = await CapabilityCatalogClient.SendAsync(request, timeout.Token);
            if (!this._disposed && this.NavigationVersion == version && this._owner.IsContentTarget(target) &&
                (string?)answer["proof"] is { Length: > 0 } proof) {
                args.Request.Headers.SetHeader(NativeViewHeader, proof);
                if (!this.IsStrip) this._paneFrame = new(source, proof, version, target);
                return;
            }
        } catch (Exception error) {
            Log.Debug(error, "Could not admit the Revit Page");
        }
        if (!this._disposed)
            args.Response = core.Environment.CreateWebResourceResponse(null, 403, "Native Page unavailable", "");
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
        if (this.IsStrip && !this.MatchesCurrentPage(source)) {
            args.Cancel = true;
            return;
        }
        this.NavigationVersion++;
        this._paneFrame = null;
        this._redirected = args.IsRedirected && this._navigationId == args.NavigationId;
        if (!this._redirected) this._navigationStart = args.IsRedirected ? null : source;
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
        this.NavigationSettled?.Invoke(this.IsStrip ? this._ready :
            this._destination is { } destination && this.IsReadyFor(destination));
    }

    protected override void Dispose(bool disposing) {
        // WPF disposes every HwndHost again when Revit's dispatcher shuts down, from a handler list captured before
        // this view was released; CoreWebView2 throws once the base is disposed, and that throw crashed Revit on close.
        if (this._disposed) return;
        this._disposed = true;
        this._ready = false;
        this._navigating = false;
        this.Loaded -= this.Initialize;
        if (this.CoreWebView2 is { } core) {
            core.WebMessageReceived -= this.OnPaneMessage;
            core.SourceChanged -= this.OnPaneSourceChanged;
            core.WebResourceRequested -= this.BootstrapPage;
            core.NavigationStarting -= this.OnNavigationStarting;
            core.NavigationCompleted -= this.OnNavigationCompleted;
        }
        base.Dispose(disposing);
    }
}
