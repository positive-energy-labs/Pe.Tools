using Microsoft.Web.WebView2.Core;
using System.Drawing;

namespace Pe.Revit.WebView;

/// <summary>The process-wide WebView overlay. Call on the Revit window's STA thread.</summary>
public sealed class RevitWebView : IDisposable {
    private static RevitWebView? _active;
    private readonly nint _revitWindow;
    private readonly uint _threadId;
    private readonly string _userDataFolder;
    private SynchronizationContext? _uiContext;
    private Task<CoreWebView2Environment>? _environment;
    private Task<CoreWebView2>? _prewarm;
    private CoreWebView2Controller? _controller;
    private CoreWebView2PreferredColorScheme _theme = CoreWebView2PreferredColorScheme.Auto;
    private nint _window;
    private nint _drawingFocus;
    private nint _observedFocus;
    private bool _visible;
    private bool _disposed;

    public RevitWebView(nint revitWindow, string userDataFolder) {
        ArgumentException.ThrowIfNullOrWhiteSpace(userDataFolder);
        this._threadId = OverlayWindow.OwnerThread(revitWindow);
        this.VerifyAccess();
        if (Thread.CurrentThread.GetApartmentState() != ApartmentState.STA)
            throw new InvalidOperationException("WebView2 needs the Revit STA thread.");
        this._revitWindow = revitWindow;
        this._userDataFolder = userDataFolder;
        if (Interlocked.CompareExchange(ref _active, this, null) is not null)
            throw new InvalidOperationException("The Revit process already owns a WebView overlay.");
    }

    /// <summary>The shared environment for WebViews attached to this Revit window.</summary>
    public Task<CoreWebView2Environment> GetEnvironmentAsync() {
        this.VerifyAlive();
        return this._environment ??= CoreWebView2Environment.CreateAsync(userDataFolder: this._userDataFolder);
    }

    /// <summary>Call from the Revit UI synchronization context. The returned Core can be wired and navigated while hidden.</summary>
    public Task<CoreWebView2> PrewarmAsync() {
        this.VerifyAlive();
        if (this._prewarm is not null) return this._prewarm;
        this._uiContext = SynchronizationContext.Current
            ?? throw new InvalidOperationException("Prewarm the overlay from Revit's UI synchronization context.");
        return this._prewarm = this.CreateAsync();
    }

    private async Task<CoreWebView2> CreateAsync() {
        CoreWebView2Controller? controller = null;
        try {
            var environment = await this.GetEnvironmentAsync();
            this.VerifyAlive();
            this._window = OverlayWindow.Create(this._revitWindow);
            controller = await environment.CreateCoreWebView2ControllerAsync(this._window);
            this.VerifyAlive();
            controller.IsVisible = false;
            controller.ShouldDetectMonitorScaleChanges = true;
            controller.CoreWebView2.Profile.PreferredColorScheme = this._theme;
            controller.AcceleratorKeyPressed += this.OnAcceleratorKeyPressed;
            this._controller = controller;
            return controller.CoreWebView2;
        } finally {
            if (this._controller is null) {
                try { controller?.Close(); }
                finally { this.DestroyWindow(); }
            }
        }
    }

    /// <summary>Sample idle focus in Revit so a ribbon launch can restore the canvas even when the ribbon took focus.</summary>
    public void ObserveDrawingFocus() {
        this.VerifyAlive();
        if (!OverlayWindow.IsForeground(this._revitWindow)) return;
        var focus = OverlayWindow.KeyboardFocus();
        if (focus == this._observedFocus) return;
        this._observedFocus = focus;
        if (OverlayWindow.IsDrawingView(this._revitWindow, focus)) this._drawingFocus = focus;
    }

    /// <summary>Clear the cached canvas when the active Revit view changes.</summary>
    public void ClearDrawingFocus() {
        this.VerifyAlive();
        this._observedFocus = this._drawingFocus = 0;
    }

    public void SetTheme(CoreWebView2PreferredColorScheme theme) {
        this.VerifyAlive();
        this._theme = theme;
        if (this._controller is { } controller) controller.CoreWebView2.Profile.PreferredColorScheme = theme;
    }

    /// <summary>Show the warmed overlay in Revit's client area and move keyboard focus to it.</summary>
    public bool TryShow(RectangleF clientDips) {
        this.VerifyAlive();
        if (this._controller is not { } controller || !OverlayWindow.IsForeground(this._revitWindow)) return false;
        this.ObserveDrawingFocus();
        this.Resize(clientDips);
        OverlayWindow.Show(this._window);
        this._visible = true;
        controller.IsVisible = true;
        controller.MoveFocus(CoreWebView2MoveFocusReason.Programmatic);
        return true;
    }

    /// <summary>Reapply client bounds in device-independent units when the Revit window moves, resizes or changes DPI.</summary>
    public void Resize(RectangleF clientDips) {
        this.VerifyAlive();
        if (this._controller is not { } controller) return;
        var size = OverlayWindow.Resize(this._revitWindow, this._window, clientDips);
        controller.Bounds = new Rectangle(Point.Empty, size);
        controller.NotifyParentWindowPositionChanged();
    }

    /// <summary>Hide the overlay and restore the canvas if the overlay still owns keyboard focus.</summary>
    public void Dismiss() {
        this.VerifyAlive();
        if (!this._visible || this._controller is not { } controller) return;
        var restore = OverlayWindow.IsForeground(this._revitWindow) &&
                      OverlayWindow.HasFocus(this._window);
        this._visible = false;
        controller.IsVisible = false;
        OverlayWindow.Hide(this._window);
        if (restore && OverlayWindow.IsDrawingView(this._revitWindow, this._drawingFocus))
            OverlayWindow.Focus(this._drawingFocus);
    }

    private void OnAcceleratorKeyPressed(object? sender, CoreWebView2AcceleratorKeyPressedEventArgs args) {
        const uint escape = 0x1B;
        if (!this._visible || args.VirtualKey != escape || args.KeyEventKind != CoreWebView2KeyEventKind.KeyDown) return;
        args.Handled = true;
        // Windowed WebView2 blocks its browser process during this callback.
        this._uiContext!.Post(_ => {
            if (!this._disposed) this.Dismiss();
        }, null);
    }

    public void Dispose() {
        this.VerifyAccess();
        if (this._disposed) return;
        this._disposed = true;
        // Controller creation still needs its parent HWND. Its continuation will close and destroy both.
        if (this._prewarm is { IsCompleted: false }) return;
        try {
            if (this._controller is { } controller) {
                this._controller = null;
                controller.AcceleratorKeyPressed -= this.OnAcceleratorKeyPressed;
                controller.Close();
            }
        } finally { this.DestroyWindow(); }
    }

    private void DestroyWindow() {
        if (this._window != 0) {
            OverlayWindow.Destroy(this._window);
            this._window = 0;
        }
        if (this._disposed) {
            this._environment = null;
            this._prewarm = null;
            _ = Interlocked.CompareExchange(ref _active, null, this);
        }
    }

    private void VerifyAccess() {
        if (this._threadId != OverlayWindow.CurrentThread())
            throw new InvalidOperationException("The overlay must be used on the Revit window's thread.");
    }

    private void VerifyAlive() {
        this.VerifyAccess();
        ObjectDisposedException.ThrowIf(this._disposed, this);
    }
}
