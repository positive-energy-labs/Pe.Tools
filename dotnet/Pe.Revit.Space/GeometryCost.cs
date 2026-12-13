using Pe.Revit.Loader.Documents;
namespace Pe.Revit.Space;

internal readonly record struct TessellatedElement(string DocumentKey, long ElementId);

internal static class GeometryLedger {
    // Native Revit tessellation retention is per (DocumentKey, ElementId), not per historical edit epoch.
    private static readonly Dictionary<string, HashSet<long>> Retained = new(StringComparer.OrdinalIgnoreCase);
    private static readonly object Sync = new();

    /// <summary>beta.227: every document key closes when its native document dies, a link's on unload, reload or its last
    ///     host closing, so the closing key's own ids are all that go (SpaceGeometryLedgerLinksProofTests).</summary>
    internal static void Closed(string key) {
        lock (Sync) Retained.Remove(key);
    }

    /// <summary>First save or SaveAs: the same native document, so its ids follow the new key the tracker will close.</summary>
    internal static void Renamed(string oldKey, string newKey) {
        if (string.Equals(oldKey, newKey, StringComparison.OrdinalIgnoreCase)) return;
        lock (Sync) {
            if (!Retained.TryGetValue(oldKey, out var ids)) return;
            Retained.Remove(oldKey);
            if (!Retained.TryGetValue(newKey, out var into)) Retained[newKey] = ids;
            else into.UnionWith(ids);
        }
    }

    internal static void Touch(Element element) =>
        Touch(PeDocumentIdentity.KeyOf(element.Document).Value, element.Id.Value());

    internal static void Touch(string documentKey, long elementId) {
        lock (Sync) {
            if (!Retained.TryGetValue(documentKey, out var ids)) Retained[documentKey] = ids = [];
            ids.Add(elementId);
        }
    }

    internal static HashSet<TessellatedElement> Snapshot(IEnumerable<string> documents) {
        lock (Sync) {
            var result = new HashSet<TessellatedElement>();
            foreach (var key in documents.Distinct(StringComparer.OrdinalIgnoreCase)) {
                if (!Retained.TryGetValue(key, out var ids)) continue;
                foreach (var id in ids) result.Add(new TessellatedElement(key, id));
            }
            return result;
        }
    }

    // Unknown/modified/nested families and curved runs retain full estimated cost: proving their
    // fallback needs geometry. A class filter alone does not justify a discount.
    internal sealed class Read(IReadOnlyList<ReachPlan> plans, bool overview = false) {
        private readonly HashSet<TessellatedElement> _before = Snapshot(plans.Select(p => p.Source.DocumentKey));

        internal GeometryCost Report() {
            var after = Snapshot(plans.Select(p => p.Source.DocumentKey));
            var newly = 0;
            foreach (var entry in after)
                if (!this._before.Contains(entry)) newly++;
            var sources = plans.Select(p => new GeometrySourceCost(p.Source.Doc.Title, p.Source.LinkInstanceId,
                p.Keep.Count, overview ? p.Keep.Count : 0, overview ? 0 : p.Keep.Count) { Reuse = p.Source.Reuse }).ToArray();
            return new GeometryCost(sources.Sum(p => p.Count), sources.Sum(p => p.Cost), sources, newly, after.Count);
        }
    }
}
