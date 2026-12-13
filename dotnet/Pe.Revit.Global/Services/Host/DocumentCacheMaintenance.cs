using Pe.Revit;
using Pe.Revit.Global.Services.Document;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Tasks;
using RevitDocument = Autodesk.Revit.DB.Document;

namespace Pe.Revit.Global.Services.Host;

/// <summary>
///     Always-on cache upkeep driven by <see cref="DocumentClock" /> and the SDK document tracker:
///     DocShadow granular eviction (and uncertain-change invalidation), close/rename eviction,
///     FamilySnapshotStore warm-start and save-boundary persistence. Wired once by AppCore.
///     Bridge-independent by design — this previously lived in the bridge notifier, so
///     caches were only maintained while the external bridge was connected.
/// </summary>
public static class DocumentCacheMaintenance {
    private static readonly object ClockHookSync = new();
    private static bool _clockHooked;
    private static WeakReference<IDocumentTracker>? _activeTracker;

    public static void Wire(IDocumentTracker documents) {
        // Sandbox churn is private to its operation. Outside that scope even an empty delta matters:
        // TransactionGroupRolledBack can restore geometry without any ids (Space READING-REVIT U6).
        // DocumentClock and DocShadow must see that event so stale caches invalidate on rollback.
        documents.ChangeFilter = e =>
            !DocumentSandbox.RollbackScopeActive
            && !DocumentSandbox.IsSandboxTransaction(e.GetTransactionNames());

        // Wire DocumentClock first so its Change/Save/Close/Rename fan-out runs before downstream
        // tracker listeners (e.g. FamilySnapshotStore.Persist reads the rekeyed shadow on SaveAs).
        DocumentClock.Wire(documents);
        lock (ClockHookSync) {
            _activeTracker = new WeakReference<IDocumentTracker>(documents);
            if (!_clockHooked) {
                _clockHooked = true;
                DocumentClock.DocumentChanged += OnDocumentChanged;
                DocumentClock.DocumentClosed += DocShadow.Evict;
                DocumentClock.DocumentRenamed += DocShadow.Rekey;
            }
        }

        documents.Opened += tracked => FamilySnapshotStore.WarmStart(tracked.Resolve());

        // Save boundaries are the only points where Element.VersionGuid is a valid identity, so
        // persistence lives exclusively on the Saved event (all three kinds).
        documents.Saved += (tracked, _) => FamilySnapshotStore.Persist(tracked.Resolve());
    }

    private static void OnDocumentChanged(DocumentClockChange change) =>
        DocShadow.HandleChange(change, ResolveDocument);

    private static RevitDocument? ResolveDocument(string documentKey) {
        IDocumentTracker? tracker = null;
        lock (ClockHookSync) _activeTracker?.TryGetTarget(out tracker);
        return TryResolveFrom(tracker, documentKey) ?? TryResolveFrom(DocumentTrackerAccessor.Current, documentKey);
    }

    private static RevitDocument? TryResolveFrom(IDocumentTracker? tracker, string documentKey) {
        if (tracker is null) return null;
        try {
            foreach (var tracked in tracker.Open) {
                if (string.Equals(tracked.Key.Value, documentKey, StringComparison.OrdinalIgnoreCase))
                    return tracked.Resolve();
            }
        } catch (ObjectDisposedException) {
            return null;
        }
        return null;
    }
}
