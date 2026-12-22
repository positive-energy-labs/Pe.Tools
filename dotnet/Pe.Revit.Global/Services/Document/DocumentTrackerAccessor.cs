using Pe.Revit.Loader.Documents;

namespace Pe.Revit.Global.Services.Document;

public static class DocumentTrackerAccessor {
    public static IDocumentTracker? Current { get; set; }
}

public static class DocumentTrackerExtensions {
    public static TrackedDocument? FindOpenId(this IDocumentTracker tracker, string openId) =>
        tracker.Open.SingleOrDefault(document => document.OpenId == openId);

    public static TrackedDocument? Find(this IDocumentTracker tracker, Autodesk.Revit.DB.Document document) {
        foreach (var tracked in tracker.Open) {
            if (tracked.Matches(document))
                return tracked;
        }

        return null;
    }
}
