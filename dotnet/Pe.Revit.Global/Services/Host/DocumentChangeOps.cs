using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Loader.Documents;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.RevitData;
using RevitDocument = Pe.Revit.Operations.RevitDocument;

namespace Pe.Revit.Global.Services.Host;

internal static class DocumentChangeOps {
    [Op("revit.context.document-changes", OpSubject.Document, OpTouches.Metadata,
        Does = "Check whether the document is unchanged since an exact SDK basis. Any change, including a save, or incomplete history returns false.",
        Cost = OpCost.Cheap)]
    private static DocumentChangesData Check(DocumentChangesRequest request, RevitDocument document) {
        if (request.Since?.Fence is null) return new(false);
        var since = request.Since.ToSdk();
        var interval = PeDocumentIdentity.ChangesSince(document.Value, since);
        var after = PeDocumentIdentity.Observe(document.Value);
        var history = DocumentIntervalPolicy.CheckInterval(interval, since, after);
        return new(!history.IsOpaque && interval.Changes.Count == 0);
    }
}
