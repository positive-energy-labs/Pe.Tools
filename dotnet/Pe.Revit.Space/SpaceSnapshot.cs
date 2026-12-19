using System.IO;
using Pe.Revit.Loader.Documents;
using Pe.Shared.Product;

namespace Pe.Revit.Space;

/// <summary>One element an operation read: its outcome, whole source-local capture when it has one, and scene representation metadata.</summary>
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

/// <summary>
///     The immutable, replayable record of what one live acquisition actually searched (<see cref="SpaceObservationSnapshot" />),
///     taken from the operation's own world during that acquisition. Never inferred from visible rows, a union box or a later
///     lookup in evictable session memory. An element read without a whole source-local capture (inside a transaction)
///     is exported as <see cref="AcquisitionOutcome.Partial" />, so replay treats it as a gap.
/// </summary>
internal static class SpaceSnapshot {
    internal sealed record Export(
        SpaceObservationSnapshot Snapshot,
        IReadOnlyList<EncodedGeometryChunk> Chunks,
        IReadOnlyDictionary<string, DecodedGeometryChunk>? InMemoryChunks = null
    );

    /// <summary>Builds an immutable observation snapshot export from the operation's world.
    /// Every retainable capture (including overview and focus-only) exports its exact <paramref name="searches" />
    /// (empty for focus-only/no-context; never fabricating a fallback region) and <paramref name="focusReadings" />.
    /// Deferred context elements are counted in coverage, never listed as elements.</summary>
    internal static Export Build(
        World world,
        SpatialEvidence evidence,
        SceneLevels? levels,
        IReadOnlyList<SpaceSearch> searches,
        IReadOnlyList<FocusReading>? focusReadings = null,
        bool encodeChunks = true
    ) {
        var basis = world.EvidenceBasis;
        var focus = (focusReadings ?? []).Select(f => (f.Subject.Placement, f.Subject.SubjectUniqueId)).ToHashSet();
        var byKey = encodeChunks ? new Dictionary<ObservationKey, EncodedGeometryChunk>() : null;
        var inMemoryByKey = encodeChunks ? null : new Dictionary<ObservationKey, (string Id, DecodedGeometryChunk Chunk)>();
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
                // A deferred context element was never read: the placement's one deferral omission and counted coverage gap
                // stand for it, so it is no row (Chadds SA 7 detailed: 35,374 geometry-less rows were 11 MB). A focus subject
                // keeps its row, so the picture says it was not drawn rather than absent.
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
                string chunkId;
                if (byKey is not null) {
                    // One chunk per source-local element version, lazily memoized on the single SpaceAcquisitionStore entry.
                    if (!byKey.TryGetValue(key, out var chunk)) {
                        chunk = SpaceAcquisitionStore.GetOrEncodeChunk(
                            partition.SessionScope,
                            key,
                            category ?? local.Rows[0].Category,
                            local,
                            partition.CanUseSession);
                        byKey[key] = chunk;
                    }
                    chunkId = chunk.Ref.Sha256;
                } else {
                    // Direct in-memory picture projection skips PESG encode/SHA-256/decode.
                    if (!inMemoryByKey!.TryGetValue(key, out var entry)) {
                        entry = ($"mem-{inMemoryByKey.Count}", new DecodedGeometryChunk(
                            GeometryCoordinatePrecision.Float32,
                            local.Rows,
                            local.Triangles.Select(t => t.AsTriangle()).ToArray(),
                            false));
                        inMemoryByKey[key] = entry;
                    }
                    chunkId = entry.Id;
                }
                elements.Add(new PlacedElementRef(elementId, subject.Key, chunkId, AcquisitionOutcome.Acquired, AcquisitionReason.None,
                    hostBox, category ?? local.Rows[0].Category, categoryId, heightRole, run, orientedBox));
            }
            sources.Add(new PlacedSourceSnapshot(index, partition.Kind, observed.Placement, partition.DocumentKey, elements,
                partition.LinkInstanceId, partition.Doc.Title, PeDocumentIdentity.SourceOf(partition.Doc).Value));
        }
        var chunks = byKey is not null ? byKey.Values.GroupBy(c => c.Ref.Sha256).Select(g => g.First()).ToArray() : [];
        var inMemoryChunks = inMemoryByKey?.Values.ToDictionary(v => v.Id, v => v.Chunk, StringComparer.OrdinalIgnoreCase);
        var readings = focusReadings is { Count: > 0 } ? focusReadings : null;
        var snapshot = new SpaceObservationSnapshot(SpaceReplayProtocol.SchemaVersion, "", evidence.ObservedAt,
            SpaceReplayProtocol.DefaultRuleVersion, SpatialEvidence.HostInternalFt, basis, searches, evidence.Coverage, sources,
            chunks.Select(c => c.Ref).ToArray(), Levels: levels, FocusReadings: readings);
        return new Export(snapshot, chunks, inMemoryChunks);
    }
}

/// <summary>
///     One operation's private handoff folder under the host's state root (<c>cache/space-staging/&lt;token&gt;/</c>). Revit writes
///     <c>snapshot.json</c>, <c>chunks/&lt;sha&gt;.pesg</c> and <c>scene.psc1</c>, then returns a <see cref="SpaceStagingReceipt" />
///     naming each file's length and SHA-256. The host verifies, ingests, deletes the folder and strips the receipt. Disposing
///     an uncompleted staging (any exception or cancellation) deletes the folder, so an interrupted write leaves nothing.
///     The token is never a caller path: the host resolves it under its own root.
/// </summary>
public sealed class SpaceStaging : IDisposable {
    /// <summary>Set only by proofs, so a staging proof never writes into a real host's state root.</summary>
    internal static string? RootOverride;
    /// <summary>Set only by proofs: runs after each staged file lands (relative name), as a failed write would throw.</summary>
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

    /// <summary>Write a source-local version once even when several placements use it.
    /// No receipt is available until the one final snapshot binds the whole set.</summary>
    internal void Append(EncodedGeometryChunk chunk) {
        if (this._snapshot is not null) throw new InvalidOperationException("The snapshot has already been sealed.");
        if (this._chunks.ContainsKey(chunk.Ref.Sha256)) return;
        if (this._chunks.Count == 0) Directory.CreateDirectory(Path.Combine(this.Folder, "chunks"));
        var sha = SpaceGeometryChunkCodec.ComputeSha256Hex(chunk.Bytes);
        if (sha != chunk.Ref.Sha256 || chunk.Bytes.LongLength != chunk.Ref.ByteLength)
            throw new InvalidOperationException($"Chunk {chunk.Ref.Sha256} does not match its own bytes.");
        this._chunks.Add(sha, this.Write(Path.Combine("chunks", sha + ".pesg"), chunk.Bytes));
        this.ChunkBytes += chunk.Bytes.LongLength;
    }

    /// <summary>Stages one replayable snapshot and its distinct chunks. The snapshot's id is the token; the host replaces it.</summary>
    internal void Snapshot(SpaceSnapshot.Export export, System.Threading.CancellationToken cancellation = default) {
        if (this._snapshot is not null) throw new InvalidOperationException("One snapshot per staging.");
        if (export.Chunks.Count == 0) Directory.CreateDirectory(Path.Combine(this.Folder, "chunks"));
        foreach (var chunk in export.Chunks) {
            cancellation.ThrowIfCancellationRequested();
            this.Append(chunk);
        }
        if (this._chunks.Count != export.Chunks.Count)
            throw new InvalidOperationException("Staged geometry disagrees with the final snapshot.");
        // Streamed: a large capture never asks Revit's managed heap for the whole document as one string.
        var snapshot = export.Snapshot with { ObservationId = this.Token };
        this._snapshot = this.WriteStreamed("snapshot.json", output => SpaceReplayProtocol.WriteJson(output, snapshot));
    }

    /// <summary>Streams the scene bytes into <c>scene.psc1</c> and returns their length and digest.</summary>
    public SpaceStagedFile Scene(Action<Stream> write) {
        if (this._scene is not null) throw new InvalidOperationException("One scene per staging.");
        return this._scene = this.WriteStreamed("scene.psc1", write);
    }

    /// <summary>Null when nothing was staged; the folder is then deleted on dispose.</summary>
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

    private SpaceStagedFile Write(string relative, byte[] bytes) {
        File.WriteAllBytes(Path.Combine(this.Folder, relative), bytes);
        WriteFault?.Invoke(relative);
        return new SpaceStagedFile(SpaceGeometryChunkCodec.ComputeSha256Hex(bytes), bytes.LongLength);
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
