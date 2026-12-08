using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;

namespace Pe.Revit.WebView;

/// <summary>Owns the top-level navigation and sender checks for an embedded page.</summary>
public sealed class HostedPage : IDisposable {
    private readonly Func<Uri, bool> _allows;
    private ulong? _navigationId;

    public HostedPage(CoreWebView2 core, Func<Uri, bool> allows) {
        this.Core = core;
        this._allows = allows;
        core.NavigationStarting += this.OnNavigationStarting;
        core.NavigationCompleted += this.OnNavigationCompleted;
    }

    public CoreWebView2 Core { get; }
    public ulong NavigationVersion { get; private set; }
    public bool Ready { get; private set; }
    public event Action? NavigationAccepted;
    public event Action<bool>? NavigationSettled;

    public bool IsCurrent(object? sender, string? source, ulong navigation) =>
        ReferenceEquals(sender, this.Core) && this.NavigationVersion == navigation &&
        (this.Ready || this._navigationId != null) && this.Core.Source == source &&
        Uri.TryCreate(source, UriKind.Absolute, out var uri) && this._allows(uri);

    public void Reset() {
        this.NavigationVersion++;
        this._navigationId = null;
        this.Ready = false;
        this.NavigationAccepted?.Invoke();
    }

    public void SetTheme(CoreWebView2PreferredColorScheme theme) => this.Core.Profile.PreferredColorScheme = theme;

    private void OnNavigationStarting(object? sender, CoreWebView2NavigationStartingEventArgs args) {
        if (!Uri.TryCreate(args.Uri, UriKind.Absolute, out var uri) || !this._allows(uri)) {
            args.Cancel = true;
            return;
        }
        this.Reset();
        this._navigationId = args.NavigationId;
    }

    private void OnNavigationCompleted(object? sender, CoreWebView2NavigationCompletedEventArgs args) {
        if (args.NavigationId != this._navigationId) return;
        this._navigationId = null;
        this.Ready = args.IsSuccess && args.HttpStatusCode < 400;
        this.NavigationSettled?.Invoke(this.Ready);
    }

    public void Dispose() {
        this.Core.NavigationStarting -= this.OnNavigationStarting;
        this.Core.NavigationCompleted -= this.OnNavigationCompleted;
    }
}

public abstract class HostedPageControl : WebView2 {
    protected bool Released { get; private set; }

    protected abstract void ReleasePage();

    protected override void Dispose(bool disposing) {
        // WPF disposes every HwndHost again when Revit's dispatcher shuts down, from a handler list captured before
        // this view was released; CoreWebView2 throws once the base is disposed, and that throw crashed Revit on close.
        if (this.Released) return;
        this.Released = true;
        try { this.ReleasePage(); }
        finally { base.Dispose(disposing); }
    }
}
