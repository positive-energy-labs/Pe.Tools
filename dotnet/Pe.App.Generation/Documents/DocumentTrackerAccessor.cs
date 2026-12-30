using PeSdk.Public.Db;
using PeSdk.Public.Ui;

namespace Pe.App.Generation.Documents;

public static class DocumentTrackerAccessor {
    public static IUiDocumentTracker? Current { get; set; }
    public static OwnedTemporaryDocuments? TemporaryDocuments { get; set; }
}

public static class DocumentTrackerExtensions {
    public static TrackedDocument? FindOpenId(this IUiDocumentTracker tracker, string openId) =>
        tracker.TryFindByIdentifier(openId);

    public static TrackedDocument? Find(this IUiDocumentTracker tracker, Autodesk.Revit.DB.Document document) =>
        tracker.TryGet(document);
}
