using Autodesk.Revit.UI;
using Autodesk.Revit.UI.Events;
using Autodesk.Windows;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;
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

        application.RegisterDockablePane(WebViewPaneHost.PaneId, "PE Tools", this.Pane);
        application.Idling += this.AttachStrips;
    }

    internal WebViewPaneHost Pane { get; }
    internal StripPageFocus Focus { get; }
    internal Dispatcher Dispatcher { get; } = Dispatcher.CurrentDispatcher;
    internal RibbonStripHost Strip(HomeTier tier) => this._strips[tier];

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

    public void Dispose() {
        if (this._disposed) return;
        this._disposed = true;
        this._application.Idling -= this.AttachStrips;
        foreach (var strip in this._strips.Values) strip.Remove();
        this.Pane.Dispose();
    }
}

// Shared controller setup. Setting WebView2.Source before initialization would start its default
// environment instead of using the one owned by ToolbarWebViews.
internal sealed class ToolbarPageView : WebView2 {
    private readonly ToolbarWebViews _owner;
    private Uri? _destination;
    private ulong _navigationId;
    private bool _ready;
    private bool _disposed;

    internal ToolbarPageView(ToolbarWebViews owner) {
        this._owner = owner;
        this.Loaded += this.Initialize;
    }

    internal void Navigate(Uri destination) {
        this.Dispatcher.VerifyAccess();
        if (!destination.IsAbsoluteUri || destination.Scheme is not ("http" or "https"))
            throw new ArgumentException("Expected an absolute HTTP or HTTPS URL.", nameof(destination));
        if (Matches(destination, this._destination) && destination.Fragment == this._destination!.Fragment) return;
        this._destination = destination;
        this._ready = false;
        this.CoreWebView2?.Navigate(destination.AbsoluteUri);
    }

    internal bool IsCurrentPage(string? source) =>
        this._ready && Uri.TryCreate(source, UriKind.Absolute, out var uri) && Matches(uri, this._destination);

    private static bool Matches(Uri? source, Uri? destination) =>
        source is not null && destination is not null &&
        Uri.Compare(source, destination, UriComponents.HttpRequestUrl, UriFormat.UriEscaped,
            StringComparison.Ordinal) == 0;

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
            core.NavigationStarting += this.OnNavigationStarting;
            core.NavigationCompleted += this.OnNavigationCompleted;
            if (this._destination is { } destination) core.Navigate(destination.AbsoluteUri);
        } catch (Exception error) {
            if (!this._disposed) Log.Error(error, "Could not initialize the Revit toolbar WebView");
        }
    }

    private void OnNavigationStarting(object? sender, CoreWebView2NavigationStartingEventArgs args) {
        this._navigationId = args.NavigationId;
        this._ready = false;
    }

    private void OnNavigationCompleted(object? sender, CoreWebView2NavigationCompletedEventArgs args) {
        if (args.NavigationId == this._navigationId)
            this._ready = args.IsSuccess && Matches(this.Source, this._destination);
    }

    protected override void Dispose(bool disposing) {
        this._disposed = true;
        this._ready = false;
        this.Loaded -= this.Initialize;
        if (this.CoreWebView2 is { } core) {
            core.NavigationStarting -= this.OnNavigationStarting;
            core.NavigationCompleted -= this.OnNavigationCompleted;
        }
        base.Dispose(disposing);
    }
}
