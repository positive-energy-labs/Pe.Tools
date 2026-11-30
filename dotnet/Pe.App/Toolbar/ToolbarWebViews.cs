using Autodesk.Revit.UI;
using Autodesk.Revit.UI.Events;
using Autodesk.Windows;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;
using Newtonsoft.Json;
using Pe.App.Host;
using Pe.Shared.Product;
using Serilog;
using System.IO;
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
            [HomeTier.Firm] = new(this, "Firm"),
            [HomeTier.Project] = new(this, "Project"),
            [HomeTier.User] = new(this, "Mine")
        };
        this._content = new(this);

        application.RegisterDockablePane(WebViewPaneHost.PaneId, "PE Tools", this.Pane);
        application.Idling += this.AttachStrips;
        application.Idling += this.ObserveDrawingFocus;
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
        this.CancelFocus();
        this._content.Dispose();
        foreach (var strip in this._strips.Values) strip.Remove();
        this.Pane.Dispose();
    }
}

// Shared controller setup. Setting WebView2.Source before initialization would start its default
// environment instead of using the one owned by ToolbarWebViews.
internal sealed class ToolbarPageView : WebView2 {
    private readonly ToolbarWebViews _owner;
    private readonly string _surface;
    private Uri? _destination;
    private Uri? _navigationStart;
    private ulong? _navigationId;
    private bool _configured;
    private bool _ready;
    private bool _navigating;
    private bool _redirected;
    private bool _disposed;

    internal ToolbarPageView(ToolbarWebViews owner, string surface) {
        this._owner = owner;
        this._surface = surface;
        this.Loaded += this.Initialize;
    }

    private bool IsStrip => this._surface == "revit-strip";
    internal ulong NavigationVersion { get; private set; }

    internal void Navigate(Uri destination) {
        this.Dispatcher.VerifyAccess();
        if (!destination.IsAbsoluteUri || destination.Scheme is not ("http" or "https"))
            throw new ArgumentException("Expected an absolute HTTP or HTTPS URL.", nameof(destination));
        if (this.IsStrip && !ToolbarPageNavigation.IsCanonicalPage(destination))
            throw new ArgumentException("Expected a canonical hosted Page URL.", nameof(destination));
        if (this.IsStrip
            ? ToolbarPageNavigation.ShouldSkipNavigation(destination, this._destination, this._ready, this._navigating)
            : this.IsReadyFor(destination) ||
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

    // Same-document SPA moves change Core.Source without settling another navigation.
    internal bool IsReadyFor(Uri destination) =>
        this._ready && (this.IsStrip ? ToolbarPageNavigation.MatchesDestination(this.Source, destination) :
            Uri.TryCreate(this.CoreWebView2?.Source, UriKind.Absolute, out var current) &&
            ToolbarPageNavigation.MatchesPane(current, destination, this._redirected ? this._navigationStart : null));

    private void NavigateToDestination(Uri destination) {
        this.NavigationVersion++;
        this._navigationId = null;
        this._navigationStart = destination;
        this._redirected = false;
        this._ready = false;
        this._navigating = true;
        try {
            if (!this._configured) return;
            var core = this.CoreWebView2;
            if (this.IsStrip)
                core.NavigateWithWebResourceRequest(core.Environment.CreateWebResourceRequest(
                    destination.AbsoluteUri, "GET", null, $"X-Pe-Surface: {this._surface}"));
            else
                core.Navigate(destination.AbsoluteUri);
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
            await core.AddScriptToExecuteOnDocumentCreatedAsync($"window.__PE_SURFACE__ = {JsonConvert.SerializeObject(this._surface)};");
            if (this._disposed) return;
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

    private void OnNavigationStarting(object? sender, CoreWebView2NavigationStartingEventArgs args) {
        Uri.TryCreate(args.Uri, UriKind.Absolute, out var source);
        if (this.IsStrip && !this.MatchesCurrentPage(source)) {
            args.Cancel = true;
            return;
        }
        this.NavigationVersion++;
        this._redirected = args.IsRedirected && this._navigationId == args.NavigationId;
        if (!this._redirected) this._navigationStart = args.IsRedirected ? null : source;
        this._navigationId = args.NavigationId;
        this._ready = false;
        this._navigating = true;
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
        this._disposed = true;
        this._ready = false;
        this._navigating = false;
        this.Loaded -= this.Initialize;
        if (this.CoreWebView2 is { } core) {
            core.NavigationStarting -= this.OnNavigationStarting;
            core.NavigationCompleted -= this.OnNavigationCompleted;
        }
        base.Dispose(disposing);
    }
}
