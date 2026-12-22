using Autodesk.Revit.UI;
using Autodesk.Revit.UI.Events;
using Autodesk.Windows;
using Microsoft.Web.WebView2.Core;
using Pe.App.Find;
using Pe.Revit.WebView;
using Newtonsoft.Json.Linq;
using Pe.App.Host;
using Pe.Revit.Global.Services.Host;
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
        this.Environment = new(profile);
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
    internal CanvasFocus Focus { get; }
    internal WebViewEnvironment Environment { get; }
    internal FindOverlay? Find { get; private set; }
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

    // Revit's UI theme (not Windows') as the scheme every Pe WebView prefers, so a Page that follows prefers-color-scheme
    // copies Revit, strip and pane alike.
    internal static CoreWebView2PreferredColorScheme RevitColorScheme =>
        UIThemeManager.CurrentTheme == UITheme.Dark
            ? CoreWebView2PreferredColorScheme.Dark
            : CoreWebView2PreferredColorScheme.Light;

    private void OnThemeChanged(object? sender, ThemeChangedEventArgs args) {
        if (args.ThemeChangedType != ThemeType.UITheme) return;
        this.Find?.FollowRevitTheme();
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
            if (app.ActiveUIDocument is null) this.Focus.ClearDrawingWindow();
            else this.Focus.ObserveDrawingWindow(app.MainWindowHandle);
            this.Find ??= new(this);
            this.Find.Prewarm();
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
        this.Find?.Dispose();
        this.Pane.Dispose();
    }
}

// Shared controller setup. Setting WebView2.Source before initialization would start its default
// environment instead of using the one owned by ToolbarWebViews.
internal sealed class ToolbarPageView : HostedPageControl {
    private sealed record Navigation(Uri Host, Uri? Frontend, string Session, int Generation) {
        internal bool Allows(Uri destination) =>
            destination.GetLeftPart(UriPartial.Authority) == Host.GetLeftPart(UriPartial.Authority) ||
            destination.GetLeftPart(UriPartial.Authority) == Frontend?.GetLeftPart(UriPartial.Authority);
    }

    private readonly ToolbarWebViews _owner;
    private readonly string? _tier;
    private Uri? _destination;
    private HostedPage? _page;
    private Navigation? _view;
    private bool _navigating;

    internal ToolbarPageView(ToolbarWebViews owner, string? tier = null) {
        this._owner = owner;
        this._tier = tier;
        this.Loaded += this.Initialize;
    }

    private bool IsStrip => this._tier is not null;
    internal ulong NavigationVersion => this._page?.NavigationVersion ?? 0;
    private bool Ready => this._page?.Ready == true;

    internal void Navigate(Uri destination) {
        this.Dispatcher.VerifyAccess();
        if (!destination.IsAbsoluteUri || destination.Scheme is not ("http" or "https"))
            throw new ArgumentException("Expected an absolute HTTP or HTTPS URL.", nameof(destination));
        if (this.IsStrip && !ToolbarPageNavigation.IsCanonicalPage(destination))
            throw new ArgumentException("Expected a canonical hosted Page URL.", nameof(destination));
        if (this.IsStrip && ToolbarPageNavigation.ShouldSkipNavigation(
                destination, this._destination, this.Ready, this._navigating)) return;
        this._destination = destination;
        this.NavigateToDestination(destination);
    }

    internal bool IsCurrentPage(string? source) =>
        this._page is { Ready: true } page && page.IsCurrent(page.Core, source, this.NavigationVersion) &&
        this.MatchesCurrentPage(new Uri(source!));

    private bool MatchesCurrentPage(Uri? source) =>
        ToolbarPageNavigation.MatchesHostedPage(source, this._destination) &&
        (!this.IsStrip || source?.Query == this._destination?.Query);

    internal event Action<bool>? NavigationSettled;
    // A navigation to a new document was accepted (a reload included), before that document can use this view.
    internal event Action? NavigationAccepted;

    internal bool IsReadyFor(Uri destination) =>
        this.Ready && ToolbarPageNavigation.MatchesDestination(this.Source, destination);

    private void OnPaneMessage(object? sender, CoreWebView2WebMessageReceivedEventArgs args) {
        try {
            if (this._view is not { } view || !this.IsCurrentPane(sender, view, args.Source, this.NavigationVersion) ||
                JToken.Parse(args.WebMessageAsJson) is not JObject message) return;
            if ((string?)message["kind"] == "pe.focus-return") this._owner.Focus.Restore(this.Handle);
        } catch (Exception error) {
            Log.Debug(error, "Could not handle a Revit pane message");
        }
    }

    private bool IsCurrentPane(object? sender, Navigation view, string source, ulong navigation) =>
        !this._disposed && this.IsVisible && this.IsEnabled &&
        this._view == view && view.Generation == HostRuntime.ConnectionGeneration &&
        this._page is { Ready: true } page && page.IsCurrent(sender, source, navigation);

    private async void NavigateToDestination(Uri destination) {
        if (this._page is not { } page) return;
        page.Reset();
        var version = page.NavigationVersion;
        this.IsEnabled = false;
        try {
            if (this._owner.Opening?.Target is not { Session: { } session } target)
                throw new InvalidOperationException("No Revit session is connected.");
            var generation = HostRuntime.ConnectionGeneration;
            var view = this._view;
            if (view is null || view.Session != session || view.Generation != generation) {
                using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
                var host = await CapabilityCatalogClient.ResolveHostAsync(timeout.Token);
                var frontend = this.IsStrip ? null : await FrontendAsync(host, timeout.Token);
                view = new(host, frontend, session, generation);
            }
            if (this._disposed || version != this.NavigationVersion || this._owner.Opening?.Target.Session != session ||
                (this.IsStrip && !this._owner.IsContentTarget(target)) || generation != HostRuntime.ConnectionGeneration) return;
            if (!this.IsStrip) {
                if (!view.Allows(destination))
                    destination = ToolbarPageNavigation.SameOrigin(view.Host, destination.PathAndQuery + destination.Fragment)
                        ?? throw new InvalidOperationException("Invalid Revit pane address.");
                this._destination = destination = ToolbarPageNavigation.InView(destination, "revit-pane", session);
            }
            if (!view.Allows(destination))
                throw new InvalidOperationException("The destination is outside this Revit view's Host origins.");
            this._view = view;
            this.CoreWebView2.Navigate(destination.AbsoluteUri);
        } catch (Exception error) {
            if (this._disposed || version != this.NavigationVersion) return;
            this._navigating = false;
            this.NavigationSettled?.Invoke(false);
            Log.Warning(error, "Could not navigate the Revit toolbar WebView to {Destination}", destination);
        }
    }

    // Only the verified Host can name its checkout frontend. Inspect its SPA redirect without following it.
    private static async Task<Uri?> FrontendAsync(Uri host, CancellationToken ct) {
        using var client = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false });
        using var request = new HttpRequestMessage(HttpMethod.Get, new Uri(host, "/"));
        request.Headers.Accept.ParseAdd("text/html");
        using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct);
        return (int)response.StatusCode is >= 300 and < 400 &&
            response.Headers.Location is { IsAbsoluteUri: true, IsLoopback: true, Scheme: "http" or "https",
                AbsolutePath: "/", Query: "", UserInfo: "" } frontend ? frontend : null;
    }

    private async void Initialize(object sender, RoutedEventArgs args) {
        this.Loaded -= this.Initialize;
        try {
            // Let the visual acquire its HWND before starting the WPF WebView2 controller.
            await Dispatcher.Yield(DispatcherPriority.Loaded);
            if (this._disposed) return;
            await this._owner.Environment.InitializeAsync(this);
            if (this._disposed) return;
            var core = this.CoreWebView2;
            this._page = new(core, uri =>
                this._view is { } view && view.Generation == HostRuntime.ConnectionGeneration &&
                view.Allows(uri) &&
                (!this.IsStrip || this.MatchesCurrentPage(uri)), this.IsStrip ? null : this.OnPaneMessage);
            this._page.NavigationAccepted += () => {
                this._navigating = true;
                this.NavigationAccepted?.Invoke();
            };
            this._page.NavigationSettled += ready => {
                this._navigating = false;
                this.IsEnabled = ready;
                this.NavigationSettled?.Invoke(ready);
            };
            this.FollowRevitTheme();
            if (this._destination is { } destination) this.NavigateToDestination(destination);
        } catch (Exception error) {
            this._navigating = false;
            this.NavigationSettled?.Invoke(false);
            if (!this._disposed) Log.Error(error, "Could not initialize the Revit toolbar WebView");
        }
    }

    // Each live view sets its own profile's scheme; no profile handle outlives its view.
    internal void FollowRevitTheme() {
        try {
            if (!this._disposed) this._page?.SetTheme(ToolbarWebViews.RevitColorScheme);
        } catch (Exception error) {
            Log.Debug(error, "Could not apply Revit's theme to a toolbar WebView");
        }
    }

    protected override void ReleasePage() {
        this.Loaded -= this.Initialize;
        this._view = null;
        if (this._page is { } page) {
            page.Dispose();
            this._page = null;
        }
    }
}
