using Pe.Revit.Public.Db;
using Pe.Revit.Public.Wire;

namespace Pe.Revit.Global.Services.Document;

public class MruViewBuffer {
    private const int MaxBufferSize = 50;

    private static readonly TimeSpan MinViewDuration = TimeSpan.FromSeconds(2);

    private readonly List<ViewRef> _buffer = [];
    private ViewRef? _previous;
    private ViewRef? _prior;

    public static MruViewBuffer Instance { get; } = new();

    public void RecordViewActivation(TrackedDocumentSummary document, ElementId viewId) {
        if (viewId == null || viewId == ElementId.InvalidElementId) return;

        var newRef = new ViewRef(document.Key.Id, viewId, DateTime.Now);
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
        var currentDocKey = currentView?.Document is { IsValidObject: true } curDoc ? curDoc.DocumentKeyId() : null;
        if (currentView != null)
            views.Add(currentView);

        var tracker = DocumentTrackerAccessor.Current;
        foreach (var viewRef in this._buffer) {
            if (currentView != null && viewRef.ViewId == currentView.Id &&
                string.Equals(viewRef.DocumentKeyId, currentDocKey, StringComparison.Ordinal))
                continue;

            View? view = null;
            try {
                if (tracker?.TryGet(viewRef.DocumentKeyId) is { Document: { IsValidObject: true } doc })
                    view = doc.GetElement(viewRef.ViewId) as View;
            } catch {
            }

            if (view != null)
                views.Add(view);
        }

        return views;
    }

    public void RemoveDocumentViews(string documentKeyId) {
        _ = this._buffer.RemoveAll(v => string.Equals(v.DocumentKeyId, documentKeyId, StringComparison.Ordinal));
        if (string.Equals(this._previous?.DocumentKeyId, documentKeyId, StringComparison.Ordinal))
            this._previous = null;
        if (string.Equals(this._prior?.DocumentKeyId, documentKeyId, StringComparison.Ordinal))
            this._prior = null;
    }

    public void Clear() => this._buffer.Clear();

    private static bool ShouldCommit(ViewRef previous, ViewRef? prior) {
        if (DateTime.Now - previous.ActivatedAt >= MinViewDuration)
            return true;

        return prior == null || string.Equals(previous.DocumentKeyId, prior.DocumentKeyId, StringComparison.Ordinal);
    }

    private sealed record ViewRef(string DocumentKeyId, ElementId ViewId, DateTime ActivatedAt) {
        public bool SameView(ViewRef? other) =>
            other != null
            && string.Equals(this.DocumentKeyId, other.DocumentKeyId, StringComparison.Ordinal)
            && this.ViewId == other.ViewId;
    }
}
