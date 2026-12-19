using System.Threading;

namespace Pe.Revit.Space;

/// <summary>Private state between bridge calls. Only managed data may cross a hold. A native document,
/// element, transform, collector or callback would outlive the Revit API context that supplied it.</summary>
internal sealed class SceneAcquisition {
    internal sealed record Source(string DocumentKey, long? LinkInstanceId, IfcLinkDiscoveryResult Ifc, Partition.SceneData Data);
    internal Dictionary<Placement, Source> Sources { get; } = [];
    internal Dictionary<Placement, SceneSourceRead> Reads { get; } = [];
    internal SceneAcquisitionCursor Cursor { get; set; } = null!;
    internal SceneLevels Levels { get; set; } = null!;
    internal GeometryLedger.Read Ledger { get; set; } = null!;
    internal DateTime ObservedAt { get; set; }
    internal Aabb PlannedBound { get; set; }
    internal Aabb? Crop { get; set; }
    internal IReadOnlyList<Aabb> Boxes { get; set; } = [];
    internal IReadOnlyList<IReadOnlyList<double>> Reach { get; set; } = [];
    internal IReadOnlyList<long> RequestedIds { get; set; } = [];
    internal List<FocusReading> FocusReadings { get; } = [];
    internal List<SceneUnavailableElement> Unavailable { get; } = [];
    internal List<SubjectExclusion> Focus { get; } = [];
    internal SceneFocusIndex FocusIndex { get; set; } = null!;
    internal SceneFocusIndex RunIndex { get; set; } = null!;
    internal Bvh<Triangle3>? Proximity { get; set; }
    internal int FocusTriangles { get; set; }
    internal int ProjectedTriangles { get; set; }
    internal int Limited { get; set; }
    internal string? Limit { get; set; }
    internal int TotalTriangles { get; set; }
    internal bool GeometryRead { get; set; }
    internal bool SessionHit { get; set; }

    private readonly Dictionary<Placement, int> _staged = [];

    internal void StageNew(World world, SpaceStaging staging, CancellationToken cancellation) {
        foreach (var p in world.Partitions) {
            for (var i = this._staged.GetValueOrDefault(p.Placement); i < p.Captured.Count; i++) {
                cancellation.ThrowIfCancellationRequested();
                var row = p.Captured[i];
                if (row is { Acquisition: { Outcome: AcquisitionOutcome.Acquired, Reason: AcquisitionReason.None },
                        Local: { Rows.Length: > 0 } local, Key: { } key })
                    staging.Append(SpaceAcquisitionStore.GetOrEncodeChunk(p.SessionScope, key,
                        row.Category ?? local.Rows[0].Category, local, p.CanUseSession));
            }
            this._staged[p.Placement] = p.Captured.Count;
        }
    }

    internal void Rebind(World world, SceneRequest request) {
        this.Cursor.RequireSameRead(request, world.EvidenceBasis);
        foreach (var p in world.Partitions) {
            var saved = this.Sources[p.Placement];
            // The public source reading deliberately excludes private IFC discovery.
            if (saved.LinkInstanceId != p.LinkInstanceId || saved.Ifc with {
                    AuthoritativeIfcToLinkTransform = p.DirectIfc.AuthoritativeIfcToLinkTransform
                } != p.DirectIfc || !(saved.Ifc.AuthoritativeIfcToLinkTransform ?? [])
                    .SequenceEqual(p.DirectIfc.AuthoritativeIfcToLinkTransform ?? []))
                throw new InvalidOperationException("The link binding changed. Start a new capture.");
            p.Data = saved.Data;
        }
        world.BuiltUtc = this.ObservedAt;
        world.Acquisition = this.Ledger;
    }
}

internal static partial class SpaceAcquisitionStore {
    // Only a yielded read has a ticket. Taking it removes it before doing any work, so a replay,
    // a failed validation or a racing retry cannot publish the same operation twice.
    private sealed record PendingRead(SceneAcquisition Plan, SpaceStaging Staging, Timer Expiry);
    private static readonly Dictionary<string, PendingRead> Pending = new(StringComparer.Ordinal);

    internal static string Suspend(SceneAcquisition plan, SpaceStaging staging) {
        var token = Guid.NewGuid().ToString("N");
        lock (Sync) {
            if (Pending.Count >= 8) throw new InvalidOperationException("Too many unfinished scene reads.");
            // A stopped client can disappear between calls. Never pin its geometry or staging indefinitely.
            var expiry = new Timer(_ => Discard(token), null, TimeSpan.FromMinutes(1), Timeout.InfiniteTimeSpan);
            Pending.Add(token, new PendingRead(plan, staging, expiry));
        }
        return token;
    }

    internal static (SceneAcquisition Plan, SpaceStaging Staging) Resume(string token) {
        lock (Sync) {
            if (!Pending.TryGetValue(token, out var item))
                throw new InvalidOperationException("Scene continuation expired or already used. Start a new capture.");
            Pending.Remove(token);
            item.Expiry.Dispose();
            return (item.Plan, item.Staging);
        }
    }

    private static void Discard(string token) {
        PendingRead item;
        lock (Sync) {
            if (!Pending.TryGetValue(token, out item!)) return;
            Pending.Remove(token);
        }
        item.Expiry.Dispose();
        item.Staging.Dispose();
    }
}
