using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;

namespace Pe.Revit.WebView;

/// <summary>Owns the top-level navigation and sender checks for an embedded page.</summary>
public sealed class HostedPage : IDisposable {
    private readonly Func<Uri, bool> _allows;
    private readonly EventHandler<CoreWebView2WebMessageReceivedEventArgs>? _onMessage;
    private ulong? _navigationId;
    private bool _ready;

    public HostedPage(CoreWebView2 core, Func<Uri, bool> allows,
        EventHandler<CoreWebView2WebMessageReceivedEventArgs>? onMessage = null) {
        this.Core = core;
        this._allows = allows;
        this._onMessage = onMessage;
        if (onMessage is not null) core.WebMessageReceived += onMessage;
        core.NavigationStarting += this.OnNavigationStarting;
        core.NavigationCompleted += this.OnNavigationCompleted;
    }

    public CoreWebView2 Core { get; }
    public ulong NavigationVersion { get; private set; }
    public bool Ready => this._ready && this.Allows(this.Core.Source);
    public event Action? NavigationAccepted;
    public event Action<bool>? NavigationSettled;

    public bool IsCurrent(object? sender, string? source, ulong navigation) =>
        ReferenceEquals(sender, this.Core) && this.NavigationVersion == navigation &&
        (this._ready || this._navigationId != null) && this.Core.Source == source && this.Allows(source);

    private bool Allows(string? source) => Uri.TryCreate(source, UriKind.Absolute, out var uri) && this._allows(uri);

    public void Reset() {
        this.NavigationVersion++;
        this._navigationId = null;
        this._ready = false;
        this.NavigationAccepted?.Invoke();
    }

    public void SetTheme(CoreWebView2PreferredColorScheme theme) => this.Core.Profile.PreferredColorScheme = theme;

    private void OnNavigationStarting(object? sender, CoreWebView2NavigationStartingEventArgs args) {
        if (!this.Allows(args.Uri)) {
            args.Cancel = true;
            return;
        }
        this.Reset();
        this._navigationId = args.NavigationId;
    }

    private void OnNavigationCompleted(object? sender, CoreWebView2NavigationCompletedEventArgs args) {
        if (args.NavigationId != this._navigationId) return;
        this._navigationId = null;
        this._ready = args.IsSuccess && args.HttpStatusCode < 400;
        this.NavigationSettled?.Invoke(this.Ready);
    }

    public void Dispose() {
        if (this._onMessage is not null) this.Core.WebMessageReceived -= this._onMessage;
        this.Core.NavigationStarting -= this.OnNavigationStarting;
        this.Core.NavigationCompleted -= this.OnNavigationCompleted;
    }
}

public abstract class HostedPageControl : WebView2 {
    protected bool _disposed;
    internal bool Released => this._disposed;

    protected abstract void ReleasePage();

    protected override void Dispose(bool disposing) {
        // WPF disposes every HwndHost again when Revit's dispatcher shuts down, from a handler list captured before
        // this view was released; CoreWebView2 throws once the base is disposed, and that throw crashed Revit on close.
        if (this._disposed) return;
        this._disposed = true;
        try { this.ReleasePage(); }
        finally { base.Dispose(disposing); }
    }
}
