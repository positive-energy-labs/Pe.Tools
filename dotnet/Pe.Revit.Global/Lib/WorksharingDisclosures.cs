using Pe.Shared.RevitData;

namespace Pe.Revit.Global.Lib;

public static class WorksharingDisclosures {
    public static WorksharingDisclosure? Disclose(Document doc, IEnumerable<long> ids, IEnumerable<string>? creates = null) {
        if (!doc.IsWorkshared) return null;
        var elements = ids.Distinct().Select(id => {
            var eid = id.ToElementId();
            var status = WorksharingUtils.GetCheckoutStatus(doc, eid, out var owner);
            return new WorksharedElement(
                id,
                doc.GetElement(eid)?.Name is { Length: > 0 } name ? name : $"element {id}",
                status switch {
                    CheckoutStatus.OwnedByCurrentUser => "owned",
                    CheckoutStatus.OwnedByOtherUser => "blocked",
                    _ => "borrows"
                },
                status == CheckoutStatus.OwnedByOtherUser ? owner : null);
        }).ToList();
        return new WorksharingDisclosure(doc.IsModelInCloud, elements, creates?.ToList() ?? []);
    }
}
