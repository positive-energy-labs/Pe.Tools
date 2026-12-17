using System.Collections.Concurrent;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Rehearsal;

namespace Pe.Revit.Rehearsal;

/// <summary>
///     Records every rolled-back in-place rehearsal epoch per SDK document opening
///     (keyed by <c>(IncarnationId, OpenId)</c>, never <c>Document.GetHashCode()</c>).
///     <para>
///         MAP (J1): "Preserve conservative rollback invalidation until proven safe to narrow."
///         J1 arms 3 and 4 proved every rolled-back <c>TransactionGroup</c> advances SDK <c>Revision</c> (+3/+4)
///         with an opaque rollback entry, causing <c>SpaceWorld</c>, <c>RegionDeltas</c>, and <c>DocShadow</c> to
///         invalidate conservatively. This log records each rehearsal epoch's <c>(run, revisionBefore, revisionAfter, opaque)</c>
///         for observability and provenance without bypassing or narrowing cache invalidation.
///     </para>
/// </summary>
public static class RehearsalEpochLog {
    private const int MaxEpochsPerOpening = 64;
    private static readonly ConcurrentDictionary<(string IncarnationId, string OpenId), OpeningEpochs> Openings = new();

    private static (string IncarnationId, string OpenId) KeyOf(DocumentOpenFence fence) =>
        (fence.IncarnationId, fence.OpenId);

    public static void Record(RehearsalEpoch epoch) {
        var bucket = Openings.GetOrAdd(KeyOf(epoch.OpeningFence), static _ => new OpeningEpochs());
        bucket.Add(epoch);
    }

    public static IReadOnlyList<RehearsalEpoch> ForOpening(DocumentOpenFence fence) =>
        Openings.TryGetValue(KeyOf(fence), out var bucket) ? bucket.Snapshot() : [];

    public static RehearsalEpoch? Latest(DocumentOpenFence fence) =>
        Openings.TryGetValue(KeyOf(fence), out var bucket) ? bucket.Latest() : null;

    public static void Clear(DocumentOpenFence fence) =>
        _ = Openings.TryRemove(KeyOf(fence), out _);

    private sealed class OpeningEpochs {
        private readonly object _sync = new();
        private readonly Queue<RehearsalEpoch> _epochs = new();
        private RehearsalEpoch? _latest;

        public void Add(RehearsalEpoch epoch) {
            lock (this._sync) {
                this._epochs.Enqueue(epoch);
                this._latest = epoch;
                while (this._epochs.Count > MaxEpochsPerOpening)
                    _ = this._epochs.Dequeue();
            }
        }

        public IReadOnlyList<RehearsalEpoch> Snapshot() {
            lock (this._sync)
                return this._epochs.ToArray();
        }

        public RehearsalEpoch? Latest() {
            lock (this._sync)
                return this._latest;
        }
    }
}
