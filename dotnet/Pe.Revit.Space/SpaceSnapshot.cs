using System.IO;
using System.Text;
using Newtonsoft.Json;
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
    internal sealed record Export(SpaceObservationSnapshot Snapshot, IReadOnlyList<EncodedGeometryChunk> Chunks);

    /// <summary>Null when the acquisition searched no complete region: nothing is replayable, and nothing is claimed.</summary>
    internal static Export? From(World world, SpatialEvidence evidence, SceneLevels? levels = null) =>
        evidence.SearchedRegion is { } region
            ? Build(world, region, evidence.ObservedAt, evidence.Coverage, levels)
            : null;

    /// <summary>Builds a snapshot export for unified <see cref="SceneProjector" /> execution even when the scene did not
    ///     cover one complete region (focus-only or proximity); caller still stages <c>snapshot.json</c> only when
    ///     <c>evidence.SearchedRegion is not null</c>.</summary>
    internal static Export BuildForProjection(World world, SpatialEvidence evidence, SceneLevels? levels, Aabb projectionBounds) =>
        Build(world, evidence.SearchedRegion ?? world.AskedRegion(projectionBounds, curves: false),
            evidence.ObservedAt, evidence.Coverage, levels);

    private static Export Build(
        World world,
        SearchedRegion region,
        DateTime observedAt,
        IReadOnlyList<CoverageGap> coverage,
        SceneLevels? levels
    ) {
        var byKey = new Dictionary<ObservationKey, EncodedGeometryChunk>();
        var sources = new List<PlacedSourceSnapshot>(region.Sources.Count);
        for (var index = 0; index < region.Sources.Count; index++) {
            var observed = region.Sources[index];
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
                var worst = subject.OrderBy(Severity).First();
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
                elements.Add(new PlacedElementRef(elementId, subject.Key, chunk.Ref.Sha256, AcquisitionOutcome.Acquired, AcquisitionReason.None,
                    hostBox, category ?? local.Rows[0].Category, categoryId, heightRole, run, orientedBox));
            }
            sources.Add(new PlacedSourceSnapshot(index, partition.Kind, observed.Placement, partition.DocumentKey, elements,
                partition.LinkInstanceId, partition.Doc.Title, PeDocumentIdentity.SourceOf(partition.Doc).Value));
        }
        var chunks = byKey.Values.GroupBy(c => c.Ref.Sha256).Select(g => g.First()).ToArray();
        var snapshot = new SpaceObservationSnapshot(SpaceReplayProtocol.SchemaVersion, "", observedAt,
            SpaceReplayProtocol.DefaultRuleVersion, SpatialEvidence.HostInternalFt, region, coverage, sources,
            chunks.Select(c => c.Ref).ToArray(), Levels: levels);
        return new Export(snapshot, chunks);
    }

    // Same severity as World.EvidenceFor, with geometry preferred over an empty read of the same subject.
    private static int Severity(Acquisition a) => a.Outcome switch {
        AcquisitionOutcome.Failed => 0, AcquisitionOutcome.Partial => 1, AcquisitionOutcome.Deferred => 2,
        AcquisitionOutcome.Approximate => 3, AcquisitionOutcome.Acquired => 4, AcquisitionOutcome.Empty => 5, _ => 6
    };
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
    private static readonly UTF8Encoding Utf8 = new(encoderShouldEmitUTF8Identifier: false);
    private static string Root => RootOverride ?? ProductRuntimeLayout.Current.Cache.ResolveModuleCachePath("space-staging");

    private readonly List<SpaceStagedFile> _chunks = [];
    private SpaceStagedFile? _snapshot;
    private SpaceStagedFile? _scene;
    private bool _completed;

    private SpaceStaging(string token, string folder) => (this.Token, this.Folder) = (token, folder);

    public string Token { get; }
    internal string Folder { get; }

    public static SpaceStaging Begin() {
        var token = Guid.NewGuid().ToString("N");
        var folder = Path.Combine(Root, token);
        Directory.CreateDirectory(folder);
        return new SpaceStaging(token, folder);
    }

    /// <summary>Stages one replayable snapshot and its distinct chunks. The snapshot's id is the token; the host replaces it.</summary>
    internal void Snapshot(SpaceSnapshot.Export export) {
        if (this._snapshot is not null) throw new InvalidOperationException("One snapshot per staging.");
        Directory.CreateDirectory(Path.Combine(this.Folder, "chunks"));
        foreach (var chunk in export.Chunks) {
            var sha = SpaceGeometryChunkCodec.ComputeSha256Hex(chunk.Bytes);
            if (sha != chunk.Ref.Sha256 || chunk.Bytes.LongLength != chunk.Ref.ByteLength)
                throw new InvalidOperationException($"Chunk {chunk.Ref.Sha256} does not match its own bytes.");
            this._chunks.Add(this.Write(Path.Combine("chunks", sha + ".pesg"), chunk.Bytes));
        }
        var json = JsonConvert.SerializeObject(export.Snapshot with { ObservationId = this.Token }, SpaceReplayProtocol.CreateJsonSettings());
        this._snapshot = this.Write("snapshot.json", Utf8.GetBytes(json));
    }

    /// <summary>Streams the scene bytes into <c>scene.psc1</c> and returns their length and digest.</summary>
    public SpaceStagedFile Scene(Action<Stream> write) {
        if (this._scene is not null) throw new InvalidOperationException("One scene per staging.");
        var path = Path.Combine(this.Folder, "scene.psc1");
        using (var output = File.Create(path)) write(output);
        WriteFault?.Invoke("scene.psc1");
        using (var input = File.OpenRead(path))
        using (var sha = System.Security.Cryptography.SHA256.Create())
            this._scene = new SpaceStagedFile(Hex(sha.ComputeHash(input)), new FileInfo(path).Length);
        return this._scene;
    }

    /// <summary>A scratch file inside this staging, deleted with it; never named in the receipt.</summary>
    public string Scratch(string name) => Path.Combine(this.Folder, name);

    /// <summary>Null when nothing was staged; the folder is then deleted on dispose.</summary>
    public SpaceStagingReceipt? Complete() {
        if (this._snapshot is null && this._scene is null) return null;
        this._completed = true;
        return new SpaceStagingReceipt(this.Token, this._snapshot, this._chunks.ToArray(), this._scene);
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

    private static string Hex(byte[] hash) => BitConverter.ToString(hash).Replace("-", "").ToLowerInvariant();
}
