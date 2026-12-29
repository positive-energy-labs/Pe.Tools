using Pe.Revit.DocumentData.Families.Extraction;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.RevitData;
using RevitDocument = Pe.Revit.Operations.RevitDocument;

namespace Pe.Revit.Global.Services.Host;

internal static class DocumentChangeOps {
    [Op("revit.context.document-changes", OpSubject.Document, OpTouches.Metadata,
        Title = "Check whether a model changed since a reading", Finds = ["has the model changed", "is it still current", "stale", "changed since", "anything new"], Does = "Check whether the document or a named domain is unaffected since an exact SDK basis. Incomplete or opaque history always returns Unknown.",
        Cost = OpCost.Cheap)]
    private static DocumentChangesData Check(DocumentChangesRequest request, RevitDocument document) {
        if (request.Since?.Fence is null)
            return new DocumentChangesData(false, DocumentChangeVerdict.Unknown, null, "Missing SDK document basis.");
        var since = request.Since.ToSdk();
        var domain = request.Domain ?? DocumentChangeDomain.Any;
        if (domain == DocumentChangeDomain.Ducts)
            return DuctsRelevance.Check(document.Value, since);
        if (domain == DocumentChangeDomain.Families) {
            var families = FamiliesRelevance.Check(document.Value, since);
            var verdict = families.Verdict switch {
                FamiliesRelevanceVerdict.Unaffected => DocumentChangeVerdict.Unaffected,
                FamiliesRelevanceVerdict.Counts or FamiliesRelevanceVerdict.Authored => DocumentChangeVerdict.Affected,
                _ => DocumentChangeVerdict.Unknown
            };
            var unchanged = families.Verdict == FamiliesRelevanceVerdict.Unaffected
                && families.Span.Before == families.Span.After;
            return new DocumentChangesData(unchanged, verdict, families.Span, families.Reason);
        }
        var interval = document.Value.ChangesSince(since);
        var after = document.Value.CaptureBasis();
        return DocumentIntervalEvaluator.EvaluateAny(interval.ToPortable(), since.ToWire(), after.ToWire());
    }
}
