using Pe.Revit.Public.Db;
using Pe.Revit.Public.Ui;
using Pe.Revit.Public.Wire;
using Serilog;

namespace Pe.Revit.Global.Services.Host;

public static class DocumentCacheMaintenance {
    public static IDisposable Wire(IUiDocumentTracker documents) {
        Action<TrackedDocumentSummary> onOpened = summary => {
            if (documents.TryGet(summary.Key.Id) is { Document: { IsValidObject: true } doc })
                FamilySnapshotStore.WarmStart(doc);
        };
        Action<TrackedDocumentSummary> onSaved = summary => {
            if (documents.TryGet(summary.Key.Id) is { Document: { IsValidObject: true } doc })
                FamilySnapshotStore.Persist(doc);
        };
        Action<DocsCloseResult> onClosed = closed => DocShadow.EvictByKey(closed.DocumentKeyId);
        documents.Opened += onOpened;
        documents.Saved += onSaved;
        documents.Closed += onClosed;
        return new Unwire(() => {
            documents.Opened -= onOpened;
            documents.Saved -= onSaved;
            documents.Closed -= onClosed;
        });
    }

    public static void Observe(DocumentChange change, bool sandbox) {
        try { DocShadow.HandleChange(change, sandbox); }
        catch (Exception error) {
            DocShadow.Evict(change.Document.Fence);
            Log.Warning(error, "Document cache invalidated after observation failure");
        }
    }

    private sealed class Unwire(Action dispose) : IDisposable {
        private int _disposed;
        public void Dispose() {
            if (Interlocked.Exchange(ref this._disposed, 1) == 0) dispose();
        }
    }
}
