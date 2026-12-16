using Pe.Revit.Loader.Documents;
namespace Pe.Revit.Space;

internal sealed record TessellatedElement(string DocumentKey, long Epoch, long ElementId);
internal static class GeometryLedger {
    private static readonly Dictionary<string, HashSet<TessellatedElement>> Retained = new();
    private static readonly object Sync = new();
    /// <summary>beta.227: every document key closes when its native document dies, a link's on unload, reload or its last
    ///     host closing, so the closing key's own ids are all that go (SpaceGeometryLedgerLinksProofTests).</summary>
    /// <remarks>Session acquisition retires on its own route in <see cref="SpaceWorld.Wire" />, never through this ledger.</remarks>
    internal static void Closed(string key) {
        lock (Sync) Retained.Remove(key);
    }
    /// <summary>First save or SaveAs: the same native document, so its ids follow the new key the tracker will close.</summary>
    internal static void Renamed(string oldKey, string newKey) {
        lock (Sync) {
            if (!Retained.TryGetValue(oldKey, out var ids)) return;
            Retained.Remove(oldKey);
            if (!Retained.TryGetValue(newKey, out var into)) Retained[newKey] = into = [];
            into.UnionWith(ids.Select(id => id with { DocumentKey = newKey }));
        }
    }
    internal static void Touch(Element element) {
        var basis = PeDocumentIdentity.Observe(element.Document);
        var key = basis.Key.Value;
        var entry = new TessellatedElement(key, basis.Revision, element.Id.Value());
        lock (Sync) {
            if (!Retained.TryGetValue(key, out var ids)) Retained[key] = ids = [];
            ids.Add(entry);
        }
    }
    internal static HashSet<TessellatedElement> Snapshot(IEnumerable<string> documents) {
        lock (Sync) return documents.Distinct().SelectMany(key => Retained.TryGetValue(key, out var ids) ? ids : []).ToHashSet();
    }
    // Unknown/modified/nested families and curved runs retain full estimated cost: proving their
    // fallback needs geometry. A class filter alone does not justify a discount.
    internal sealed class Read(IReadOnlyList<ReachPlan> plans, bool overview = false) {
        private readonly HashSet<TessellatedElement> _before = Snapshot(plans.Select(p => p.Source.DocumentKey));
        internal GeometryCost Report() {
            var after = Snapshot(plans.Select(p => p.Source.DocumentKey));
            var sources = plans.Select(p => new GeometrySourceCost(p.Source.Doc.Title, p.Source.LinkInstanceId,
                p.Keep.Count, overview ? p.Keep.Count : 0, overview ? 0 : p.Keep.Count)).ToArray();
            return new GeometryCost(sources.Sum(p => p.Count), sources.Sum(p => p.Cost), sources,
                after.Except(this._before).Count(), after.Count);
        }
    }
}
