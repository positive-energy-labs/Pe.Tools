using Pe.Revit.Loader.Documents;

namespace Pe.Revit.Global.Services.Document;

public class MruViewBuffer {
    private const int MaxBufferSize = 50;

    private static readonly TimeSpan MinViewDuration = TimeSpan.FromSeconds(2);

    private readonly List<ViewRef> _buffer = [];
    private ViewRef? _previous;
    private ViewRef? _prior;

    public static MruViewBuffer Instance { get; } = new();

    public void RecordViewActivation(TrackedDocument document, ElementId viewId) {
        if (viewId == null || viewId == ElementId.InvalidElementId) return;

        var newRef = new ViewRef(document, viewId, DateTime.Now);
        if (this._previous != null && !this._previous.SameView(newRef) &&
            ShouldCommit(this._previous, this._prior)) {
            _ = this._buffer.RemoveAll(v => v.SameView(this._previous));
            this._buffer.Insert(0, this._previous);
            if (this._buffer.Count > MaxBufferSize)
                this._buffer.RemoveRange(MaxBufferSize, this._buffer.Count - MaxBufferSize);
        }

        this._prior = this._previous;
        this._previous = newRef;
    }

    public IEnumerable<View> GetMruOrderedViews(UIApplication uiApp) {
        if (uiApp == null) return [];

        var views = new List<View>();
        var currentView = uiApp.GetActiveView();
        if (currentView != null)
            views.Add(currentView);

        foreach (var viewRef in this._buffer) {
            if (currentView != null && viewRef.ViewId == currentView.Id &&
                viewRef.Document.Matches(currentView.Document))
                continue;

            View? view = null;
            try {
                view = viewRef.Document.Resolve().GetElement(viewRef.ViewId) as View;
            } catch {
            }

            if (view != null)
                views.Add(view);
        }

        return views;
    }

    public void RemoveDocumentViews(DocumentKey key) {
        _ = this._buffer.RemoveAll(v => v.Document.Key == key);
        if (this._previous?.Document.Key == key)
            this._previous = null;
        if (this._prior?.Document.Key == key)
            this._prior = null;
    }

    public void Clear() => this._buffer.Clear();

    private static bool ShouldCommit(ViewRef previous, ViewRef? prior) {
        if (DateTime.Now - previous.ActivatedAt >= MinViewDuration)
            return true;

        return prior == null || ReferenceEquals(previous.Document, prior.Document);
    }

    private sealed record ViewRef(TrackedDocument Document, ElementId ViewId, DateTime ActivatedAt) {
        public bool SameView(ViewRef? other) =>
            other != null && ReferenceEquals(this.Document, other.Document) && this.ViewId == other.ViewId;
    }
}
