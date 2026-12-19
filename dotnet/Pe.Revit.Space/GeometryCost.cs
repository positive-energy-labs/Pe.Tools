using System.Diagnostics;
using Pe.Shared.RevitData;

namespace Pe.Revit.Space;

internal sealed record TessellatedElement(string DocumentKey, long Epoch, long ElementId);
internal static class GeometryLedger {
    private static readonly Dictionary<string, HashSet<TessellatedElement>> Retained = new(StringComparer.Ordinal);
    private static readonly Dictionary<string, long> LatestEpoch = new(StringComparer.Ordinal);
    private static readonly object Sync = new();

    /// <summary>beta.227: every document key closes when its native document dies, a link's on unload, reload or its last
    ///     host closing, so the closing key's own ids are all that go (SpaceGeometryLedgerLinksProofTests).</summary>
    /// <remarks>Session acquisition retires on its own route in <see cref="SpaceWorld.Wire" />, never through this ledger.</remarks>
    internal static void Closed(string key) {
        lock (Sync) {
            Retained.Remove(key);
            LatestEpoch.Remove(key);
        }
    }

    /// <summary>First save or SaveAs: the same native document, so its ids follow the new key the tracker will close.</summary>
    internal static void Renamed(string oldKey, string newKey) {
        lock (Sync) {
            if (LatestEpoch.TryGetValue(oldKey, out var epoch)) {
                LatestEpoch.Remove(oldKey);
                if (!LatestEpoch.TryGetValue(newKey, out var existingEpoch) || epoch > existingEpoch)
                    LatestEpoch[newKey] = epoch;
            }
            if (!Retained.TryGetValue(oldKey, out var ids)) return;
            Retained.Remove(oldKey);
            if (!Retained.TryGetValue(newKey, out var into)) Retained[newKey] = into = [];
            into.UnionWith(ids.Select(id => id with { DocumentKey = newKey }));
        }
    }

    /// <summary>Validates one source document basis once per operation and prunes older epochs once per revision transition (Astra D8).</summary>
    internal static SourceLedger BeginSource(DocumentBasisRef basis) {
        var start = Stopwatch.GetTimestamp();
        var key = basis.Key;
        var epoch = basis.Revision;
        var pruned = 0;
        lock (Sync) {
            if (!Retained.TryGetValue(key, out var ids)) Retained[key] = ids = [];
            if (LatestEpoch.TryGetValue(key, out var prior) && epoch > prior) {
                pruned = ids.RemoveWhere(entry => entry.Epoch < epoch);
                LatestEpoch[key] = epoch;
            } else if (!LatestEpoch.ContainsKey(key)) {
                LatestEpoch[key] = epoch;
            }
        }
        var elapsedMs = (Stopwatch.GetTimestamp() - start) * (1000.0 / Stopwatch.Frequency);
        return new SourceLedger(key, epoch, pruned, elapsedMs);
    }

    /// <summary>Per-source ledger handle bound to an already-observed <see cref="DocumentBasisRef" />. Zero per-element SDK Observe calls.</summary>
    internal sealed class SourceLedger(string documentKey, long epoch, int prunedOnTransition, double beginMilliseconds) {
        internal string DocumentKey { get; } = documentKey;
        internal long Epoch { get; } = epoch;
        internal int PrunedOnTransition { get; } = prunedOnTransition;
        internal int Touches { get; private set; }
        internal double Milliseconds { get; private set; } = beginMilliseconds;

        internal void Touch(long elementId) {
            var start = Stopwatch.GetTimestamp();
            var entry = new TessellatedElement(this.DocumentKey, this.Epoch, elementId);
            lock (Sync) {
                if (!Retained.TryGetValue(this.DocumentKey, out var ids)) Retained[this.DocumentKey] = ids = [];
                ids.Add(entry);
            }
            this.Touches++;
            this.Milliseconds += (Stopwatch.GetTimestamp() - start) * (1000.0 / Stopwatch.Frequency);
        }
    }

    internal static HashSet<TessellatedElement> Snapshot(IEnumerable<string> documents) {
        lock (Sync) return documents.Distinct().SelectMany(key => Retained.TryGetValue(key, out var ids) ? ids : []).ToHashSet();
    }

    // Unknown/modified/nested families and curved runs retain full estimated cost: proving their
    // fallback needs geometry. A class filter alone does not justify a discount.
    internal sealed class Read(IReadOnlyList<ReachPlan> plans, bool overview = false) {
        private readonly HashSet<TessellatedElement> _before = Snapshot(plans.Select(p => p.Source.DocumentKey));
        private readonly string[] _keys = plans.Select(p => p.Source.DocumentKey).ToArray();
        private readonly GeometrySourceCost[] _sources = plans.Select(p => new GeometrySourceCost(p.Source.Doc.Title, p.Source.LinkInstanceId,
                p.Keep.Count, overview ? p.Keep.Count : 0, overview ? 0 : p.Keep.Count)).ToArray();
        internal GeometryCost Report() {
            var after = Snapshot(this._keys);
            var sources = this._sources;
            return new GeometryCost(sources.Sum(p => p.Count), sources.Sum(p => p.Cost), sources,
                after.Except(this._before).Count(), after.Count);
        }
    }
}
