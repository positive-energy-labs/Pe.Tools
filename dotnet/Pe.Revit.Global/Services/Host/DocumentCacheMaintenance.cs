using Autodesk.Revit.DB.Events;
using Pe.Revit.Documents;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Tasks;
using Pe.Shared.RevitData;

namespace Pe.Revit.Global.Services.Host;

/// <summary>
///     Always-on cache upkeep driven by the SDK document tracker: the global change filter, DocShadow granular
///     eviction through the opening's change order, FamilySnapshotStore warm-start and save-boundary persistence. Wired once by
///     AppCore. Bridge-independent by design — this previously lived in the bridge notifier, so
///     caches were only maintained while the external bridge was connected.
/// </summary>
public static class DocumentCacheMaintenance {
    public static IDisposable Wire(IDocumentTracker documents, DocumentChanges.Subscription changes) {
        if (!changes.IsActiveFor(documents)) throw new InvalidOperationException("Expected the active document tracker.");
        // Sandbox churn is private. A group rollback outside it can restore geometry with no ids.
        Func<DocumentChangedEventArgs, bool> filter = e =>
            !DocumentSandbox.RollbackScopeActive && !DocumentSandbox.IsSandboxTransaction(e.GetTransactionNames());
        var previous = documents.ChangeFilter;
        var attached = true;
        void Warm(TrackedDocument tracked) {
            if (attached && changes.IsActiveFor(documents)) FamilySnapshotStore.WarmStart(tracked.Resolve());
        }
        void Persist(TrackedDocument tracked, DocumentSaveKind kind) {
            // Only at a successful save boundary is Element.VersionGuid a valid identity.
            if (attached && changes.IsActiveFor(documents)) FamilySnapshotStore.Persist(tracked.Resolve());
        }

        var observation = changes.Observe(HandleChange, () => {
            attached = false;
            documents.Opened -= Warm;
            documents.Saved -= Persist;
            if (ReferenceEquals(documents.ChangeFilter, filter)) documents.ChangeFilter = previous;
        });
        try {
            documents.ChangeFilter = filter;
            documents.Saved += Persist;
            documents.Opened += Warm; // Replays the current roster and can throw during registration.
            return observation;
        } catch {
            observation.Dispose();
            throw;
        }
    }

    internal static void HandleChange(TrackedDocument tracked, DocumentChanges.Change change) {
        try { DocShadow.HandleChange(tracked.Resolve(), change); }
        catch {
            change.Opening.Find<DocShadow>()?.Clear("change observer failed");
            throw;
        }
    }
}
