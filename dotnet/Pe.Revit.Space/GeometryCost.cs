using Pe.Revit.Loader.Documents;
namespace Pe.Revit.Space;

internal sealed record TessellatedElement(string DocumentKey, long Epoch, long ElementId);
public sealed record GeometrySourceCost(string Source, long? LinkInstanceId, int Count, int LoadOnlyCount, double Cost) {
    /// <summary>What this source's geometry pack served; null when the source read no pack.</summary>
    public GeometryReuse? Reuse { get; init; }
}
/// <summary>One source's geometry pack in one operation. Hits were served from disk; Misses were captured; Volatile elements
///     (no version, or this session's version) were captured and never stored. The tripwire re-read Sampled records before any
///     hit: Dead ones belong to a deleted or newer element version, and one Mismatched record discards the pack (Discarded).
///     Full: the pack reached its size limit, admitted nothing new and kept serving what it holds. Retired: most of the
///     tripwire's sample was dead, so the pack was deleted before any hit, to refill with live versions.</summary>
public sealed record GeometryReuse(int Hits, int Misses, int Appended, int Volatile, int Sampled, int Dead, int Mismatched, bool Discarded, bool Full, bool Retired) {
    public double TripwireMilliseconds { get; init; }
}
/// <summary>Acquisition evidence, not a memory cap. Native geometry remains allocated until document close.</summary>
public sealed record GeometryCost(int PlannedCount, double PlannedCost, IReadOnlyList<GeometrySourceCost> PerSource,
    int NewlyTessellatedCount, int CumulativeTessellatedCount);
// ponytail: counts, not ids - a detailed SA 7 read touches ~56k elements, several MiB past the 2 MiB Readings frame cap.

internal static class GeometryLedger {
    private static readonly Dictionary<string, HashSet<TessellatedElement>> Retained = new();
    private static readonly object Sync = new();
    /// <summary>beta.227: every document key closes when its native document dies, a link's on unload, reload or its last
    ///     host closing, so the closing key's own ids are all that go (SpaceGeometryLedgerLinksProofTests).</summary>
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
        var key = PeDocumentIdentity.KeyOf(element.Document).Value;
        var entry = new TessellatedElement(key, SpaceWorld.Epoch(element.Document), element.Id.Value());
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
                p.Keep.Count, overview ? p.Keep.Count : 0, overview ? 0 : p.Keep.Count) { Reuse = p.Source.Reuse }).ToArray();
            return new GeometryCost(sources.Sum(p => p.Count), sources.Sum(p => p.Cost), sources,
                after.Except(this._before).Count(), after.Count);
        }
    }
}
