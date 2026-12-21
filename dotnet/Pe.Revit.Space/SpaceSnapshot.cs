using System.IO;
using Pe.Revit.Loader.Documents;
using Pe.Shared.Product;

namespace Pe.Revit.Space;

internal sealed record CapturedElement(
    long ElementId,
    string UniqueId,
    string? Category,
    ObservationKey? Key,
    SpaceAcquisitionStore.LocalGeometry? Local,
    Acquisition Acquisition,
    long? CategoryId = null,
    HeightRole? HeightRole = null,
    SceneRun? Run = null,
    SceneOrientedBox? OrientedBox = null
);

internal static class SpaceSnapshot {
    internal sealed record Export(
        SpaceObservationSnapshot Snapshot,
        IReadOnlyList<EncodedGeometryChunk> Chunks
    );

    internal static Export Build(
        World world,
        SpatialEvidence evidence,
        SceneLevels? levels,
        IReadOnlyList<SpaceSearch> searches,
        IReadOnlyList<FocusReading>? focusReadings = null
    ) {
        var basis = world.EvidenceBasis;
        var focus = (focusReadings ?? []).Select(f => (f.Subject.Placement, f.Subject.SubjectUniqueId)).ToHashSet();
        var byKey = new Dictionary<ObservationKey, EncodedGeometryChunk>();
        var sources = new List<PlacedSourceSnapshot>(basis.Sources.Count);
        for (var index = 0; index < basis.Sources.Count; index++) {
            var observed = basis.Sources[index];
            var partition = world.Partitions.FirstOrDefault(p => p.Placement == observed.Placement);
            if (partition is null) {
                var unread = world.Unread.FirstOrDefault(u => u.PlacementChainUniqueId == observed.Placement.LinkUniqueId);
                sources.Add(new PlacedSourceSnapshot(index, SourceKind.RevitLink, observed.Placement, observed.DocumentKey, [],
                    unread?.LinkInstanceId, unread?.Name, null));
                continue;
            }
            var captured = new Dictionary<string, CapturedElement>(StringComparer.Ordinal);
            foreach (var c in partition.Captured)
                if (!captured.TryGetValue(c.UniqueId, out var seen) || (seen.Local is null && seen.Run is null && seen.OrientedBox is null))
                    captured[c.UniqueId] = c;
            var elements = new List<PlacedElementRef>();
            foreach (var subject in partition.Outcomes.GroupBy(a => a.SubjectUniqueId, StringComparer.Ordinal)) {
                var worst = subject.OrderBy(a => SpatialEvidenceRules.OutcomeSeverity(a.Outcome)).First();
                if (worst.Outcome == AcquisitionOutcome.Deferred && !focus.Contains((partition.Placement, subject.Key))) continue;
                captured.TryGetValue(subject.Key, out var c);
                var elementId = c?.ElementId ?? partition.Doc.GetElement(subject.Key)?.Id.Value() ?? 0;
                var hostBox = partition.KnownBox(subject.Key);
                var category = c?.Category;
                var categoryId = c?.CategoryId;
                var heightRole = c?.HeightRole;
                var run = c?.Run;
                var orientedBox = c?.OrientedBox;

                if (worst.Outcome != AcquisitionOutcome.Acquired || worst.Reason != AcquisitionReason.None) {
                    elements.Add(new PlacedElementRef(elementId, subject.Key, null, worst.Outcome, worst.Reason,
                        hostBox, category, categoryId, heightRole, run, orientedBox));
                    continue;
                }
                if (c?.Local is not { } local || c.Key is not { } key) {
                    elements.Add(new PlacedElementRef(elementId, subject.Key, null, AcquisitionOutcome.Partial, AcquisitionReason.None,
                        hostBox, category, categoryId, heightRole, run, orientedBox));
                    continue;
                }
                if (local.Rows.Length == 0) {
                    elements.Add(new PlacedElementRef(elementId, subject.Key, null, AcquisitionOutcome.Empty, AcquisitionReason.None,
                        hostBox, category, categoryId, heightRole, run, orientedBox));
                    continue;
                }
                if (!byKey.TryGetValue(key, out var chunk)) {
                    chunk = SpaceAcquisitionStore.GetOrEncodeChunk(
                        partition.SessionScope,
                        key,
                        category ?? local.Rows[0].Category,
                        local,
                        partition.CanUseSession);
                    byKey[key] = chunk;
                }
                elements.Add(new PlacedElementRef(elementId, subject.Key, chunk.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None,
                    hostBox, category ?? local.Rows[0].Category, categoryId, heightRole, run, orientedBox));
            }
            sources.Add(new PlacedSourceSnapshot(index, partition.Kind, observed.Placement, partition.DocumentKey, elements,
                partition.LinkInstanceId, partition.Doc.Title, PeDocumentIdentity.SourceOf(partition.Doc).Value));
        }
        var chunks = byKey.Values.GroupBy(c => c.Ref.Sha256).Select(g => g.First()).ToArray();
        var readings = focusReadings is { Count: > 0 } ? focusReadings : null;
        var snapshot = new SpaceObservationSnapshot(SpaceReplayProtocol.SchemaVersion, "", evidence.ObservedAt,
            SpaceReplayProtocol.DefaultRuleVersion, SpatialEvidence.HostInternalFt, basis, searches, evidence.Coverage, sources,
            chunks.Select(c => c.Ref).ToArray(), Levels: levels, FocusReadings: readings);
        return new Export(snapshot, chunks);
    }
}

public sealed class SpaceStaging : IDisposable {
    internal static string? RootOverride;
    internal static Action<string>? WriteFault;
    private static string Root => RootOverride ?? ProductRuntimeLayout.Current.Cache.ResolveModuleCachePath("space-staging");

    private readonly Dictionary<string, SpaceStagedFile> _chunks = new(StringComparer.Ordinal);
    private SpaceStagedFile? _snapshot;
    private SpaceStagedFile? _scene;
    private bool _completed;

    private SpaceStaging(string token, string folder) => (this.Token, this.Folder) = (token, folder);

    public string Token { get; }
    internal string Folder { get; }
    internal long ChunkBytes { get; private set; }

    public static SpaceStaging Begin() {
        var token = Guid.NewGuid().ToString("N");
        var folder = Path.Combine(Root, token);
        Directory.CreateDirectory(folder);
        return new SpaceStaging(token, folder);
    }

    internal void Append(EncodedGeometryChunk chunk) {
        if (this._snapshot is not null) throw new InvalidOperationException("The snapshot has already been sealed.");
        if (this._chunks.ContainsKey(chunk.Ref.Sha256)) return;
        if (this._chunks.Count == 0) Directory.CreateDirectory(Path.Combine(this.Folder, "chunks"));
        var relative = Path.Combine("chunks", chunk.Ref.Sha256 + ".pesg");
        File.WriteAllBytes(Path.Combine(this.Folder, relative), chunk.Bytes);
        WriteFault?.Invoke(relative);
        this._chunks.Add(chunk.Ref.Sha256, new SpaceStagedFile(chunk.Ref.Sha256, chunk.Bytes.LongLength));
        this.ChunkBytes += chunk.Bytes.LongLength;
    }

    internal void Snapshot(SpaceSnapshot.Export export, System.Threading.CancellationToken cancellation = default) {
        if (this._snapshot is not null) throw new InvalidOperationException("One snapshot per staging.");
        if (export.Chunks.Count == 0) Directory.CreateDirectory(Path.Combine(this.Folder, "chunks"));
        foreach (var chunk in export.Chunks) {
            cancellation.ThrowIfCancellationRequested();
            this.Append(chunk);
        }
        if (this._chunks.Count != export.Chunks.Count)
            throw new InvalidOperationException("Staged geometry disagrees with the final snapshot.");
        var snapshot = export.Snapshot with { ObservationId = this.Token };
        this._snapshot = this.WriteStreamed("snapshot.json", output => SpaceReplayProtocol.WriteJson(output, snapshot));
    }

    public SpaceStagedFile Scene(Action<Stream> write) {
        if (this._scene is not null) throw new InvalidOperationException("One scene per staging.");
        return this._scene = this.WriteStreamed("scene.psc1", write);
    }

    public SpaceStagingReceipt? Complete() {
        if (this._snapshot is null && this._scene is null) return null;
        this._completed = true;
        return new SpaceStagingReceipt(this.Token, this._snapshot, this._chunks.Values.ToArray(), this._scene);
    }

    public void Dispose() {
        if (this._completed) return;
        try { if (Directory.Exists(this.Folder)) Directory.Delete(this.Folder, true); }
        catch (Exception ex) { Serilog.Log.Debug(ex, "Space staging {Folder} kept; the host sweeps stale staging", this.Folder); }
    }

    private SpaceStagedFile WriteStreamed(string relative, Action<Stream> write) {
        var path = Path.Combine(this.Folder, relative);
        using (var output = File.Create(path)) write(output);
        WriteFault?.Invoke(relative);
        using (var input = File.OpenRead(path))
        using (var sha = System.Security.Cryptography.SHA256.Create())
            return new SpaceStagedFile(Hex(sha.ComputeHash(input)), new FileInfo(path).Length);
    }

    private static string Hex(byte[] hash) => BitConverter.ToString(hash).Replace("-", "").ToLowerInvariant();
}
