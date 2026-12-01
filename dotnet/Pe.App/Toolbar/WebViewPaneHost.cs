using Autodesk.Revit.UI;
using Pe.App.Host;
using Grid = System.Windows.Controls.Grid;

namespace Pe.App.Toolbar;

internal sealed class WebViewPaneHost(ToolbarWebViews owner) : IDockablePaneProvider, IDisposable {
    // Revit keeps the user's placement under this ID.
    internal static DockablePaneId PaneId { get; } = new(new Guid("B5704B52-700A-4AAD-B8E6-8D01C25BCC0E"));

    private readonly Grid _root = new();
    private ToolbarPageView? _page;
    internal ToolbarPageView? Page => this._page;
    private bool _disposed;

    public void SetupDockablePane(DockablePaneProviderData data) {
        data.FrameworkElement = this._root;
        data.InitialState = new DockablePaneState { DockPosition = DockPosition.Right };
        data.VisibleByDefault = false;
    }

    internal void Hide(UIApplication application) {
        this._root.Dispatcher.VerifyAccess();
        if (DockablePane.PaneExists(PaneId)) application.GetDockablePane(PaneId).Hide();
    }

    internal void Follow(CapabilityTarget target) => this._page?.Follow(target);

    internal async Task<bool> Show(UIApplication application, Uri destination) {
        this._root.Dispatcher.VerifyAccess();
        if (this._disposed || !DockablePane.PaneExists(PaneId)) return false;
        var target = owner.Opening?.Target;
        if (target is null) return false;
        var isPage = ToolbarPageNavigation.IsCanonicalPage(destination);
        destination = ToolbarPageNavigation.WithTarget(destination, target.DocumentKey);
        using (var pane = application.GetDockablePane(PaneId))
            if (!pane.IsShown()) pane.Show();
        if (this._page is null) {
            this._page = new ToolbarPageView(owner);
            this._root.Children.Add(this._page);
        }
        var page = this._page;
        bool CurrentTarget() => owner.IsContentTarget(target);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var settled = new TaskCompletionSource<ulong?>(TaskCreationOptions.RunContinuationsAsynchronously);
        void Settled(bool ready) => settled.TrySetResult(ready ? page.NavigationVersion : null);
        page.NavigationSettled += Settled;
        try {
            if (page.IsReadyFor(destination) && (!isPage || page.HasMountedPage))
                return CurrentTarget();
            if (this._disposed || !CurrentTarget()) return false;
            page.Navigate(destination, reloadPage: isPage);
            if (await settled.Task.WaitAsync(timeout.Token) is not { } version) return false;
            while (page.NavigationVersion == version && page.IsReadyFor(destination) && CurrentTarget()) {
                if (!isPage || page.HasMountedPage) return CurrentTarget();
                await Task.Delay(100, timeout.Token);
            }
            return false;
        } catch (OperationCanceledException) when (timeout.IsCancellationRequested) {
            return false;
        } finally {
            page.NavigationSettled -= Settled;
        }
    }

    public void Dispose() {
        this._root.Dispatcher.VerifyAccess();
        this._disposed = true;
        if (this._page is not { } page) return;
        this._page = null;
        this._root.Children.Remove(page);
        page.Dispose();
    }
}
