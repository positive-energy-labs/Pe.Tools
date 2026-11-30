using Autodesk.Windows;
using Microsoft.Web.WebView2.Core;
using Pe.App.Host;
using Pe.Revit.Ui.Core;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Interop;
using UIApplication = Autodesk.Revit.UI.UIApplication;

namespace Pe.App.Toolbar;

internal sealed class RibbonStripHost : RibbonHwnd {
    private const int StripHeight = 68;
    private const int StripWidth = 340;
    private const int ChildVisibleWindow = 0x50000000; // WS_CHILD | WS_VISIBLE

    private readonly ToolbarWebViews _owner;
    private readonly RibbonPanel _panel;
    private RibbonTab? _tab;
    private HwndSource? _window;
    private DockPanel? _layout;
    private FrameworkElement? _leadingControl;
    private Uri? _destination;
    private ToolbarPageView? _page;
    private ToolbarFocusRequest? _focus;
    private bool _removed;

    internal RibbonStripHost(ToolbarWebViews owner, string title) {
        this._owner = owner;
        this.Id = $"Pe.Tools.Toolbar.{title}.Browser";
        this.Width = StripWidth;
        var source = new RibbonPanelSource { Id = $"Pe.Tools.Toolbar.{title}", Title = title };
        source.Items.Add(this);
        this._panel = new RibbonPanel { Source = source, IsVisible = false };
    }

    internal void Attach(RibbonTab tab) {
        tab.Panels.Add(this._panel);
        this._tab = tab;
    }

    // Without a Page, the panel fits the native gear or Project folder chooser.
    // The control occupies a native column independent of the web content.
    internal void SetContent(Uri? destination, FrameworkElement? leadingControl) {
        this._owner.Dispatcher.VerifyAccess();
        ObjectDisposedException.ThrowIf(this._removed, this);
        if (this._layout is { } layout && this._leadingControl != leadingControl) {
            if (this._leadingControl is { } previous) layout.Children.Remove(previous);
            AddLeadingControl(layout, leadingControl);
        }
        this._leadingControl = leadingControl;
        if (!ToolbarPageNavigation.MatchesDestination(destination, this._destination))
            this._focus?.Cancel();
        this._destination = destination;
        this.FitWidth();
        this.UpdatePage();
        this._panel.IsVisible = destination is not null || leadingControl is not null;
    }

    internal void FitWidth() {
        if (this._destination is null && this._leadingControl is { } control) {
            control.Measure(new Size(StripWidth, StripHeight));
            this.Width = Math.Ceiling(control.DesiredSize.Width);
        } else {
            this.Width = StripWidth;
        }
    }

    internal Task<bool> FocusPageAsync(UIApplication app, CapabilityTarget target, nint revitWindow) {
        this._owner.Dispatcher.VerifyAccess();
        var ct = this._owner.BeginFocus();
        if (this._destination is not { } destination || !StripPageFocus.IsForeground(revitWindow))
            return Task.FromResult(false);
        var origin = StripPageFocus.CaptureOrigin();
        return this._owner.Dispatcher.InvokeAsync<Task<bool>>(
            () => this.FocusWhenReadyAsync(app, target, destination, revitWindow, origin, ct)).Task.Unwrap();
    }

    private async Task<bool> FocusWhenReadyAsync(UIApplication app, CapabilityTarget target, Uri destination,
        nint revitWindow, nint origin, CancellationToken ct) {
        if (!this._owner.IsContentTarget(target) || this._tab is not { } tab ||
            !ToolbarPageNavigation.MatchesDestination(this._destination, destination) || !this._panel.IsVisible ||
            ct.IsCancellationRequested || !StripPageFocus.IsForeground(revitWindow) ||
            origin != StripPageFocus.CaptureOrigin()) return false;
        var focus = this._focus = new ToolbarFocusRequest(destination);
        try {
            tab.IsActive = true;
            origin = StripPageFocus.CaptureOrigin();
            this.UpdatePage();
            this.ObserveFocusReadiness();
            if (!await focus.Ready.WaitAsync(ct)) return false;
            var current = await PaletteThreading.RunRevitAsync(() => CapabilityTarget.Capture(app), ct);
            if (ct.IsCancellationRequested || current != target || !this._owner.IsContentTarget(target) ||
                !StripPageFocus.IsForeground(revitWindow) || origin != StripPageFocus.CaptureOrigin() ||
                this._tab is not { IsActive: true } || !this._panel.IsVisible ||
                !ToolbarPageNavigation.MatchesDestination(this._destination, destination) ||
                this._page is not { IsVisible: true } page || !page.IsReadyFor(destination) ||
                this._window is not { } window) return false;
            return await StripPageFocus.FocusPageAsync(page, window.Handle);
        } catch (OperationCanceledException) when (ct.IsCancellationRequested) {
            return false;
        } finally {
            if (this._focus == focus) this._focus = null;
        }
    }

    private void ObserveFocusReadiness() {
        if (this._focus is not { } focus) return;
        focus.Observe(this._destination, this._panel.IsVisible,
            this._page is { IsVisible: true } page && page.IsReadyFor(focus.Destination));
    }

    private void OnNavigationSettled(bool ready) {
        if (ready && this._focus is { } focus && this._page?.IsReadyFor(focus.Destination) == true)
            this.ObserveFocusReadiness();
        else
            this._focus?.Cancel();
    }

    private void OnPageVisibilityChanged(object sender, DependencyPropertyChangedEventArgs args) =>
        this.ObserveFocusReadiness();

    protected override HandleRef BuildWindowCore(HandleRef parent) {
        ObjectDisposedException.ThrowIf(this._removed, this);
        this.ReleaseWindow();
        var parameters = new HwndSourceParameters(this.Id) {
            ParentWindow = parent.Handle, WindowStyle = ChildVisibleWindow,
            Width = (int)this.Width, Height = StripHeight
        };
        var window = this._window = new HwndSource(parameters);
        var layout = this._layout = new DockPanel { Height = StripHeight };
        window.RootVisual = layout;
        AddLeadingControl(layout, this._leadingControl);
        this.UpdatePage();
        return new HandleRef(this, window.Handle);
    }

    private static void AddLeadingControl(DockPanel layout, FrameworkElement? control) {
        if (control is null) return;
        DockPanel.SetDock(control, Dock.Left);
        layout.Children.Insert(0, control);
        layout.LastChildFill = layout.Children.Count > 1;
    }

    private void UpdatePage() {
        if (this._layout is not { } layout) return;
        if (this._destination is not { } destination) {
            this.ReleasePage();
            return;
        }
        if (this._page is null) {
            this._page = new ToolbarPageView(this._owner, "revit-strip");
            this._page.WebMessageReceived += this.OnWebMessageReceived;
            this._page.NavigationSettled += this.OnNavigationSettled;
            this._page.IsVisibleChanged += this.OnPageVisibilityChanged;
            layout.Children.Add(this._page);
        }
        layout.LastChildFill = true;
        this._page.Navigate(destination);
    }

    private void OnWebMessageReceived(object? sender, CoreWebView2WebMessageReceivedEventArgs args) {
        if (this._tab is { IsActive: true } && this._panel.IsVisible &&
            this._page is { IsVisible: true } page && this._window is { } window)
            this._owner.Focus.OnWebMessageReceived(page, window.Handle, args);
    }

    private void ReleasePage() {
        if (this._page is not { } page) return;
        this._page = null;
        page.WebMessageReceived -= this.OnWebMessageReceived;
        page.NavigationSettled -= this.OnNavigationSettled;
        page.IsVisibleChanged -= this.OnPageVisibilityChanged;
        this._layout!.Children.Remove(page);
        this._layout.LastChildFill = false;
        page.Dispose();
    }

    protected override void DestroyWindowCore(HandleRef window) {
        if (this._window?.Handle == window.Handle) this.ReleaseWindow();
    }

    private void ReleaseWindow() {
        var window = this._window;
        this._window = null;
        this.ReleasePage();
        this._layout?.Children.Clear();
        this._layout = null;
        window?.Dispose();
    }

    internal void Remove() {
        this._owner.Dispatcher.VerifyAccess();
        this._removed = true;
        this._focus?.Cancel();
        this._tab?.Panels.Remove(this._panel);
        this._tab = null;
        this.ReleaseWindow(); // Revit may defer DestroyWindowCore until the tab's visual unloads.
        this._leadingControl = null;
        this._destination = null;
    }
}
