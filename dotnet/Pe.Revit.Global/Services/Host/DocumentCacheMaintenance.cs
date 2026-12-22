using Pe.Revit.Loader.Documents;
using Serilog;

namespace Pe.Revit.Global.Services.Host;

public static class DocumentCacheMaintenance {
    public static void Wire(IDocumentTracker documents) {
        documents.Opened += tracked => FamilySnapshotStore.WarmStart(tracked.Resolve());
        documents.Saved += (tracked, _) => FamilySnapshotStore.Persist(tracked.Resolve());
    }

    public static void Observe(TrackedDocument tracked, DocumentChange change, bool sandbox) {
        try { DocShadow.HandleChange(tracked, change, sandbox); }
        catch (Exception error) {
            DocShadow.Evict(change.After.Fence);
            Log.Warning(error, "Document cache invalidated after observation failure");
        }
    }
}
