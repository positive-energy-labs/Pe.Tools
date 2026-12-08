using Pe.Revit.WebView;
using Autodesk.Windows;
using Microsoft.Web.WebView2.Core;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.App.Host;
using Serilog;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Input;
using System.Windows.Threading;
using UIApplication = Autodesk.Revit.UI.UIApplication;

namespace Pe.App.Toolbar;

internal sealed class RibbonStripHost : RibbonHwnd, IRibbonStripPresentation {
    private const int StripHeight = FrameChild.StripHeight;
    private const int StripWidth = 340;

    private readonly ToolbarWebViews _owner;
    private readonly string _tier;
    private readonly RibbonPanel _panel;
    private RibbonTab? _tab;
    private readonly RibbonStripSlots _slots;
    private RibbonStripSlots.Slot? _slot;
    private bool _slotInPopup;
    private FrameworkElement? _leadingControl;
    private Action<Button>? _openSettings;
    private Uri? _destination;
    private ToolbarPageView? _page;
    private ToolbarFocusRequest? _focus;
    private int _flyoutPresentations;
    private FrameChild? _overlay;
    private readonly FrameChild.LatestExtent _extent;
    private bool _removed;

    internal RibbonStripHost(ToolbarWebViews owner, string title, string tier) {
        this._owner = owner;
        this._tier = tier;
        this.Id = $"Pe.Tools.Toolbar.{title}.Browser";
        this.Width = StripWidth;
        var source = new RibbonPanelSource { Id = $"Pe.Tools.Toolbar.{title}", Title = title };
        source.Items.Add(this);
        this._panel = new RibbonPanel { Source = source, IsVisible = false };
        this._slots = new RibbonStripSlots(owner.Dispatcher, this.BindCurrentSlot);
        this._extent = new FrameChild.LatestExtent(apply => owner.Dispatcher.BeginInvoke(apply), this.ApplyExtent);
    }

    internal ToolbarPageView? Page => this._page;
    bool IRibbonStripPresentation.HasPanePage => this._destination is not null;
    nint IRibbonStripPresentation.FrameHandle => this._owner.MainWindowHandle;


    internal void Attach(RibbonTab tab) {
        tab.Panels.Add(this._panel);
        this._tab = tab;
    }

    // Without a Page, the panel fits the native gear or Project folder chooser.
    // The control occupies a native column independent of the web content.
    internal void SetContent(Uri? destination, FrameworkElement? leadingControl, Action<Button>? openSettings = null) {
        this._owner.Dispatcher.VerifyAccess();
        ObjectDisposedException.ThrowIf(this._removed, this);
        if (this._slot?.Layout is { } layout && this._leadingControl != leadingControl) {
            if (this._leadingControl is { } previous) layout.Children.Remove(previous);
            AddLeadingControl(layout, leadingControl);
        }
        this._leadingControl = leadingControl;
        this._openSettings = openSettings;
        if (!ToolbarPageNavigation.MatchesDestination(destination, this._destination))
            this._focus?.Cancel();
        var hasPanePageChanged = (this._destination is null) != (destination is null);
        this._destination = destination;
        if (hasPanePageChanged) this.NotifyPropertyChanged(nameof(IRibbonStripPresentation.HasPanePage));
        this.FitWidth();
        this._panel.IsVisible = destination is not null || leadingControl is not null;
        this.UpdatePage();
    }

    private void FitWidth() {
        double width = StripWidth;
        if (this._destination is null && this._leadingControl is { } control) {
            control.Measure(new Size(StripWidth, StripHeight));
            width = Math.Ceiling(control.DesiredSize.Width);
        }
        if (this.Width == width) return;
        this.Width = width;
        // Revit sizes an item's container from RibbonItem.Width only when it creates the container, so a built strip
        // keeps its first width. Re-inserting the item makes the ribbon create a new container (and window) at this one.
        if (!this._slots.All.Any() || this._panel.Source is not { } source || source.Items.IndexOf(this) is not (>= 0 and var at))
            return;
        source.Items.RemoveAt(at);
        source.Items.Insert(at, this);
    }

    internal Task<bool> FocusPageAsync(UIApplication app, CapabilityTarget target, nint revitWindow) {
        this._owner.Dispatcher.VerifyAccess();
        var ct = this._owner.BeginFocus();
        if (this._flyoutPresentations != 0 || this._destination is not { } destination || !CanvasFocus.IsForeground(revitWindow))
            return Task.FromResult(false);
        var origin = CanvasFocus.CaptureOrigin();
        return this._owner.Dispatcher.InvokeAsync<Task<bool>>(
            () => this.FocusWhenReadyAsync(app, target, destination, revitWindow, origin, ct)).Task.Unwrap();
    }

    private async Task<bool> FocusWhenReadyAsync(UIApplication app, CapabilityTarget target, Uri destination,
        nint revitWindow, nint origin, CancellationToken ct) {
        if (this._flyoutPresentations != 0 || !this._owner.IsContentTarget(target) || this._tab is not { } tab ||
            !ToolbarPageNavigation.MatchesDestination(this._destination, destination) || !this._panel.IsVisible ||
            ct.IsCancellationRequested || !CanvasFocus.IsForeground(revitWindow) ||
            origin != CanvasFocus.CaptureOrigin()) return false;
        var focus = this._focus = new ToolbarFocusRequest(destination);
        try {
            tab.IsActive = true;
            origin = CanvasFocus.CaptureOrigin();
            this.UpdatePage();
            this.ObserveFocusReadiness();
            if (!await focus.Ready.WaitAsync(ct)) return false;
            var current = await AppCore.ApiQueue.Run(_ => CapabilityTarget.Capture(app), ct: ct);
            if (focus.IsCancelled || ct.IsCancellationRequested || current != target || !this._owner.IsContentTarget(target) ||
                !CanvasFocus.IsForeground(revitWindow) || origin != CanvasFocus.CaptureOrigin() ||
                this._tab is not { IsActive: true } || !this._panel.IsVisible ||
                !ToolbarPageNavigation.MatchesDestination(this._destination, destination) ||
                this._page is not { IsVisible: true } page || !page.IsReadyFor(destination) ||
                this._overlay is not { CanInteract: true } overlay) return false;
            return await FocusPageAsync(page, overlay.Handle);
        } catch (OperationCanceledException) when (ct.IsCancellationRequested) {
            return false;
        } finally {
            if (this._focus == focus) this._focus = null;
        }
    }

    private void ObserveFocusReadiness() {
        if (this._focus is not { } focus) return;
        focus.Observe(this._destination, this._panel.IsVisible,
            this._overlay is { CanInteract: true } && this._page is { IsVisible: true } page &&
            page.IsReadyFor(focus.Destination), this._flyoutPresentations != 0);
    }

    private void OnNavigationSettled(bool ready) {
        if (ready && this._focus is { } focus && this._page?.IsReadyFor(focus.Destination) == true)
            this.ObserveFocusReadiness();
        else
            this._focus?.Cancel();
    }

    // Navigation, including a reload, starts with the strip at its resting height.
    private void OnNavigationAccepted() {
        this._extent.Clear();
        this._overlay?.SetExtent(0);
    }

    private void OnPageAvailabilityChanged(object sender, DependencyPropertyChangedEventArgs args) =>
        this.ObserveFocusReadiness();

    protected override HandleRef BuildWindowCore(HandleRef parent) {
        ObjectDisposedException.ThrowIf(this._removed, this);
        var slot = this._slots.Build(parent.Handle, this.Id, (int)this.Width);
        // AdWindows associates its HwndHost with the handle after BuildWindowCore returns.
        this._owner.Dispatcher.BeginInvoke(DispatcherPriority.Loaded, () => {
            if (!this._slots.All.Contains(slot)) return;
            var source = HwndSource.FromHwnd(parent.Handle);
            var root = source?.RootVisual ?? ComponentManager.Ribbon;
            if (root is not null)
                slot.VisibilityFix = RibbonHwndVisibility.Adopt(root, slot.Handle, this._slots.QueueChanged,
                    () => this.RetireSlot(slot.Handle));
            this.ApplyTheme();
            this._slots.QueueChanged();
        });
        return new HandleRef(this, slot.Handle);
    }

    private void BindCurrentSlot() {
        if (this._removed) return;
        var frame = this._owner.MainWindowHandle;
        var slot = this._slots.Current(frame);
        var popup = slot?.InPopup(frame) == true;
        if (slot != this._slot || popup != this._slotInPopup) {
            var previous = this._slot;
            if (this._leadingControl is { } leading) previous?.Layout.Children.Remove(leading);
            if (slot is not null) AddLeadingControl(slot.Layout, this._leadingControl);
            this._slot = slot;
            this._slotInPopup = popup;
            Log.Information("Toolbar anchor {Binding} for {Tier}: {PreviousSlot} -> {Slot}; popup={Popup}",
                slot is null ? "unbind" : previous is null ? "bind" : "rebind",
                this._tier, previous?.Handle ?? 0, slot?.Handle ?? 0, popup);
            this.ApplyTheme();
            this.UpdatePage();
        }
    }

    internal void ApplyTheme() {
        if (this._slot is not { } slot || slot.VisibilityFix?.PanelBackground() is not { } background) return;
        slot.Layout.Background = background;
        if (this._overlay is { } overlay) overlay.Background = background;
    }

    private static void AddLeadingControl(DockPanel layout, FrameworkElement? control) {
        if (control is null) return;
        DockPanel.SetDock(control, Dock.Left);
        layout.Children.Insert(0, control);
    }

    private void UpdatePage() {
        if (this._destination is not { } destination) {
            this.ReleasePage();
            return;
        }
        if (this._slot is not { } slot || this._owner.MainWindowHandle == 0) {
            this._overlay?.AnchorTo(null, null);
            return;
        }
        if (this._slotInPopup) {
            this._overlay?.AnchorTo(null, null);
            return;
        }
        if (this._overlay is null) {
            var page = new ToolbarPageView(this._owner, this._tier);
            try {
                this._overlay = new FrameChild(this._owner.MainWindowHandle, page, this.RibbonVisible, this.CanLift,
                    error => Log.Warning(error, "Could not place the toolbar Page")) {
                    Background = slot.Layout.Background
                };
            } catch (Exception error) {
                page.Dispose();
                Log.Warning(error, "Could not create the toolbar Page's frame child");
                return;
            }
            this._page = page;
            page.WebMessageReceived += this.OnWebMessageReceived;
            page.NavigationSettled += this.OnNavigationSettled;
            page.NavigationAccepted += this.OnNavigationAccepted;
            page.IsVisibleChanged += this.OnPageAvailabilityChanged;
            page.IsEnabledChanged += this.OnPageAvailabilityChanged;
            page.LostFocus += this.OnPageLostFocus;
        }
        this._overlay.AnchorTo(slot.Window, slot.Anchor);
        this._page!.Navigate(destination);
    }

    private static async Task<bool> FocusPageAsync(ToolbarPageView page, nint surfaceWindow) {
        if (page.CoreWebView2 is not { } core || !page.IsCurrentPage(core.Source)) return false;
        try {
            CanvasFocus.Focus(surfaceWindow);
            // WebView2 implements the WPF keyboard sink by moving focus into its controller.
            if (!((IKeyboardInputSink)page).TabInto(new TraversalRequest(FocusNavigationDirection.First)))
                return false;
            var focused = await core.ExecuteScriptAsync("""
                (() => {
                    if (!document.hasFocus()) return false;
                    const target = document.querySelector('[data-pe-focus]') ?? document.body;
                    if (!target) return false;
                    if (target.tabIndex < 0 && !target.hasAttribute('tabindex')) target.tabIndex = -1;
                    target.focus();
                    return document.hasFocus() && document.activeElement === target;
                })()
                """);
            return focused == "true";
        } catch (Exception error) {
            Log.Debug(error, "Could not move focus to the Revit toolbar Page");
            return false;
        }
    }

    private async void OnWebMessageReceived(object? sender, CoreWebView2WebMessageReceivedEventArgs args) {
        if (this._page is not { } page || page.CoreWebView2 is not { } core || !page.IsCurrentPage(args.Source) ||
            !page.IsCurrentPage(core.Source)) return;
        JObject message;
        try { message = JObject.Parse(args.WebMessageAsJson); }
        catch (JsonReaderException) { return; }
        if (message["kind"] is JValue { Value: "pe.strip-extent" }) {
            // Level-triggered, no reply: only the latest height counts, applied once the dispatcher gets to it.
            this._extent.Report(message["height"] is JValue { Type: JTokenType.Integer or JTokenType.Float } reach
                ? (double)reach
                : 0);
            return;
        }
        if (this._overlay is not { CanInteract: true }) return;
        if (message["kind"] is JValue { Value: "pe.focus-return" }) {
            this._owner.Focus.Restore(page.Handle);
            return;
        }
        if (message["kind"] is not JValue { Value: "pe.pane-open" } ||
            message["href"] is not JValue { Value: string href } ||
            this._destination is not { } source ||
            ToolbarPageNavigation.SameOrigin(source, href) is not { } destination) return;
        var version = page.NavigationVersion;
        await this.OpenPaneAsync(destination, () => this._overlay is { CanInteract: true } &&
            this._page == page && page.NavigationVersion == version && page.IsCurrentPage(core.Source));
    }

    async void IRibbonStripPresentation.OpenInPane(Func<bool> canInvoke) {
        if (this._removed || this._destination is not { } destination) return;
        await this.OpenPaneAsync(destination,
            () => !this._removed && canInvoke() && ToolbarPageNavigation.MatchesDestination(this._destination, destination));
    }

    void IRibbonStripPresentation.OpenSettings(Button gear) => this._openSettings?.Invoke(gear);

    void IRibbonStripPresentation.FlyoutPresentationChanged(bool shown) {
        this._flyoutPresentations += shown ? 1 : -1;
        if (shown) this.ObserveFocusReadiness();
    }

    private async Task OpenPaneAsync(Uri destination, Func<bool> isCurrent) {
        if (this._owner.Opening is not { } opening) return;
        try {
            await AppCore.ApiQueue.Run(_ => {
                if (!this._owner.IsContentTarget(opening.Target) || !isCurrent())
                    return;
                this._owner.Pane.Show(opening.App, destination);
            });
        } catch (Exception error) {
            Log.Debug(error, "Could not open the Revit pane from the toolbar");
        }
    }

    private bool RibbonVisible() => this._tab is { IsActive: true } && this._panel.IsVisible;

    private bool CanLift() =>
        this._page is { CoreWebView2: { } core } page && page.IsCurrentPage(core.Source) &&
        CanvasFocus.IsForeground(this._owner.MainWindowHandle) && CanvasFocus.HoldsKeyboard(page.Handle);

    private void ApplyExtent(double height) => this._overlay?.SetExtent(height);

    // Blur closes the Page's list. Shrink immediately once focus has left the WebView's window tree.
    private void OnPageLostFocus(object sender, RoutedEventArgs args) =>
        _ = this._owner.Dispatcher.BeginInvoke(DispatcherPriority.Input, () => {
            if (this._page is { } page && ReferenceEquals(page, sender) &&
                !CanvasFocus.HoldsKeyboard(page.Handle)) this._overlay?.SetExtent(0);
        });

    private void ReleasePage() {
        this._extent.Clear();
        if (this._page is not { } page) return;
        var overlay = this._overlay!;
        this._page = null;
        this._overlay = null;
        page.WebMessageReceived -= this.OnWebMessageReceived;
        page.NavigationSettled -= this.OnNavigationSettled;
        page.NavigationAccepted -= this.OnNavigationAccepted;
        page.IsVisibleChanged -= this.OnPageAvailabilityChanged;
        page.IsEnabledChanged -= this.OnPageAvailabilityChanged;
        page.LostFocus -= this.OnPageLostFocus;
        try {
            page.Dispose();
        } finally {
            overlay.Dispose();
        }
    }

    protected override void DestroyWindowCore(HandleRef window) => this.RetireSlot(window.Handle);

    private void RetireSlot(nint window) {
        if (this._slot?.Handle == window) this._overlay?.AnchorTo(null, null);
        this._slots.Destroy(window);
    }

    internal void Remove() {
        this._owner.Dispatcher.VerifyAccess();
        this._removed = true;
        this._focus?.Cancel();
        this._tab?.Panels.Remove(this._panel);
        this._tab = null;
        if (this._slot is { } slot)
            Log.Information("Toolbar anchor {Binding} for {Tier}: {PreviousSlot} -> {Slot}; popup={Popup}",
                "unbind", this._tier, slot.Handle, 0, false);
        this._slot = null;
        this.ReleasePage();
        // Revit may defer DestroyWindowCore until the tab's visual unloads.
        foreach (var window in this._slots.All.Select(slot => slot.Handle).ToArray()) this._slots.Destroy(window);
        this._leadingControl = null;
        this._openSettings = null;
        this._destination = null;
    }
}
