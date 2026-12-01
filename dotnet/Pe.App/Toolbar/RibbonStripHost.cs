using Autodesk.Windows;
using Microsoft.Web.WebView2.Core;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.App.Host;
using Pe.Revit.Ui.Core;
using Serilog;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Threading;
using UIApplication = Autodesk.Revit.UI.UIApplication;

namespace Pe.App.Toolbar;

internal sealed class RibbonStripHost : RibbonHwnd {
    private const int StripHeight = StripPopover.StripHeight;
    private const int StripWidth = 340;
    private const int ChildVisibleWindow = 0x50000000; // WS_CHILD | WS_VISIBLE

    private readonly ToolbarWebViews _owner;
    private readonly string _tier;
    private readonly RibbonPanel _panel;
    private RibbonTab? _tab;
    private HwndSource? _window;
    private RibbonHwndVisibility? _visibility;
    private DockPanel? _layout;
    private FrameworkElement? _leadingControl;
    private Uri? _destination;
    private ToolbarPageView? _page;
    private ToolbarFocusRequest? _focus;
    private StripPopover? _popover;
    private readonly StripPopover.LatestExtent _extent;
    private bool _removed;

    internal RibbonStripHost(ToolbarWebViews owner, string title, string tier) {
        this._owner = owner;
        this._tier = tier;
        this.Id = $"Pe.Tools.Toolbar.{title}.Browser";
        this.Width = StripWidth;
        var source = new RibbonPanelSource { Id = $"Pe.Tools.Toolbar.{title}", Title = title };
        source.Items.Add(this);
        this._panel = new RibbonPanel { Source = source, IsVisible = false };
        this._extent = new StripPopover.LatestExtent(apply => owner.Dispatcher.BeginInvoke(apply), this.ApplyExtent);
    }

    internal ToolbarPageView? Page => this._page;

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
        if (this._window is null || this._panel.Source is not { } source || source.Items.IndexOf(this) is not (>= 0 and var at))
            return;
        this.ReleaseWindow();
        source.Items.RemoveAt(at);
        source.Items.Insert(at, this);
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

    // A new document (a reload included) never inherits the old one's lift: its messages are not the current Page's
    // until it settles, so the old Page could no longer close it. The slot takes the WebView back first; no focus moves.
    // Raised inside WebView2's navigation callbacks, so nothing may escape it.
    private void OnNavigationAccepted() {
        this._extent.Clear();
        try {
            this.Drop();
        } catch (Exception error) {
            Log.Warning(error, "Could not return the toolbar Page to its ribbon slot");
        }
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
        window.AddHook(this.FollowStrip);
        var layout = this._layout = new DockPanel { Height = StripHeight, Background = SystemColors.ControlBrush };
        window.RootVisual = layout;
        AddLeadingControl(layout, this._leadingControl);
        this.UpdatePage();
        // The ribbon attaches its host for this window after this returns.
        this._owner.Dispatcher.BeginInvoke(DispatcherPriority.Loaded, () => {
            if (this._window != window || this._visibility is not null || ComponentManager.Ribbon is not { } ribbon) return;
            this._visibility = RibbonHwndVisibility.Adopt(ribbon, window.Handle);
            this.ApplyTheme();
        });
        return new HandleRef(this, window.Handle);
    }

    // Revit's ribbon panel brush follows its theme; re-read it after a theme change.
    internal void ApplyTheme() {
        if (this._visibility?.PanelBackground() is not { } background || this._layout is not { } layout) return;
        layout.Background = background;
        if (this._popover is { } popover) popover.Background = background;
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
            this._page = new ToolbarPageView(this._owner, this._tier);
            this._page.WebMessageReceived += this.OnWebMessageReceived;
            this._page.NavigationSettled += this.OnNavigationSettled;
            this._page.NavigationAccepted += this.OnNavigationAccepted;
            this._page.IsVisibleChanged += this.OnPageVisibilityChanged;
            layout.Children.Add(this._page);
        }
        layout.LastChildFill = true;
        this._page.Navigate(destination);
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
        if (this.VisibleStrip() is not { } window) return;
        if (message["kind"] is JValue { Value: "pe.focus-return" }) {
            // The WebView's own window, not the strip's: a lifted Page lives in the popover window.
            this._owner.Focus.OnWebMessageReceived(page, page.Handle, args);
            return;
        }
        if (message["kind"] is not JValue { Value: "pe.pane-open" } ||
            message["id"] is not JValue { Value: string id } || !Guid.TryParse(id, out _)) return;
        var version = page.NavigationVersion;
        bool Current() => this._page == page && page.NavigationVersion == version && page.IsCurrentPage(core.Source);
        var opened = false;
        try {
            if (message["key"] is JValue { Value: string key } &&
                (key.StartsWith("page:", StringComparison.Ordinal) ||
                 (key.StartsWith("route:", StringComparison.Ordinal) && key.EndsWith(".open", StringComparison.Ordinal))) &&
                message["href"] is JValue { Value: string href } &&
                this._destination is { } source && CapabilityCatalogClient.SameOrigin(source, href) is { } destination &&
                this._owner.Opening is { } opening) {
                using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
                // Re-admit only reads that resolve Page/tool destinations. The renderer cannot supply a route or target
                // outside that exact host answer. An unscoped answer is re-admitted without a document.
                var scoped = ToolbarPageNavigation.IsCanonicalPage(destination)
                    ? ToolbarPageNavigation.PageDocument(destination) is not null : destination.Query.Length != 0;
                var target = scoped ? opening.Target : new CapabilityTarget(opening.Target.Session, null, null);
                var outcome = await CapabilityCatalogClient.ActAsync(key, target, timeout.Token, surface: "revit-strip");
                if (outcome is { Kind: "opened", Destination.Href: var admitted } &&
                    admitted == href && CapabilityCatalogClient.SameOrigin(outcome.Host, href) == destination) {
                    var mount = await PaletteThreading.RunRevitAsync(() =>
                        !timeout.IsCancellationRequested && Current() && this._owner.IsContentTarget(opening.Target) &&
                        CapabilityTarget.Capture(opening.App) == opening.Target
                            ? this._owner.Pane.Show(opening.App, destination)
                            : Task.FromResult(false), timeout.Token);
                    opened = mount is not null && await mount;
                }
            }
        } catch (Exception error) {
            Log.Debug(error, "Could not open the Revit pane from the toolbar");
        }
        try {
            if (Current()) core.PostWebMessageAsJson(JsonConvert.SerializeObject(new { kind = "pe.pane-opened", id, opened }));
        } catch (Exception error) {
            Log.Debug(error, "Could not confirm the Revit pane open to the toolbar");
        }
    }

    // The slot's own window while it is on screen, not the Page's view: a lifted view stays visible after the ribbon
    // hides its slot.
    private HwndSource? VisibleStrip() =>
        this._tab is { IsActive: true } && this._panel.IsVisible && this._window is { } strip &&
        StripPopover.SlotShown(strip.Handle) ? strip : null;

    // The Page's latest height, with the strip and focus as they are now: it applies only while the strip is on
    // screen and the current Page holds the keyboard; otherwise the Page is in its slot. A close always starts in the
    // Page (its blur). Runs from the dispatcher: nothing may escape it, and a failed lift ends with the Page in its slot.
    private void ApplyExtent(double height) {
        try {
            if (this._page is not { CoreWebView2: { } core } page || !page.IsCurrentPage(core.Source)) {
                this.Drop(); // a document still loading has no popovers of its own
                return;
            }
            var window = this.VisibleStrip();
            var outcome = StripPopover.Apply(height, window is not null,
                () => StripPageFocus.HoldsKeyboard(page.Handle), reach => this.Place(page, window!.Handle, reach),
                () => StripPopover.KeepFocus(page.Handle), () => this.Drop());
            if (outcome is not (StripPopover.Outcome.Lifted or StripPopover.Outcome.Fits))
                Log.Debug("Toolbar lift refused: {Outcome} (extent {Height})", outcome, height);
        } catch (Exception error) {
            Log.Warning(error, "Could not lift the toolbar Page over the canvas");
            try {
                this.Drop();
            } catch (Exception again) {
                Log.Warning(again, "Could not return the toolbar Page to its ribbon slot");
            }
        }
    }

    // pe.js reports how far the Page's open popovers reach (CSS px = DIPs). While the Page holds the keyboard and that is
    // below the strip, the same WebView is lifted into a taller window over the canvas; otherwise it drops back.
    // Lifts the Page over the canvas `height` DIPs tall, or resizes the lift; whether Windows placed it. The move can
    // take the WebView's keyboard; StripPopover.Apply gives it back (Revit foreground only) or refuses the lift.
    private bool Place(ToolbarPageView page, nint stripWindow, double height) {
        if (this._popover is { } lifted) return lifted.Show(height);
        var layout = this._layout!;
        this._popover = StripPopover.Lift(stripWindow, page.Handle, layout, page, layout.Background, height);
        page.LostFocus += this.OnLiftedPageLostFocus;
        return true;
    }

    // A click on the canvas or ribbon, Alt+Tab, or the focus return after Escape or a run: the keyboard left the Page,
    // so the lift no longer applies. The Page closes its own popovers on the same blur.
    private void OnLiftedPageLostFocus(object sender, RoutedEventArgs args) =>
        _ = this._owner.Dispatcher.BeginInvoke(DispatcherPriority.Input, () => {
            if (this._page is { } page && !StripPageFocus.HoldsKeyboard(page.Handle)) this.Drop();
        });

    // Return the WebView to its ribbon slot (no reload). Tells the Page nothing: it closes its popovers itself. A Page
    // that held the keyboard before the move gets it back, only while Revit is the foreground app.
    private void Drop(bool restore = true) {
        if (this._popover is not { } popover) return;
        this._popover = null;
        var page = this._page;
        if (page is not null) page.LostFocus -= this.OnLiftedPageLostFocus; // first: a failed drop leaves no handler
        var slot = restore && page is not null ? this._layout : null;
        var held = slot is not null && StripPageFocus.HoldsKeyboard(page!.Handle);
        popover.Drop(slot);
        if (slot is null) return;
        slot.LastChildFill = true;
        // KeepFocus checks Revit is in front first; see its comment for the check-then-act boundary.
        if (held && !StripPageFocus.HoldsKeyboard(page!.Handle)) _ = StripPopover.KeepFocus(page.Handle);
    }

    // The ribbon moves the strip on a panel scroll or resize and hides it with its tab; the lifted Page follows.
    private nint FollowStrip(nint hwnd, int msg, nint wParam, nint lParam, ref bool handled) {
        const int WindowPosChanged = 0x0047;
        if (msg == WindowPosChanged && this._popover?.SlotMoved(() => this._popover, () => this.Drop()) is { } later)
            _ = this._owner.Dispatcher.BeginInvoke(later);
        return 0;
    }

    private void ReleasePage() {
        this.Drop(restore: false);
        if (this._page is not { } page) return;
        this._page = null;
        page.WebMessageReceived -= this.OnWebMessageReceived;
        page.NavigationSettled -= this.OnNavigationSettled;
        page.NavigationAccepted -= this.OnNavigationAccepted;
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
        this._visibility?.Dispose();
        this._visibility = null;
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
