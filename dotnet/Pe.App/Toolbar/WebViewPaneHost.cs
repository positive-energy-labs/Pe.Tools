using Autodesk.Revit.UI;
using Grid = System.Windows.Controls.Grid;

namespace Pe.App.Toolbar;

internal sealed class WebViewPaneHost(ToolbarWebViews owner) : IDockablePaneProvider, IDisposable {
    // Revit keeps the user's placement under this ID.
    internal static DockablePaneId PaneId { get; } = new(new Guid("B5704B52-700A-4AAD-B8E6-8D01C25BCC0E"));

    private readonly Grid _root = new();
    private ToolbarPageView? _page;
    private bool _disposed;

    public void SetupDockablePane(DockablePaneProviderData data) {
        data.FrameworkElement = this._root;
        data.InitialState = new DockablePaneState { DockPosition = DockPosition.Right };
        data.VisibleByDefault = false;
    }

    internal void Show(UIApplication application, Uri destination) {
        this.Navigate(destination);
        application.GetDockablePane(PaneId).Show();
    }

    internal void Hide(UIApplication application) {
        this._root.Dispatcher.VerifyAccess();
        if (DockablePane.PaneExists(PaneId)) application.GetDockablePane(PaneId).Hide();
    }

    internal void Navigate(Uri destination) {
        this._root.Dispatcher.VerifyAccess();
        ObjectDisposedException.ThrowIf(this._disposed, this);
        if (this._page is null) {
            this._page = new ToolbarPageView(owner, "revit-pane");
            this._root.Children.Add(this._page);
        }
        this._page.Navigate(destination);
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
