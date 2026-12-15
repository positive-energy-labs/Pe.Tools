using Pe.Revit.Documents;
using Pe.Revit.Loader.Documents;
namespace Pe.Revit.Space;

internal sealed record TessellatedElement(string DocumentKey, long Epoch, long ElementId);
internal static class GeometryLedger {
    // The native sequence never returns to an earlier epoch. Count old tessellations without
    // retaining a copy of the model's ids for every edit in a long-running document.
    private sealed class Counts {
        internal long Epoch;
        internal int Previous;
        internal HashSet<long> Current = [];
        internal int Total => this.Previous + this.Current.Count;
    }
    private static readonly Dictionary<string, Counts> Retained = new();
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
            if (Retained.TryGetValue(newKey, out var into)) {
                if (ids.Epoch == into.Epoch) {
                    ids.Current.UnionWith(into.Current);
                    ids.Previous += into.Previous;
                } else ids.Previous += into.Total;
            }
            Retained[newKey] = ids;
        }
    }
    /// <summary>An operation's one epoch for a source document, taken before it tessellates (World.InitializeSources). A new
    ///     epoch folds the earlier tessellations into the count; the same one keeps them current.</summary>
    internal static void Observe(string key, long epoch) {
        lock (Sync)
            if (!Retained.TryGetValue(key, out var ids) || ids.Epoch != epoch)
                Retained[key] = new Counts { Epoch = epoch, Previous = ids?.Total ?? 0 };
    }
    // Observed, an opening's epoch holds between edits and advances with each, so a standalone read after an edit
    // (idle link tripwire, OriginalCurves on an older world) is charged to the live epoch. Unobserved, every read
    // mints a new value: keep the operation's, or a re-touch counts twice and Snapshot drops earlier ids (SCT-26).
    // The standalone touches (Partition.PrewitnessOnIdle, Verbs.OriginalCurves) run only in the payload, where AppCore
    // wires observation before Space, so they read the live epoch. Two cases touch unobserved outside an operation and
    // join the last operation's epoch: a test inside SuspendForTest, and a dev script that loads its own Pe.Revit and
    // Pe.Revit.Space copy (observation never wired there). Counts only; the script's stay in its private ledger (SCT-45).
    internal static void Touch(Element element) {
        var document = element.Document;
        var key = PeDocumentIdentity.KeyOf(document).Value;
        long? live = DocumentChanges.Of(document) is null ? null : SpaceWorld.Epoch(document);
        var id = element.Id.Value();
        lock (Sync) {
            if (!Retained.TryGetValue(key, out var ids) || live is { } epoch && ids.Epoch != epoch)
                Retained[key] = ids = new Counts { Epoch = live ?? SpaceWorld.Epoch(document), Previous = ids?.Total ?? 0 };
            ids.Current.Add(id);
        }
    }
    // Current ids only, for inspection of native lifetime and link unload.
    internal static HashSet<TessellatedElement> Snapshot(IEnumerable<string> documents) {
        lock (Sync) return documents.Distinct().SelectMany(key => Retained.TryGetValue(key, out var ids)
            ? ids.Current.Select(id => new TessellatedElement(key, ids.Epoch, id)) : []).ToHashSet();
    }
    private static int Total(IReadOnlyList<ReachPlan> plans) {
        lock (Sync) return plans.Select(p => p.Source.DocumentKey).Distinct().Sum(key => Retained.TryGetValue(key, out var ids) ? ids.Total : 0);
    }
    // Unknown/modified/nested families and curved runs retain full estimated cost: proving their
    // fallback needs geometry. A class filter alone does not justify a discount.
    internal sealed class Read(IReadOnlyList<ReachPlan> plans, bool overview = false) {
        private readonly int _before = Total(plans);
        internal GeometryCost Report() {
            var after = Total(plans);
            var sources = plans.Select(p => new GeometrySourceCost(p.Source.Doc.Title, p.Source.LinkInstanceId,
                p.Keep.Count, overview ? p.Keep.Count : 0, overview ? 0 : p.Keep.Count) { Reuse = p.Source.Reuse }).ToArray();
            return new GeometryCost(sources.Sum(p => p.Count), sources.Sum(p => p.Cost), sources,
                Math.Max(0, after - this._before), after);
        }
    }
}
