namespace Pe.Space;

public sealed class SpaceReplayCache {
    public const long DefaultMaxTriangles = 4_000_000;

    private readonly record struct CachedChunk(GeometryChunkRef Ref, DecodedGeometryChunk Decoded);

    private readonly BoundedTriangleCache<string, CachedChunk> _chunks;
    private readonly object _sync = new();

    public SpaceReplayCache(long maxTriangles = DefaultMaxTriangles) {
        if (maxTriangles < 1) throw new ArgumentOutOfRangeException(nameof(maxTriangles), "Capacity must be positive.");
        this._chunks = new(maxTriangles, c => Math.Max(1, c.Decoded.Triangles.Length));
    }

    public int ChunkCount { get { lock (this._sync) return this._chunks.Count; } }
    public long RetainedTriangles { get { lock (this._sync) return this._chunks.RetainedTriangles; } }
    public long Hits { get; private set; }
    public long Misses { get; private set; }

    public bool TryGetOrDecodeVerified(
        byte[] bytes,
        GeometryChunkRef expected,
        out DecodedGeometryChunk? chunk,
        out string? error
    ) {
        chunk = null;
        if (!SpaceGeometryChunkCodec.TryVerifyBytes(bytes, expected, out var actualSha, out error))
            return false;

        lock (this._sync) {
            if (this._chunks.TryGet(actualSha, out var cached) && MetadataMatches(cached.Ref, expected)) {
                this.Hits++;
                chunk = cached.Decoded;
                return true;
            }
        }

        if (!SpaceGeometryChunkCodec.DecodeVerifiedPayload(bytes, expected, out var decoded, out error) || decoded is null)
            return false;

        lock (this._sync) {
            this.Misses++;
            this._chunks.Put(actualSha, new CachedChunk(expected, decoded));
        }
        chunk = decoded;
        return true;
    }

    private static bool MetadataMatches(GeometryChunkRef a, GeometryChunkRef b) =>
        a.ByteLength == b.ByteLength
        && a.Precision == b.Precision
        && a.RowCount == b.RowCount
        && a.TriangleCount == b.TriangleCount
        && a.HasCurves == b.HasCurves
        && a.FormatVersion == b.FormatVersion;
}
