using Autodesk.Windows;
using Microsoft.Web.WebView2.Core;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Threading;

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

    // A control without a Page supports the Project folder chooser. With neither, the panel is hidden.
    // The control occupies a native column independent of the web content.
    internal void SetContent(Uri? destination, FrameworkElement? leadingControl) {
        this._owner.Dispatcher.VerifyAccess();
        ObjectDisposedException.ThrowIf(this._removed, this);
        if (this._layout is { } layout && this._leadingControl != leadingControl) {
            if (this._leadingControl is { } previous) layout.Children.Remove(previous);
            AddLeadingControl(layout, leadingControl);
        }
        this._leadingControl = leadingControl;
        this._destination = destination;
        this.UpdatePage();
        this._panel.IsVisible = destination is not null || leadingControl is not null;
    }

    internal async Task<bool> FocusPageAsync(nint revitWindow) {
        this._owner.Dispatcher.VerifyAccess();
        if (this._tab is null || this._destination is null || !this._panel.IsVisible ||
            !StripPageFocus.IsForeground(revitWindow)) return false;
        this._tab.IsActive = true;
        await Dispatcher.Yield(DispatcherPriority.ApplicationIdle);
        if (!StripPageFocus.IsForeground(revitWindow) ||
            this._tab is not { IsActive: true } || !this._panel.IsVisible ||
            this._page is not { IsVisible: true } page || this._window is not { } window) return false;
        return await StripPageFocus.FocusPageAsync(page, window.Handle);
    }

    protected override HandleRef BuildWindowCore(HandleRef parent) {
        ObjectDisposedException.ThrowIf(this._removed, this);
        this.ReleaseWindow();
        var parameters = new HwndSourceParameters(this.Id) {
            ParentWindow = parent.Handle, WindowStyle = ChildVisibleWindow,
            Width = StripWidth, Height = StripHeight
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
        this._tab?.Panels.Remove(this._panel);
        this._tab = null;
        this.ReleaseWindow(); // Revit may defer DestroyWindowCore until the tab's visual unloads.
        this._leadingControl = null;
        this._destination = null;
    }
}
