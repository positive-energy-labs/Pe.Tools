using System.Diagnostics;
using System.Numerics;
using System.Security.Cryptography;
using System.Text;
using Pe.Shared.RevitData;
using Pe.Space.Routing;

namespace Pe.Space;

/// <summary>Decoded source-local geometry chunk ready to be placed under one or more rigid transforms.</summary>
public sealed record DecodedGeometryChunk(
    GeometryCoordinatePrecision Precision,
    PrimRow[] Rows,
    Triangle3[] Triangles,
    bool HasCurves
);

/// <summary>Immutable binary geometry chunk plus its content-addressed metadata reference.</summary>
public sealed record EncodedGeometryChunk(byte[] Bytes, GeometryChunkRef Ref);

/// <summary>Deterministic little-endian binary codec (<c>PESG</c> v1) for source-local triangles, rows, and curves.
/// Shared by Revit producers and offline replay so both sides speak one immutable content-addressed format.</summary>
public static class SpaceGeometryChunkCodec {
    private const int MaxRowsPerChunk = 1_000_000;
    private const int MaxTrianglesPerChunk = 10_000_000;
    private const int MaxStringBytes = 1_048_576;
    private const int MaxExtrusionReasons = 1_024;
    private static readonly UTF8Encoding Utf8Strict = new(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true);

    public static string ComputeSha256Hex(byte[] bytes) {
        using var sha = SHA256.Create();
        var hash = sha.ComputeHash(bytes);
        var chars = new char[hash.Length * 2];
        const string Hex = "0123456789abcdef";
        for (var i = 0; i < hash.Length; i++) {
            chars[2 * i] = Hex[hash[i] >> 4];
            chars[(2 * i) + 1] = Hex[hash[i] & 0xF];
        }
        return new string(chars);
    }

    public static EncodedGeometryChunk Encode(
        ObservationKey key,
        string category,
        IReadOnlyList<PrimRow> localRows,
        IReadOnlyList<Triangle3> localTriangles,
        GeometryCoordinatePrecision precision = GeometryCoordinatePrecision.Float64
    ) {
        if (key is null) throw new ArgumentNullException(nameof(key));
        if (string.IsNullOrWhiteSpace(category)) throw new ArgumentException("Category is required.", nameof(category));
        if (localRows is null) throw new ArgumentNullException(nameof(localRows));
        if (localTriangles is null) throw new ArgumentNullException(nameof(localTriangles));
        if (localRows.Count > MaxRowsPerChunk)
            throw new ArgumentOutOfRangeException(nameof(localRows), "Chunk row count exceeds limit.");
        if (localTriangles.Count > MaxTrianglesPerChunk)
            throw new ArgumentOutOfRangeException(nameof(localTriangles), "Chunk triangle count exceeds limit.");

        var declaredTriangles = 0L;
        var hasCurves = false;
        foreach (var row in localRows) {
            if (row.Triangles < 0)
                throw new ArgumentException("Row triangle count cannot be negative.", nameof(localRows));
            declaredTriangles += row.Triangles;
            if (row.Kind == PrimKind.Curve2D) hasCurves = true;
            RequireFiniteBox(row.Box);
        }
        if (declaredTriangles != localTriangles.Count)
            throw new ArgumentException($"Row triangle sum ({declaredTriangles}) does not match triangle buffer length ({localTriangles.Count}).", nameof(localTriangles));

        using var ms = new MemoryStream();
        using (var w = new BinaryWriter(ms, Utf8Strict, leaveOpen: true)) {
            w.Write((byte)'P'); w.Write((byte)'E'); w.Write((byte)'S'); w.Write((byte)'G');
            w.Write((ushort)SpaceReplayProtocol.ChunkFormatVersion);
            w.Write(precision == GeometryCoordinatePrecision.Float32 ? (byte)1 : (byte)0);
            w.Write((byte)0); // reserved
            w.Write(localRows.Count);
            w.Write(localTriangles.Count);

            foreach (var row in localRows) {
                w.Write(row.ElementId);
                WriteString(w, row.UniqueId);
                WriteString(w, row.Category);
                w.Write((byte)row.Kind);
                w.Write((byte)row.HeightRole);
                w.Write(row.Box.MinX); w.Write(row.Box.MinY); w.Write(row.Box.MinZ);
                w.Write(row.Box.MaxX); w.Write(row.Box.MaxY); w.Write(row.Box.MaxZ);
                w.Write(row.Triangles);
                WriteNullableString(w, row.Layer);
                if (row.Extrusion is { } ext) {
                    if (!IsFinite(ext.MaxHeightFt))
                        throw new ArgumentException("Extrusion height must be finite.", nameof(localRows));
                    if (ext.Reasons.Count > MaxExtrusionReasons)
                        throw new ArgumentException("Too many extrusion reasons.", nameof(localRows));
                    w.Write((byte)1);
                    w.Write(ext.MaxHeightFt);
                    w.Write(ext.Reasons.Count);
                    foreach (var reason in ext.Reasons) WriteString(w, reason);
                } else {
                    w.Write((byte)0);
                }
            }

            foreach (var tri in localTriangles) {
                if (!tri.A.IsFinite || !tri.B.IsFinite || !tri.C.IsFinite)
                    throw new ArgumentException("Triangle vertices must be finite.", nameof(localTriangles));
                if (precision == GeometryCoordinatePrecision.Float32) {
                    WriteFloat3(w, tri.A);
                    WriteFloat3(w, tri.B);
                    WriteFloat3(w, tri.C);
                } else {
                    WriteDouble3(w, tri.A);
                    WriteDouble3(w, tri.B);
                    WriteDouble3(w, tri.C);
                }
            }
        }

        var bytes = ms.ToArray();
        var sha = ComputeSha256Hex(bytes);
        var chunkRef = new GeometryChunkRef(
            sha,
            bytes.LongLength,
            key,
            category,
            precision,
            localRows.Count,
            localTriangles.Count,
            hasCurves,
            SpaceReplayProtocol.ChunkFormatVersion);
        return new EncodedGeometryChunk(bytes, chunkRef);
    }

    public static bool TryDecodeVerified(
        byte[] bytes,
        GeometryChunkRef expected,
        out DecodedGeometryChunk? chunk,
        out string? error
    ) {
        chunk = null;
        error = null;
        if (bytes is null) { error = "Chunk bytes are null."; return false; }
        if (expected is null) { error = "Chunk reference is null."; return false; }
        if (expected.FormatVersion != SpaceReplayProtocol.ChunkFormatVersion) {
            error = $"Unsupported chunk format version {expected.FormatVersion}.";
            return false;
        }
        if (expected.ByteLength < 0 || bytes.LongLength != expected.ByteLength) {
            error = $"Chunk {expected.Sha256} byte length mismatch: expected {expected.ByteLength}, got {bytes.LongLength}.";
            return false;
        }
        var actualSha = ComputeSha256Hex(bytes);
        if (!string.Equals(actualSha, expected.Sha256, StringComparison.OrdinalIgnoreCase)) {
            error = $"Chunk SHA-256 mismatch: expected {expected.Sha256}, got {actualSha}.";
            return false;
        }

        try {
            using var ms = new MemoryStream(bytes, writable: false);
            using var r = new BinaryReader(ms, Utf8Strict, leaveOpen: false);
            if (bytes.Length < 16) { error = "Chunk header is truncated."; return false; }
            if (r.ReadByte() != (byte)'P' || r.ReadByte() != (byte)'E' || r.ReadByte() != (byte)'S' || r.ReadByte() != (byte)'G') {
                error = "Invalid chunk magic header.";
                return false;
            }
            var version = r.ReadUInt16();
            if (version != SpaceReplayProtocol.ChunkFormatVersion) {
                error = $"Unsupported binary chunk version {version}.";
                return false;
            }
            var precByte = r.ReadByte();
            var precision = precByte switch {
                0 => GeometryCoordinatePrecision.Float64,
                1 => GeometryCoordinatePrecision.Float32,
                _ => (GeometryCoordinatePrecision)(-1)
            };
            if (precision != expected.Precision) {
                error = $"Chunk precision byte {precByte} does not match expected {expected.Precision}.";
                return false;
            }
            var reserved = r.ReadByte();
            if (reserved != 0) { error = "Non-zero reserved byte in chunk header."; return false; }
            var rowCount = r.ReadInt32();
            var triCount = r.ReadInt32();
            if (rowCount < 0 || rowCount > MaxRowsPerChunk || rowCount != expected.RowCount) {
                error = $"Chunk row count mismatch: expected {expected.RowCount}, got {rowCount}.";
                return false;
            }
            if (triCount < 0 || triCount > MaxTrianglesPerChunk || triCount != expected.TriangleCount) {
                error = $"Chunk triangle count mismatch: expected {expected.TriangleCount}, got {triCount}.";
                return false;
            }

            var rows = new PrimRow[rowCount];
            var declaredTris = 0L;
            var hasCurves = false;
            for (var i = 0; i < rowCount; i++) {
                var elementId = r.ReadInt64();
                var uniqueId = ReadString(r);
                var category = ReadString(r);
                var kindByte = r.ReadByte();
                if (!Enum.IsDefined(typeof(PrimKind), (int)kindByte)) {
                    error = $"Invalid PrimKind {kindByte} in chunk row {i}.";
                    return false;
                }
                var kind = (PrimKind)kindByte;
                var heightRole = (HeightRole)r.ReadByte();
                var box = new Aabb(r.ReadDouble(), r.ReadDouble(), r.ReadDouble(), r.ReadDouble(), r.ReadDouble(), r.ReadDouble());
                if (!IsFiniteBox(box)) {
                    error = $"Non-finite row bounds in chunk row {i}.";
                    return false;
                }
                var rowTris = r.ReadInt32();
                if (rowTris < 0) {
                    error = $"Negative triangle count in chunk row {i}.";
                    return false;
                }
                declaredTris += rowTris;
                var layer = ReadNullableString(r);
                var hasExt = r.ReadByte();
                Extrusion? extrusion = null;
                if (hasExt == 1) {
                    var maxH = r.ReadDouble();
                    if (!IsFinite(maxH)) { error = $"Non-finite extrusion height in chunk row {i}."; return false; }
                    var reasonCount = r.ReadInt32();
                    if (reasonCount < 0 || reasonCount > MaxExtrusionReasons) {
                        error = $"Invalid extrusion reason count {reasonCount} in chunk row {i}.";
                        return false;
                    }
                    var reasons = new string[reasonCount];
                    for (var k = 0; k < reasonCount; k++) reasons[k] = ReadString(r);
                    extrusion = new Extrusion(maxH, reasons);
                } else if (hasExt != 0) {
                    error = $"Invalid extrusion flag {hasExt} in chunk row {i}.";
                    return false;
                }
                if (kind == PrimKind.Curve2D) hasCurves = true;
                rows[i] = new PrimRow(0, elementId, uniqueId, category, kind, box, rowTris, layer, extrusion, heightRole);
            }

            if (declaredTris != triCount) {
                error = $"Chunk row triangle sum ({declaredTris}) does not match header triangle count ({triCount}).";
                return false;
            }
            if (hasCurves != expected.HasCurves) {
                error = $"Chunk curve flag mismatch: expected {expected.HasCurves}, got {hasCurves}.";
                return false;
            }

            var stride = precision == GeometryCoordinatePrecision.Float32 ? 36L : 72L;
            var remaining = ms.Length - ms.Position;
            if (remaining != triCount * stride) {
                error = $"Chunk triangle payload length mismatch: expected {triCount * stride} bytes, got {remaining}.";
                return false;
            }

            var triangles = new Triangle3[triCount];
            var rowIdx = 0;
            var rowEnd = rowCount > 0 ? rows[0].Triangles : 0;
            for (var t = 0; t < triCount; t++) {
                while (rowIdx < rowCount && t >= rowEnd) {
                    rowIdx++;
                    if (rowIdx < rowCount) rowEnd += rows[rowIdx].Triangles;
                }
                if (precision == GeometryCoordinatePrecision.Float32) {
                    var a = new Vector3(r.ReadSingle(), r.ReadSingle(), r.ReadSingle());
                    var b = new Vector3(r.ReadSingle(), r.ReadSingle(), r.ReadSingle());
                    var c = new Vector3(r.ReadSingle(), r.ReadSingle(), r.ReadSingle());
                    var tri = Triangle3.FromPacked(a, b, c, rowIdx);
                    if (!tri.A.IsFinite || !tri.B.IsFinite || !tri.C.IsFinite) {
                        error = $"Non-finite float32 triangle vertex at index {t}.";
                        return false;
                    }
                    triangles[t] = tri;
                } else {
                    var a = new Vec3(r.ReadDouble(), r.ReadDouble(), r.ReadDouble());
                    var b = new Vec3(r.ReadDouble(), r.ReadDouble(), r.ReadDouble());
                    var c = new Vec3(r.ReadDouble(), r.ReadDouble(), r.ReadDouble());
                    if (!a.IsFinite || !b.IsFinite || !c.IsFinite) {
                        error = $"Non-finite float64 triangle vertex at index {t}.";
                        return false;
                    }
                    triangles[t] = new Triangle3(a, b, c, rowIdx);
                }
            }

            if (ms.Position != ms.Length) {
                error = "Chunk contains unexpected trailing bytes.";
                return false;
            }

            chunk = new DecodedGeometryChunk(precision, rows, triangles, hasCurves);
            return true;
        } catch (Exception ex) when (ex is EndOfStreamException or DecoderFallbackException or InvalidDataException) {
            error = $"Corrupt binary chunk payload: {ex.Message}";
            return false;
        }
    }

    private static bool IsFinite(double v) => !double.IsNaN(v) && !double.IsInfinity(v);

    private static bool IsFiniteBox(Aabb b) =>
        b == Aabb.Empty || (IsFinite(b.MinX) && IsFinite(b.MinY) && IsFinite(b.MinZ)
            && IsFinite(b.MaxX) && IsFinite(b.MaxY) && IsFinite(b.MaxZ));

    private static void RequireFiniteBox(Aabb b) {
        if (!IsFiniteBox(b)) throw new ArgumentException("Row bounds must be finite.", nameof(b));
    }

    private static void WriteDouble3(BinaryWriter w, Vec3 v) { w.Write(v.X); w.Write(v.Y); w.Write(v.Z); }
    private static void WriteFloat3(BinaryWriter w, Vec3 v) { w.Write((float)v.X); w.Write((float)v.Y); w.Write((float)v.Z); }

    private static void WriteString(BinaryWriter w, string value) {
        var bytes = Utf8Strict.GetBytes(value ?? string.Empty);
        if (bytes.Length > MaxStringBytes) throw new ArgumentException("Chunk string exceeds maximum length.");
        w.Write(bytes.Length);
        w.Write(bytes);
    }

    private static void WriteNullableString(BinaryWriter w, string? value) {
        if (value is null) { w.Write(-1); return; }
        WriteString(w, value);
    }

    private static string ReadString(BinaryReader r) {
        var len = r.ReadInt32();
        if (len < 0 || len > MaxStringBytes) throw new InvalidDataException($"Invalid chunk string length {len}.");
        var bytes = r.ReadBytes(len);
        if (bytes.Length != len) throw new EndOfStreamException("Unexpected end of stream reading chunk string.");
        return Utf8Strict.GetString(bytes);
    }

    private static string? ReadNullableString(BinaryReader r) {
        var len = r.ReadInt32();
        if (len == -1) return null;
        if (len < 0 || len > MaxStringBytes) throw new InvalidDataException($"Invalid nullable chunk string length {len}.");
        var bytes = r.ReadBytes(len);
        if (bytes.Length != len) throw new EndOfStreamException("Unexpected end of stream reading chunk string.");
        return Utf8Strict.GetString(bytes);
    }
}

/// <summary>Outcome of composing multiple compatible <see cref="SpaceObservationSnapshot" />s into one multi-region snapshot.</summary>
public sealed record SpaceSnapshotComposeResult(SpaceObservationSnapshot? Snapshot, SpaceReplayGap? Gap);

/// <summary>Portable offline spatial replay engine over immutable persisted observations and verified binary chunks.
/// Shared directly by <c>Pe.Space.Runner</c> (out-of-proc) and Revit C# scripts referencing <c>Pe.Space.dll</c> (in-proc).</summary>
public static class SpaceReplay {
    private sealed record PlacedElementData(
        PlacedElementRef Ref,
        int RowStart,
        int RowCount,
        int TriStart,
        int TriCount,
        Aabb? PlacedBox
    );

    private sealed record ReplayedSource(
        int Index,
        SourceKind Kind,
        Placement Placement,
        string DocumentKey,
        PrimRow[] Rows,
        int[] RowTriOffsets,
        Triangle3[] Triangles,
        IReadOnlyList<PlacedElementData> Elements,
        long? LinkInstanceId = null
    );

    /// <summary>
    ///     Composes compatible <see cref="SpaceObservationSnapshot" />s taken at the exact same host document,
    ///     opening fence, revision, rule version, source set, placement transforms, and open worksets into one
    ///     multi-region snapshot preserving every exact constituent <see cref="SearchedRegion" />.
    ///     Refuses incompatible bases, transforms, worksets, or conflicting chunk metadata.
    /// </summary>
    public static SpaceSnapshotComposeResult Compose(
        IReadOnlyList<SpaceObservationSnapshot> snapshots,
        string? composedObservationId = null
    ) {
        static SpaceSnapshotComposeResult Fail(
            SpaceReplayGapKind kind,
            string reason,
            RegionGap? regionGap = null,
            string? chunkSha = null,
            Placement? placement = null,
            string? subjectUniqueId = null
        ) => new(null, new SpaceReplayGap(kind, reason, regionGap, chunkSha, placement, subjectUniqueId));

        if (snapshots is null || snapshots.Count == 0)
            return Fail(SpaceReplayGapKind.InvalidSnapshot, "At least one observation snapshot is required for composition.");

        var first = snapshots[0];
        if (first is null || first.Region is null || first.SchemaVersion != SpaceReplayProtocol.SchemaVersion
            || first.Frame != SpatialEvidence.HostInternalFt || string.IsNullOrWhiteSpace(first.Region.HostDocumentKey)
            || first.Region.Sources is null || first.Region.Omissions is null || first.Region.Rules is null)
            return Fail(SpaceReplayGapKind.InvalidSnapshot, "Snapshot 0 is missing required schema, frame, or searched region fields.");

        if (snapshots.Count == 1) return new(first, null);

        var baseRegion = first.Region;
        var baseRuleVersion = string.IsNullOrWhiteSpace(first.RuleVersion)
            ? SpaceReplayProtocol.DefaultRuleVersion
            : first.RuleVersion;

        var constituentRegions = new List<SearchedRegion>();
        var omissions = new List<Omission>();
        var coverageGaps = new List<CoverageGap>();
        var chunksBySha = new Dictionary<string, GeometryChunkRef>(StringComparer.OrdinalIgnoreCase);
        var shaByKey = new Dictionary<ObservationKey, string>();

        var placementOrder = baseRegion.Sources.Select(s => s.Placement).ToList();
        var mergedElementsByPlacement = placementOrder.ToDictionary(
            p => p,
            _ => new Dictionary<string, PlacedElementRef>(StringComparer.Ordinal));
        var kindByPlacement = new Dictionary<Placement, SourceKind>();
        var docKeyByPlacement = new Dictionary<Placement, string?>();
        var linkIdByPlacement = new Dictionary<Placement, long?>();
        var nameByPlacement = new Dictionary<Placement, string?>();
        var sdkSourceByPlacement = new Dictionary<Placement, string?>();
        SceneLevels? mergedLevels = first.Levels;

        var latestObservedAt = first.ObservedAt;

        for (var sIdx = 0; sIdx < snapshots.Count; sIdx++) {
            var snap = snapshots[sIdx];
            if (snap is null || snap.Region is null || snap.SchemaVersion != SpaceReplayProtocol.SchemaVersion
                || snap.Frame != SpatialEvidence.HostInternalFt || string.IsNullOrWhiteSpace(snap.Region.HostDocumentKey)
                || snap.Region.Sources is null || snap.Region.Omissions is null || snap.Region.Rules is null)
                return Fail(SpaceReplayGapKind.InvalidSnapshot, $"Snapshot {sIdx} is missing required schema, frame, or searched region fields.");

            var r = snap.Region;
            if (r.HostDocumentKey != baseRegion.HostDocumentKey)
                return Fail(SpaceReplayGapKind.OtherDocument,
                    $"Snapshot {sIdx} targets document '{r.HostDocumentKey}', expected '{baseRegion.HostDocumentKey}'.",
                    RegionGap.OtherDocument);
            if (r.Fence != baseRegion.Fence)
                return Fail(SpaceReplayGapKind.OtherOpening,
                    $"Snapshot {sIdx} targets a different opening fence than snapshot 0.",
                    RegionGap.OtherOpening);
            if (r.Revision != baseRegion.Revision)
                return Fail(SpaceReplayGapKind.IncompatibleRevision,
                    $"Snapshot {sIdx} revision {r.Revision} does not match snapshot 0 revision {baseRegion.Revision}.",
                    RegionGap.IncompleteInterval);
            var ruleVersion = string.IsNullOrWhiteSpace(snap.RuleVersion)
                ? SpaceReplayProtocol.DefaultRuleVersion
                : snap.RuleVersion;
            if (ruleVersion != baseRuleVersion)
                return Fail(SpaceReplayGapKind.IncompatibleRevision,
                    $"Snapshot {sIdx} rule version '{ruleVersion}' does not match '{baseRuleVersion}'.",
                    RegionGap.IncompleteInterval);
            if (!SourceObservations.SameSources(r.Sources, baseRegion.Sources))
                return Fail(SpaceReplayGapKind.IncompatibleRevision,
                    $"Snapshot {sIdx} sources, transforms, availability, worksets, or revisions do not match snapshot 0.",
                    RegionGap.IncompleteInterval);
            if (r.Rules.Representation != baseRegion.Rules.Representation)
                return Fail(SpaceReplayGapKind.BroaderRules,
                    $"Snapshot {sIdx} representation '{r.Rules.Representation}' does not match '{baseRegion.Rules.Representation}'.",
                    RegionGap.BroaderRules);

            if (snap.ObservedAt > latestObservedAt) latestObservedAt = snap.ObservedAt;
            mergedLevels ??= snap.Levels;

            var snapRegions = snap.Regions is { Count: > 0 } ? snap.Regions : [r];
            foreach (var sub in snapRegions) {
                if (sub is null || sub.Sources is null || sub.Omissions is null || sub.Rules is null)
                    return Fail(SpaceReplayGapKind.InvalidSnapshot, $"Snapshot {sIdx} contains a null constituent region.");
                if (sub.HostDocumentKey != baseRegion.HostDocumentKey)
                    return Fail(SpaceReplayGapKind.OtherDocument, $"Snapshot {sIdx} constituent region targets another document.", RegionGap.OtherDocument);
                if (sub.Fence != baseRegion.Fence)
                    return Fail(SpaceReplayGapKind.OtherOpening, $"Snapshot {sIdx} constituent region targets another opening.", RegionGap.OtherOpening);
                if (sub.Revision != baseRegion.Revision || !SourceObservations.SameSources(sub.Sources, baseRegion.Sources))
                    return Fail(SpaceReplayGapKind.IncompatibleRevision, $"Snapshot {sIdx} constituent region sources or revision do not match.", RegionGap.IncompleteInterval);
                constituentRegions.Add(sub);
                omissions.AddRange(sub.Omissions);
            }
            omissions.AddRange(r.Omissions);
            if (snap.Coverage is not null) coverageGaps.AddRange(snap.Coverage);

            foreach (var chunk in snap.Chunks ?? []) {
                if (string.IsNullOrWhiteSpace(chunk.Sha256))
                    return Fail(SpaceReplayGapKind.InvalidSnapshot, $"Snapshot {sIdx} contains a chunk with empty SHA-256.");
                var sha = chunk.Sha256.ToLowerInvariant();
                if (chunksBySha.TryGetValue(sha, out var existingChunk)) {
                    if (existingChunk.ByteLength != chunk.ByteLength
                        || existingChunk.Key != chunk.Key
                        || existingChunk.Precision != chunk.Precision
                        || existingChunk.RowCount != chunk.RowCount
                        || existingChunk.TriangleCount != chunk.TriangleCount
                        || existingChunk.HasCurves != chunk.HasCurves
                        || existingChunk.FormatVersion != chunk.FormatVersion)
                        return Fail(SpaceReplayGapKind.InvalidSnapshot, $"Conflicting chunk metadata for digest '{sha}'.", chunkSha: sha);
                } else {
                    if (shaByKey.TryGetValue(chunk.Key, out var otherSha) && !string.Equals(otherSha, sha, StringComparison.OrdinalIgnoreCase))
                        return Fail(SpaceReplayGapKind.InvalidSnapshot,
                            $"ObservationKey '{chunk.Key.SourceDocumentKey}/{chunk.Key.UniqueId}' maps to conflicting chunk digests '{otherSha}' and '{sha}'.",
                            chunkSha: sha);
                    chunksBySha[sha] = chunk;
                    shaByKey[chunk.Key] = sha;
                }
            }

            var snapSources = snap.Sources ?? [];
            if (snapSources.Count != baseRegion.Sources.Count)
                return Fail(SpaceReplayGapKind.InvalidSnapshot, $"Snapshot {sIdx} source count ({snapSources.Count}) does not match region source count ({baseRegion.Sources.Count}).");

            var seenPlacements = new HashSet<Placement>();
            foreach (var src in snapSources) {
                if (!seenPlacements.Add(src.Placement))
                    return Fail(SpaceReplayGapKind.InvalidSnapshot, $"Snapshot {sIdx} contains duplicate placement '{FormatPlacement(src.Placement)}'.", placement: src.Placement);
                if (!mergedElementsByPlacement.TryGetValue(src.Placement, out var bySubject))
                    return Fail(SpaceReplayGapKind.InvalidSnapshot, $"Snapshot {sIdx} references unknown placement '{FormatPlacement(src.Placement)}'.", placement: src.Placement);
                if (kindByPlacement.TryGetValue(src.Placement, out var existingKind) && existingKind != src.Kind)
                    return Fail(SpaceReplayGapKind.InvalidSnapshot, $"Snapshot {sIdx} source kind mismatch on placement '{FormatPlacement(src.Placement)}'.", placement: src.Placement);
                if (docKeyByPlacement.TryGetValue(src.Placement, out var existingDoc) && existingDoc != src.DocumentKey)
                    return Fail(SpaceReplayGapKind.InvalidSnapshot, $"Snapshot {sIdx} document key mismatch on placement '{FormatPlacement(src.Placement)}'.", placement: src.Placement);
                kindByPlacement[src.Placement] = src.Kind;
                docKeyByPlacement[src.Placement] = src.DocumentKey;
                if (src.LinkInstanceId is not null) linkIdByPlacement[src.Placement] = src.LinkInstanceId;
                if (!string.IsNullOrEmpty(src.Name)) nameByPlacement[src.Placement] = src.Name;
                if (!string.IsNullOrEmpty(src.SdkSource)) sdkSourceByPlacement[src.Placement] = src.SdkSource;

                foreach (var el in src.Elements ?? []) {
                    if (string.IsNullOrWhiteSpace(el.SubjectUniqueId))
                        return Fail(SpaceReplayGapKind.InvalidSnapshot, $"Snapshot {sIdx} has empty SubjectUniqueId.", placement: src.Placement);
                    if (bySubject.TryGetValue(el.SubjectUniqueId, out var prev)) {
                        if (prev.ElementId != el.ElementId)
                            return Fail(SpaceReplayGapKind.InvalidSnapshot,
                                $"Conflicting ElementId for '{el.SubjectUniqueId}' on placement '{FormatPlacement(src.Placement)}'.",
                                placement: src.Placement, subjectUniqueId: el.SubjectUniqueId);
                        if (prev.Outcome == AcquisitionOutcome.Acquired && el.Outcome == AcquisitionOutcome.Acquired
                            && !string.Equals(prev.ChunkSha256, el.ChunkSha256, StringComparison.OrdinalIgnoreCase))
                            return Fail(SpaceReplayGapKind.InvalidSnapshot,
                                $"Conflicting chunk digest for '{el.SubjectUniqueId}' on placement '{FormatPlacement(src.Placement)}'.",
                                chunkSha: el.ChunkSha256, placement: src.Placement, subjectUniqueId: el.SubjectUniqueId);

                        var chosen = OutcomeSeverity(el.Outcome) < OutcomeSeverity(prev.Outcome) ? el : prev;
                        var box = prev.HostBox is { } pb && el.HostBox is { } eb
                            ? pb.Union(eb)
                            : prev.HostBox ?? el.HostBox;
                        bySubject[el.SubjectUniqueId] = chosen with {
                            HostBox = box,
                            Category = chosen.Category ?? prev.Category ?? el.Category,
                            CategoryId = chosen.CategoryId ?? prev.CategoryId ?? el.CategoryId,
                            HeightRole = chosen.HeightRole ?? prev.HeightRole ?? el.HeightRole,
                            Run = chosen.Run ?? prev.Run ?? el.Run,
                            OrientedBox = chosen.OrientedBox ?? prev.OrientedBox ?? el.OrientedBox
                        };
                    } else {
                        bySubject[el.SubjectUniqueId] = el;
                    }
                }
            }
        }

        var boxes = constituentRegions.Select(r => r.Reach).ToArray();
        var unionReach = boxes.Aggregate(Aabb.Empty, static (acc, b) => acc.Union(b));

        var commonSources = constituentRegions
            .Select(r => r.Rules.Sources)
            .Aggregate((a, b) => a.Where(b.Contains).Distinct().ToArray());
        var commonKinds = constituentRegions
            .Select(r => r.Rules.Kinds)
            .Aggregate((a, b) => a.Where(b.Contains).Distinct().ToArray());
        // An empty Categories/Layers list means unrestricted, so disjoint restrictions must never collapse to [].
        var restrictedCategories = constituentRegions.Select(r => r.Rules.Categories).Where(c => c.Count > 0).ToList();
        IReadOnlyList<string> commonCategories = restrictedCategories.Count == 0
            ? []
            : restrictedCategories.Aggregate((a, b) => a.Where(c => b.Contains(c, StringComparer.OrdinalIgnoreCase))
                .Distinct(StringComparer.OrdinalIgnoreCase).ToArray());
        if (restrictedCategories.Count > 0 && commonCategories.Count == 0)
            return Fail(SpaceReplayGapKind.BroaderRules, "Constituent regions restrict to disjoint categories.", RegionGap.BroaderRules);
        var restrictedLayers = constituentRegions.Select(r => r.Rules.Layers).Where(l => l.Count > 0).ToList();
        if (restrictedLayers.Any(l => !l.SequenceEqual(restrictedLayers[0])))
            return Fail(SpaceReplayGapKind.BroaderRules, "Constituent regions restrict to different layers.", RegionGap.BroaderRules);
        IReadOnlyList<string> commonLayers = restrictedLayers.Count == 0 ? [] : restrictedLayers[0];
        var commonExclusions = constituentRegions.SelectMany(r => r.Rules.Exclusions).Distinct().ToArray();
        // Regions is the sole coverage authority once composed: one reach box per constituent keeps the summary
        // Region structurally non-covering (CoversBox needs exactly one box), so a caller that drops Regions gets a Gap.
        IReadOnlyList<IReadOnlyList<double>> summaryReach =
            boxes.Select(b => (IReadOnlyList<double>)BoxCoverage.BoxCorners(b)).ToArray();

        var summaryRules = new Resolved(
            commonSources,
            commonCategories,
            commonKinds,
            commonLayers,
            commonExclusions,
            unionReach,
            summaryReach,
            baseRegion.Rules.Representation,
            constituentRegions.All(r => r.Rules.AcquisitionRequested));

        var summaryRegion = new SearchedRegion(
            baseRegion.HostDocumentKey,
            baseRegion.Fence,
            baseRegion.Revision,
            unionReach,
            summaryRules,
            omissions.Distinct().ToArray(),
            baseRegion.Sources);

        var mergedSources = new List<PlacedSourceSnapshot>(placementOrder.Count);
        for (var i = 0; i < placementOrder.Count; i++) {
            var placement = placementOrder[i];
            var elements = mergedElementsByPlacement[placement].Values
                .OrderBy(e => e.SubjectUniqueId, StringComparer.Ordinal)
                .ToArray();
            mergedSources.Add(new PlacedSourceSnapshot(
                i,
                kindByPlacement[placement],
                placement,
                docKeyByPlacement[placement],
                elements,
                linkIdByPlacement.TryGetValue(placement, out var lid) ? lid : null,
                nameByPlacement.TryGetValue(placement, out var nm) ? nm : null,
                sdkSourceByPlacement.TryGetValue(placement, out var sdk) ? sdk : null));
        }

        var idSeed = string.Join("|", snapshots.Select(s => s.ObservationId ?? string.Empty));
        var obsId = string.IsNullOrWhiteSpace(composedObservationId)
            ? SpaceGeometryChunkCodec.ComputeSha256Hex(Encoding.UTF8.GetBytes(idSeed))
            : composedObservationId!;

        var composed = new SpaceObservationSnapshot(
            SpaceReplayProtocol.SchemaVersion,
            obsId,
            latestObservedAt,
            baseRuleVersion,
            SpatialEvidence.HostInternalFt,
            summaryRegion,
            coverageGaps.Distinct().ToArray(),
            mergedSources,
            chunksBySha.Values.ToArray(),
            constituentRegions,
            mergedLevels);
        return new(composed, null);
    }

    private static int OutcomeSeverity(AcquisitionOutcome outcome) => outcome switch {
        AcquisitionOutcome.Failed => 0,
        AcquisitionOutcome.Partial => 1,
        AcquisitionOutcome.Deferred => 2,
        AcquisitionOutcome.Approximate => 3,
        AcquisitionOutcome.Acquired => 4,
        AcquisitionOutcome.Empty => 5,
        _ => 6
    };

    public static SpaceReplayResponse Execute(
        SpaceReplayRequest request,
        IReadOnlyDictionary<string, byte[]> chunks,
        CancellationToken cancellation = default
    ) => Execute(request, chunks, cache: null, stageScene: null, cancellation);

    /// <summary>
    ///     Single replay dispatcher shared by in-process callers, one-shot CLI, and persistent <c>--serve</c>.
    ///     When <paramref name="cache" /> is provided, chunk bytes are still SHA-256 verified before any cache reuse.
    ///     When <paramref name="stageScene" /> is provided, <see cref="SpaceReplayQuestionKind.Scene" /> streams PSC1
    ///     bytes into private host staging and attaches the receipt on <see cref="SceneEvidence.Staging" />.
    /// </summary>
    public static SpaceReplayResponse Execute(
        SpaceReplayRequest request,
        IReadOnlyDictionary<string, byte[]> chunks,
        SpaceReplayCache? cache,
        Func<Action<Stream>, (SpaceStagedFile File, SpaceStagingReceipt? Receipt)>? stageScene,
        CancellationToken cancellation = default
    ) {
        var clock = Stopwatch.StartNew();
        if (request is null) throw new ArgumentNullException(nameof(request));
        if (chunks is null) throw new ArgumentNullException(nameof(chunks));
        cancellation.ThrowIfCancellationRequested();

        var snapshot = request.Snapshot;
        if (snapshot is null || snapshot.Region is null)
            return InvalidSnapshotResponse(request, "Replay request is missing observation snapshot or searched region.", clock);

        if (request.AdditionalSnapshots is { Count: > 0 } additional) {
            var all = new List<SpaceObservationSnapshot>(1 + additional.Count) { snapshot };
            all.AddRange(additional);
            var composed = Compose(all);
            if (composed.Snapshot is null) {
                var baseProv = new SpaceReplayProvenance(
                    snapshot.ObservationId ?? string.Empty,
                    snapshot.ObservedAt,
                    snapshot.Region.HostDocumentKey ?? string.Empty,
                    snapshot.Region.Fence,
                    snapshot.Region.Revision,
                    string.IsNullOrWhiteSpace(snapshot.RuleVersion) ? SpaceReplayProtocol.DefaultRuleVersion : snapshot.RuleVersion,
                    snapshot.SchemaVersion,
                    snapshot.Region.Sources ?? []);
                return new SpaceReplayResponse(
                    SpaceReplayProtocol.SchemaVersion,
                    SpaceReplayStatus.Gap,
                    baseProv,
                    composed.Gap,
                    ReplayMs: clock.Elapsed.TotalMilliseconds);
            }
            snapshot = composed.Snapshot;
        }

        var region = snapshot.Region;
        var provenance = new SpaceReplayProvenance(
            snapshot.ObservationId ?? string.Empty,
            snapshot.ObservedAt,
            region.HostDocumentKey ?? string.Empty,
            region.Fence,
            region.Revision,
            string.IsNullOrWhiteSpace(snapshot.RuleVersion) ? SpaceReplayProtocol.DefaultRuleVersion : snapshot.RuleVersion,
            snapshot.SchemaVersion,
            region.Sources ?? []);

        SpaceReplayResponse Gap(
            SpaceReplayGapKind kind,
            string reason,
            RegionGap? regionGap = null,
            string? chunkSha = null,
            Placement? placement = null,
            string? subjectUniqueId = null
        ) => new(
            SpaceReplayProtocol.SchemaVersion,
            SpaceReplayStatus.Gap,
            provenance,
            new SpaceReplayGap(kind, reason, regionGap, chunkSha, placement, subjectUniqueId),
            ReplayMs: clock.Elapsed.TotalMilliseconds);

        if (request.SchemaVersion != SpaceReplayProtocol.SchemaVersion || snapshot.SchemaVersion != SpaceReplayProtocol.SchemaVersion)
            return Gap(SpaceReplayGapKind.InvalidSnapshot,
                $"Unsupported replay schema version (request={request.SchemaVersion}, snapshot={snapshot.SchemaVersion}, supported={SpaceReplayProtocol.SchemaVersion}).");

        if (string.IsNullOrWhiteSpace(snapshot.ObservationId) || snapshot.ObservedAt == default
            || snapshot.Frame != SpatialEvidence.HostInternalFt || string.IsNullOrWhiteSpace(region.HostDocumentKey)
            || region.Sources is null || region.Omissions is null || region.Rules is null)
            return Gap(SpaceReplayGapKind.InvalidSnapshot, "Observation snapshot is missing required identity, timestamp, frame, or region fields.");

        // Validate optional multi-region extent list against the primary region before evaluating any question.
        IReadOnlyList<SearchedRegion> effectiveRegions;
        if (snapshot.Regions is not null) {
            if (snapshot.Regions.Count == 0)
                return Gap(SpaceReplayGapKind.InvalidSnapshot, "Observation snapshot has an empty Regions list.");
            foreach (var sub in snapshot.Regions) {
                if (sub is null || sub.Sources is null || sub.Omissions is null || sub.Rules is null)
                    return Gap(SpaceReplayGapKind.InvalidSnapshot, "Observation snapshot contains an invalid constituent region.");
                if (sub.HostDocumentKey != region.HostDocumentKey)
                    return Gap(SpaceReplayGapKind.OtherDocument, "Constituent region targets a different host document.", RegionGap.OtherDocument);
                if (sub.Fence != region.Fence)
                    return Gap(SpaceReplayGapKind.OtherOpening, "Constituent region targets a different opening fence.", RegionGap.OtherOpening);
                if (sub.Revision != region.Revision || !SourceObservations.SameSources(sub.Sources, region.Sources))
                    return Gap(SpaceReplayGapKind.IncompatibleRevision, "Constituent region sources, transforms, worksets, or revision disagree with snapshot region.", RegionGap.IncompleteInterval);
                if (!region.Reach.Contains(sub.Reach))
                    return Gap(SpaceReplayGapKind.InvalidSnapshot, "Constituent region reach exceeds primary snapshot bounding reach.");
            }
            effectiveRegions = snapshot.Regions;
        } else {
            effectiveRegions = [region];
        }

        // 1. Caller expectations: refuse document/opening/revision/source mismatches explicitly (never mosaic revisions).
        if (request.ExpectedDocumentKey is not null && request.ExpectedDocumentKey != region.HostDocumentKey)
            return Gap(SpaceReplayGapKind.OtherDocument,
                $"Observation document '{region.HostDocumentKey}' does not match expected document '{request.ExpectedDocumentKey}'.",
                RegionGap.OtherDocument);

        if (request.ExpectedFence is not null && request.ExpectedFence != region.Fence)
            return Gap(SpaceReplayGapKind.OtherOpening,
                "Observation opening fence does not match expected opening.",
                RegionGap.OtherOpening);

        if (request.ExpectedRevision is { } expectedRevision && expectedRevision != region.Revision)
            return Gap(SpaceReplayGapKind.IncompatibleRevision,
                $"Observation revision {region.Revision} does not match expected revision {expectedRevision}.",
                RegionGap.IncompleteInterval);

        if (request.ExpectedSources is not null && !SourceObservations.SameSources(region.Sources, request.ExpectedSources))
            return Gap(SpaceReplayGapKind.IncompatibleRevision,
                "Observation sources, transforms, worksets, or revisions do not match expected sources.",
                RegionGap.IncompleteInterval);

        var question = request.Question;
        if (question is null)
            return Gap(SpaceReplayGapKind.UnsupportedQuestion, "Replay request has no question.");
        var isSceneQuestion = question.Kind == SpaceReplayQuestionKind.Scene;

        // 2. Source availability, basis completeness, and rigid-frame validation.
        // Clearance/routing/exploration questions fail closed on unloaded or nested sources;
        // scene projections keep missing sources visible and disclose them in Omissions & Completeness.
        if (!isSceneQuestion) {
            foreach (var source in region.Sources) {
                if (source.Availability != SceneSourceState.Loaded)
                    return Gap(SpaceReplayGapKind.UnloadedSource,
                        source.Revision.Reason == RevisionUnavailableReason.Nested
                            ? $"Source placement '{FormatPlacement(source.Placement)}' is a nested attached link that was not acquired; clearance is unknown."
                            : $"Source placement '{FormatPlacement(source.Placement)}' is {source.Availability}; unloaded or unavailable sources cannot certify clearance.",
                        placement: source.Placement);
            }
        }

        if (!SourceObservations.HasBasis(region.Sources, region.HostDocumentKey!, region.Revision, region.Fence))
            return Gap(SpaceReplayGapKind.IncompleteBasis,
                "Observation lacks complete SDK DocumentBasisRef, valid transforms, or unique placements across sources.",
                RegionGap.IncompleteInterval);

        var sourceFrames = new Dictionary<Placement, (SourceObservation Obs, Frame3 Frame)>(region.Sources.Count);
        foreach (var source in region.Sources) {
            if (!Frame3.TryFromMatrix(source.ToHost, out var frame) || !frame.IsRigid
                || (source.Placement.LinkUniqueId is null && !frame.IsIdentity))
                return Gap(SpaceReplayGapKind.InvalidSnapshot,
                    $"Source placement '{FormatPlacement(source.Placement)}' has a non-rigid or non-identity host transform.",
                    placement: source.Placement);
            sourceFrames[source.Placement] = (source, frame);
        }

        // 3. Normalize supplied chunk map and verify+decode every chunk ONCE per digest.
        var suppliedChunks = new Dictionary<string, byte[]>(chunks.Count, StringComparer.OrdinalIgnoreCase);
        foreach (var pair in chunks) {
            cancellation.ThrowIfCancellationRequested();
            if (string.IsNullOrWhiteSpace(pair.Key) || pair.Value is null)
                return Gap(SpaceReplayGapKind.CorruptChunk, "Supplied chunk table contains an empty key or null byte payload.");
            var normalized = pair.Key.ToLowerInvariant();
            if (suppliedChunks.ContainsKey(normalized))
                return Gap(SpaceReplayGapKind.CorruptChunk, $"Duplicate chunk digest '{normalized}' supplied in input.", chunkSha: normalized);
            suppliedChunks[normalized] = pair.Value;
        }

        var chunkRefs = new Dictionary<string, GeometryChunkRef>(StringComparer.OrdinalIgnoreCase);
        var decodedChunks = new Dictionary<string, DecodedGeometryChunk>(StringComparer.OrdinalIgnoreCase);
        foreach (var chunkRef in snapshot.Chunks ?? []) {
            cancellation.ThrowIfCancellationRequested();
            if (string.IsNullOrWhiteSpace(chunkRef.Sha256))
                return Gap(SpaceReplayGapKind.InvalidSnapshot, "Snapshot chunk metadata has an empty SHA-256 digest.");
            var sha = chunkRef.Sha256.ToLowerInvariant();
            if (chunkRefs.ContainsKey(sha))
                return Gap(SpaceReplayGapKind.InvalidSnapshot, $"Duplicate chunk metadata entry for digest '{sha}'.", chunkSha: sha);
            chunkRefs[sha] = chunkRef;
            if (!suppliedChunks.TryGetValue(sha, out var rawBytes))
                return Gap(SpaceReplayGapKind.MissingChunk, $"Required geometry chunk '{sha}' was not supplied.", chunkSha: sha);
            var decodedOk = cache is not null
                ? cache.TryGetOrDecodeVerified(rawBytes, chunkRef, out var decoded, out var decodeError)
                : SpaceGeometryChunkCodec.TryDecodeVerified(rawBytes, chunkRef, out decoded, out decodeError);
            if (!decodedOk)
                return Gap(SpaceReplayGapKind.CorruptChunk, decodeError ?? $"Chunk '{sha}' failed verification.", chunkSha: sha);
            decodedChunks[sha] = decoded!;
        }

        // Scene projection uses the verified snapshot & decoded chunks directly through SceneProjector (one geometry substrate).
        if (isSceneQuestion) {
            return ExecuteScene(snapshot, provenance, decodedChunks, question.Scene, stageScene, clock, Gap, cancellation);
        }

        // 4. Validate placement inventory and apply each placement transform ONCE via Geometry.cs.
        var snapshotSources = snapshot.Sources ?? [];
        if (snapshotSources.Count != region.Sources.Count)
            return Gap(SpaceReplayGapKind.InvalidSnapshot,
                $"Snapshot source count ({snapshotSources.Count}) does not match region source count ({region.Sources.Count}).");

        var seenPlacements = new HashSet<Placement>();
        var seenIndexes = new HashSet<int>();
        var replayedSources = new List<ReplayedSource>(snapshotSources.Count);
        var allAcquisitions = new List<Acquisition>();

        foreach (var src in snapshotSources) {
            cancellation.ThrowIfCancellationRequested();
            if (!seenIndexes.Add(src.SourceIndex) || !seenPlacements.Add(src.Placement)
                || !sourceFrames.TryGetValue(src.Placement, out var obsAndFrame))
                return Gap(SpaceReplayGapKind.InvalidSnapshot,
                    $"Snapshot source placement '{FormatPlacement(src.Placement)}' (index {src.SourceIndex}) does not match region sources.",
                    placement: src.Placement);

            var (obs, frame) = obsAndFrame;
            if ((src.Kind == SourceKind.Host) != (src.Placement.LinkUniqueId is null)
                || string.IsNullOrWhiteSpace(src.DocumentKey)
                || src.DocumentKey != obs.DocumentKey)
                return Gap(SpaceReplayGapKind.InvalidSnapshot,
                    $"Snapshot source kind or document key mismatch for placement '{FormatPlacement(src.Placement)}'.",
                    placement: src.Placement);

            var rows = new List<PrimRow>();
            var rowTriOffsets = new List<int>();
            var tris = new List<Triangle3>();
            var elements = new List<PlacedElementData>(src.Elements.Count);
            var seenSubjects = new HashSet<string>(StringComparer.Ordinal);

            foreach (var el in src.Elements) {
                cancellation.ThrowIfCancellationRequested();
                if (string.IsNullOrWhiteSpace(el.SubjectUniqueId) || !seenSubjects.Add(el.SubjectUniqueId))
                    return Gap(SpaceReplayGapKind.InvalidSnapshot,
                        $"Duplicate or empty subject UniqueId in placement '{FormatPlacement(src.Placement)}'.",
                        placement: src.Placement, subjectUniqueId: el.SubjectUniqueId);

                allAcquisitions.Add(new Acquisition(src.Placement, el.SubjectUniqueId, el.Outcome, el.Reason));

                if (el.Outcome == AcquisitionOutcome.Empty && el.Reason == AcquisitionReason.None) {
                    if (el.ChunkSha256 is not null)
                        return Gap(SpaceReplayGapKind.InvalidSnapshot,
                            $"Empty acquisition for '{el.SubjectUniqueId}' unexpectedly references chunk '{el.ChunkSha256}'.",
                            placement: src.Placement, subjectUniqueId: el.SubjectUniqueId);
                    elements.Add(new PlacedElementData(el, rows.Count, 0, tris.Count, 0, el.HostBox));
                    continue;
                }

                if (el.Outcome != AcquisitionOutcome.Acquired || el.Reason != AcquisitionReason.None) {
                    // Non-acquired/partial/failed element: never ignore; will gate reach below.
                    elements.Add(new PlacedElementData(el, rows.Count, 0, tris.Count, 0, el.HostBox));
                    continue;
                }

                if (string.IsNullOrWhiteSpace(el.ChunkSha256))
                    return Gap(SpaceReplayGapKind.MissingChunk,
                        $"Acquired element '{el.SubjectUniqueId}' is missing a chunk SHA-256 reference.",
                        placement: src.Placement, subjectUniqueId: el.SubjectUniqueId);

                var sha = el.ChunkSha256!.ToLowerInvariant();
                if (!chunkRefs.TryGetValue(sha, out var chunkRef) || !decodedChunks.TryGetValue(sha, out var decoded))
                    return Gap(SpaceReplayGapKind.MissingChunk,
                        $"Geometry chunk '{sha}' referenced by '{el.SubjectUniqueId}' is missing from snapshot chunks.",
                        chunkSha: sha, placement: src.Placement, subjectUniqueId: el.SubjectUniqueId);

                if (chunkRef.Key.SourceDocumentKey != obs.DocumentKey || chunkRef.Key.UniqueId != el.SubjectUniqueId)
                    return Gap(SpaceReplayGapKind.InvalidSnapshot,
                        $"Chunk '{sha}' identity ({chunkRef.Key.SourceDocumentKey}/{chunkRef.Key.UniqueId}) does not match placed element ({obs.DocumentKey}/{el.SubjectUniqueId}).",
                        chunkSha: sha, placement: src.Placement, subjectUniqueId: el.SubjectUniqueId);

                var rowStart = rows.Count;
                var triStart = tris.Count;
                var placed = frame.PlaceRows(decoded.Rows, decoded.Triangles, src.SourceIndex,
                    PlacementPrecision.Double, includeCurves: true, primOffset: rowStart);

                var elementBox = Aabb.Empty;
                var offset = triStart;
                foreach (var placedRow in placed.Rows) {
                    rows.Add(placedRow);
                    rowTriOffsets.Add(offset);
                    offset += placedRow.Triangles;
                    if (placedRow.Triangles > 0)
                        elementBox = elementBox.Union(placedRow.Box);
                }
                tris.AddRange(placed.Triangles);
                elements.Add(new PlacedElementData(el, rowStart, placed.Rows.Length, triStart, placed.Triangles.Length,
                    elementBox == Aabb.Empty ? el.HostBox : elementBox));
            }

            replayedSources.Add(new ReplayedSource(
                src.SourceIndex,
                src.Kind,
                src.Placement,
                src.DocumentKey!,
                rows.ToArray(),
                rowTriOffsets.ToArray(),
                tris.ToArray(),
                elements,
                src.LinkInstanceId));
        }

        // 5. Execute the requested question through canonical SearchedRegion & RouteCoverage gates.
        return question.Kind switch {
            SpaceReplayQuestionKind.Route => ExecuteRoute(snapshot, provenance, region, effectiveRegions, replayedSources, question.Route, clock, Gap, cancellation),
            SpaceReplayQuestionKind.Clearance => ExecuteClearance(snapshot, provenance, region, effectiveRegions, replayedSources, allAcquisitions, question.Clearance, clock, Gap, cancellation),
            SpaceReplayQuestionKind.Containment => ExecuteContainment(snapshot, provenance, region, effectiveRegions, replayedSources, allAcquisitions, question.Containment, clock, Gap, cancellation),
            SpaceReplayQuestionKind.Corridor => ExecuteCorridor(snapshot, provenance, region, effectiveRegions, replayedSources, allAcquisitions, question.Corridor, clock, Gap, cancellation),
            SpaceReplayQuestionKind.Census => ExecuteCensus(snapshot, provenance, region, effectiveRegions, replayedSources, allAcquisitions, question.Census, clock, Gap, cancellation),
            SpaceReplayQuestionKind.Slice => ExecuteSlice(snapshot, provenance, region, effectiveRegions, replayedSources, allAcquisitions, question.Slice, clock, Gap, cancellation),
            SpaceReplayQuestionKind.Probe => ExecuteProbe(snapshot, provenance, region, effectiveRegions, replayedSources, allAcquisitions, question.Probe, clock, Gap, cancellation),
            SpaceReplayQuestionKind.Sweep => ExecuteSweep(snapshot, provenance, region, effectiveRegions, replayedSources, allAcquisitions, question.Sweep, clock, Gap, cancellation),
            _ => Gap(SpaceReplayGapKind.UnsupportedQuestion, $"Unsupported replay question kind '{question.Kind}'.")
        };
    }

    private static SpaceReplayResponse ExecuteRoute(
        SpaceObservationSnapshot snapshot,
        SpaceReplayProvenance provenance,
        SearchedRegion region,
        IReadOnlyList<SearchedRegion> effectiveRegions,
        List<ReplayedSource> replayedSources,
        RouteRequest? routeRequest,
        Stopwatch clock,
        Func<SpaceReplayGapKind, string, RegionGap?, string?, Placement?, string?, SpaceReplayResponse> gap,
        CancellationToken cancellation
    ) {
        if (routeRequest is null)
            return gap(SpaceReplayGapKind.UnsupportedQuestion, "Route question requires a RouteRequest payload.", null, null, null, null);

        CorridorRouter router;
        try {
            router = new CorridorRouter(routeRequest);
        } catch (ArgumentException ex) {
            return gap(SpaceReplayGapKind.UnsupportedQuestion, ex.Message, null, null, null, null);
        }

        var corridor = router.Corridor;
        var sourceKinds = replayedSources.Select(s => s.Kind).Distinct().ToArray();
        var askedRules = new Resolved(
            sourceKinds,
            [],
            [PrimKind.Solid, PrimKind.Mesh],
            [],
            [],
            corridor,
            [BoxCoverage.BoxCorners(corridor)],
            "native-mesh",
            AcquisitionRequested: true);

        if (VerifyReachAndOmissions(snapshot, region, effectiveRegions, replayedSources, corridor, askedRules, gap) is { } coverageGap)
            return coverageGap;

        // Reconstruct exact corridor-scoped sources and SpatialEvidence ONLY AFTER proving full reach & zero omissions.
        var connectionSubjects = new HashSet<SubjectExclusion>();
        if (routeRequest.From.Connection is { } fromConn) connectionSubjects.Add(fromConn);
        if (routeRequest.To.Connection is { } toConn) connectionSubjects.Add(toConn);

        var routeSources = new List<RouteSource<Triangle3>>(replayedSources.Count);
        var queryAcquisitions = new List<Acquisition>();
        var survivingCategories = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        foreach (var src in replayedSources) {
            var keptRows = new List<PrimRow>();
            var keptTris = new List<Triangle3>();

            foreach (var el in src.Elements) {
                var subject = new SubjectExclusion(src.DocumentKey, src.Placement, el.Ref.SubjectUniqueId);
                if (el.Ref.Outcome == AcquisitionOutcome.Empty && el.Ref.Reason == AcquisitionReason.None) {
                    if (el.PlacedBox is null || el.PlacedBox.Value.Overlaps(corridor))
                        queryAcquisitions.Add(new Acquisition(src.Placement, el.Ref.SubjectUniqueId, el.Ref.Outcome, el.Ref.Reason));
                    continue;
                }

                // Only include mesh/solid rows overlapping the requested corridor (or named port connections).
                var includeElement = connectionSubjects.Contains(subject);
                var elementRows = new List<(PrimRow Row, int TriOffset)>();
                for (var r = el.RowStart; r < el.RowStart + el.RowCount; r++) {
                    var row = src.Rows[r];
                    if (row.Kind == PrimKind.Curve2D) continue;
                    if (includeElement || row.Box.Overlaps(corridor))
                        elementRows.Add((row, src.RowTriOffsets[r]));
                }

                if (elementRows.Count == 0) continue;

                queryAcquisitions.Add(new Acquisition(src.Placement, el.Ref.SubjectUniqueId, AcquisitionOutcome.Acquired, AcquisitionReason.None));
                foreach (var (row, triOffset) in elementRows) {
                    var prim = keptRows.Count;
                    keptRows.Add(row);
                    survivingCategories.Add(row.Category);
                    for (var t = triOffset; t < triOffset + row.Triangles; t++)
                        keptTris.Add(src.Triangles[t] with { Prim = prim });
                }
            }

            routeSources.Add(new RouteSource<Triangle3>(
                src.Index,
                src.Kind,
                src.Placement,
                src.DocumentKey,
                keptRows.ToArray(),
                keptTris.ToArray()));
        }

        var queryResolved = askedRules with { Categories = survivingCategories.OrderBy(c => c, StringComparer.OrdinalIgnoreCase).ToArray() };
        var queryRegion = new SearchedRegion(
            region.HostDocumentKey,
            region.Fence,
            region.Revision,
            corridor,
            askedRules,
            [],
            region.Sources);
        var queryEvidence = new SpatialEvidence(
            region.HostDocumentKey,
            region.Revision,
            snapshot.ObservedAt,
            SpatialEvidence.HostInternalFt,
            queryResolved,
            region.Sources,
            queryAcquisitions,
            []) {
            SearchedRegion = queryRegion,
            Reused = true,
            ObservationId = snapshot.ObservationId
        };

        var answer = router.Solve(queryEvidence, routeSources, () => queryEvidence.Sources, cancellation);
        return new SpaceReplayResponse(
            SpaceReplayProtocol.SchemaVersion,
            SpaceReplayStatus.Answered,
            provenance,
            Route: answer with { TotalMs = clock.Elapsed.TotalMilliseconds },
            ReplayMs: clock.Elapsed.TotalMilliseconds);
    }

    private static SpaceReplayResponse ExecuteClearance(
        SpaceObservationSnapshot snapshot,
        SpaceReplayProvenance provenance,
        SearchedRegion region,
        IReadOnlyList<SearchedRegion> effectiveRegions,
        List<ReplayedSource> replayedSources,
        List<Acquisition> allAcquisitions,
        SweepClearanceRequest? req,
        Stopwatch clock,
        Func<SpaceReplayGapKind, string, RegionGap?, string?, Placement?, string?, SpaceReplayResponse> gap,
        CancellationToken cancellation
    ) {
        if (req is null)
            return gap(SpaceReplayGapKind.UnsupportedQuestion, "Clearance question requires a SweepClearanceRequest payload.", null, null, null, null);
        return ExecuteSweepCore(snapshot, provenance, region, effectiveRegions, replayedSources, allAcquisitions,
            admitRegion: null, req.Polyline, req.WidthFt, req.HeightFt, req.ClearanceFt, req.Filter,
            asSweepKind: false, clock, gap, cancellation);
    }

    private static SpaceReplayResponse ExecuteSweep(
        SpaceObservationSnapshot snapshot,
        SpaceReplayProvenance provenance,
        SearchedRegion region,
        IReadOnlyList<SearchedRegion> effectiveRegions,
        List<ReplayedSource> replayedSources,
        List<Acquisition> allAcquisitions,
        SweepRequest? req,
        Stopwatch clock,
        Func<SpaceReplayGapKind, string, RegionGap?, string?, Placement?, string?, SpaceReplayResponse> gap,
        CancellationToken cancellation
    ) {
        if (req is null)
            return gap(SpaceReplayGapKind.UnsupportedQuestion, "Sweep question requires a SweepRequest payload.", null, null, null, null);
        if (!TryResolveBoxRegion(req.Region, out var admitBox, out var regionError))
            return gap(SpaceReplayGapKind.UnsupportedQuestion, regionError!, null, null, null, null);
        return ExecuteSweepCore(snapshot, provenance, region, effectiveRegions, replayedSources, allAcquisitions,
            admitBox, req.Polyline, req.WidthFt, req.HeightFt, req.ClearanceFt, req.Filter,
            asSweepKind: true, clock, gap, cancellation);
    }

    private static SpaceReplayResponse ExecuteSweepCore(
        SpaceObservationSnapshot snapshot,
        SpaceReplayProvenance provenance,
        SearchedRegion region,
        IReadOnlyList<SearchedRegion> effectiveRegions,
        List<ReplayedSource> replayedSources,
        List<Acquisition> allAcquisitions,
        Aabb? admitRegion,
        double[][]? polyline,
        double widthFt,
        double heightFt,
        double clearanceFt,
        FilterRequest? filterRequest,
        bool asSweepKind,
        Stopwatch clock,
        Func<SpaceReplayGapKind, string, RegionGap?, string?, Placement?, string?, SpaceReplayResponse> gap,
        CancellationToken cancellation
    ) {
        if (polyline is not { Length: >= 2 } || !TryReadPoints(polyline, out var points)
            || !IsPositive(widthFt) || !IsPositive(heightFt) || !IsNonNegative(clearanceFt))
            return gap(SpaceReplayGapKind.UnsupportedQuestion, "Sweep requires at least two finite points, positive width/height, and nonnegative clearance.", null, null, null, null);

        if (admitRegion is { } admit) {
            foreach (var p in points) {
                if (!admit.Contains(p))
                    return gap(SpaceReplayGapKind.UnsupportedQuestion,
                        $"Sweep point ({p.X:0.###}, {p.Y:0.###}, {p.Z:0.###}) lies outside the declared region.", null, null, null, null);
            }
        }

        Filter filter;
        try { filter = filterRequest?.ToFilter() ?? Filter.Default; }
        catch (Exception ex) { return gap(SpaceReplayGapKind.UnsupportedQuestion, $"Invalid filter: {ex.Message}", null, null, null, null); }

        var sweep = new SweepPath(points, widthFt, heightFt, clearanceFt);
        var askedRules = BuildAskedRules(region, replayedSources, filter, sweep.Scope, sweep.Reach);

        if (VerifyReachAndOmissions(snapshot, region, effectiveRegions, replayedSources, sweep.Scope, askedRules, gap) is { } coverageGap)
            return coverageGap;

        var activeSources = replayedSources.Where(s => filter.Wants(s.Kind)).ToList();
        var trees = activeSources.Select(s => Bvh<Triangle3>.Build(s.Triangles)).ToArray();

        var totalCandidates = 0;
        var totalExamined = 0;
        var totalSkipped = 0;
        var categories = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        foreach (var src in activeSources) {
            foreach (var row in src.Rows) {
                if (filter.Wants(row, src.DocumentKey, src.Placement)) {
                    totalCandidates++;
                    categories.Add(row.Category);
                } else {
                    totalSkipped++;
                }
            }
        }

        const int MaxObstructions = 64;
        var segments = new List<SweepSegment>(sweep.Segments.Count);
        var obstructionsBySubject = new Dictionary<SubjectExclusion, SweepObstruction>();

        void RecordObstruction(int segIdx, ReplayedSource src, PrimRow row, string verdict, double distFt, double[]? closestPoint, string surfaceObs) {
            var subject = new SubjectExclusion(src.DocumentKey, src.Placement, row.UniqueId);
            var rounded = Math.Round(distFt, 6);
            if (!obstructionsBySubject.TryGetValue(subject, out var prev) || rounded < prev.DistanceFt) {
                obstructionsBySubject[subject] = new SweepObstruction(
                    segIdx, subject, ToHandle(src, row), verdict, rounded, closestPoint, surfaceObs);
            }
        }

        for (var segIdx = 0; segIdx < sweep.Segments.Count; segIdx++) {
            cancellation.ThrowIfCancellationRequested();
            SurfaceHit? bestHit = null;
            ReplayedSource? bestSource = null;

            for (var sIdx = 0; sIdx < activeSources.Count; sIdx++) {
                var src = activeSources[sIdx];
                var hit = sweep.Nearest(segIdx, trees[sIdx], prim => filter.Wants(src.Rows[prim], src.DocumentKey, src.Placement), out var examined);
                totalExamined += examined;
                if (hit is { } h && (bestHit is null || h.Gap < bestHit.Value.Gap)) {
                    bestHit = h;
                    bestSource = src;
                }
            }

            if (bestHit is { } witness && bestSource is not null) {
                var row = bestSource.Rows[witness.Prim];
                var handle = ToHandle(bestSource, row);
                var roundedGap = Math.Round(witness.Gap, 6);
                var reason = witness.Verdict == "HIT"
                    ? "Swept profile intersects obstacle surface."
                    : $"Obstacle surface is {witness.Gap:F4} ft away (within {clearanceFt:F4} ft clearance).";
                var cp = witness.Point.ToArray();
                segments.Add(new SweepSegment(segIdx, witness.Verdict, roundedGap, handle, cp, "surface-witness", reason));
                RecordObstruction(segIdx, bestSource, row, witness.Verdict, witness.Gap, cp, "surface-witness");

                // Also collect any additional distinct obstructing subjects on this segment so pins/callers see all blockers.
                var obb = sweep.Segments[segIdx];
                var segReach = obb.WorldBounds().Expand(clearanceFt);
                foreach (var src in activeSources) {
                    for (var r = 0; r < src.Rows.Length; r++) {
                        var candRow = src.Rows[r];
                        if (!filter.Wants(candRow, src.DocumentKey, src.Placement) || !candRow.Box.Overlaps(segReach)) continue;
                        var bestRowGap = clearanceFt;
                        Vec3 bestRowPt = default;
                        var triStart = src.RowTriOffsets[r];
                        var triEnd = triStart + candRow.Triangles;
                        for (var t = triStart; t < triEnd; t++) {
                            var d = Geom.BoxTriangle(obb, src.Triangles[t], bestRowGap, out var pt);
                            if (d < bestRowGap) { bestRowGap = d; bestRowPt = pt; }
                        }
                        if (bestRowGap < clearanceFt) {
                            RecordObstruction(segIdx, src, candRow, bestRowGap < 0 ? "HIT" : "NEAR",
                                bestRowGap, bestRowPt.ToArray(), "surface-witness");
                        }
                    }
                }
                continue;
            }

            // No surface hit within clearance: NEVER promote a surface miss inside an enclosing solid to CLEAR!
            var checkPoints = new[] { sweep.Segments[segIdx].Centre, points[segIdx], points[segIdx + 1] };
            var containment = ClassifyPointsAgainstSources(activeSources, filter, checkPoints, cancellation);
            if (containment.Verdict == PointContainmentVerdict.Inside && containment.Subject is { } subj && containment.Handle is { } enclosedHandle) {
                var centre = sweep.Segments[segIdx].Centre.ToArray();
                segments.Add(new SweepSegment(segIdx, "HIT", 0, enclosedHandle, centre,
                    "enclosed-in-solid", containment.Reason ?? "Swept segment lies inside a closed solid."));
                if (!obstructionsBySubject.TryGetValue(subj, out var prev) || 0 < prev.DistanceFt) {
                    obstructionsBySubject[subj] = new SweepObstruction(segIdx, subj, enclosedHandle, "HIT", 0, centre, "enclosed-in-solid");
                }
            } else if (containment.Verdict == PointContainmentVerdict.Unknown) {
                segments.Add(new SweepSegment(segIdx, "UNKNOWN", null, containment.Handle, null,
                    "unverified-enclosing-shell", containment.Reason ?? "Enclosing geometry is not a verified closed solid."));
            } else {
                segments.Add(new SweepSegment(segIdx, "CLEAR", null, null, null,
                    "no-surface-within-clearance", "Cleared all verified surfaces and closed solids."));
            }
        }

        var queryEvidence = BuildQueryEvidence(snapshot, region, sweep.Scope,
            askedRules with { Categories = categories.OrderBy(c => c, StringComparer.OrdinalIgnoreCase).ToArray() },
            allAcquisitions).Summarize();
        var complete = queryEvidence.HasCompleteCoverage();
        var hasBlocked = segments.Any(s => s.Verdict is "HIT" or "NEAR");
        var hasUnknown = segments.Any(s => s.Verdict == "UNKNOWN");
        var verdict = hasBlocked
            ? (complete ? SweepClearanceVerdict.FullBlocked : SweepClearanceVerdict.SampledGap)
            : hasUnknown
                ? SweepClearanceVerdict.Unknown
                : (complete ? SweepClearanceVerdict.FullClear : SweepClearanceVerdict.SampledGap);

        var obstructions = obstructionsBySubject.Values
            .OrderBy(o => o.DistanceFt)
            .ThenBy(o => o.SegmentIndex)
            .Take(MaxObstructions)
            .ToArray();
        double? minClearanceFt = obstructions.Length > 0 ? obstructions[0].DistanceFt : null;

        var searched = new Searched(activeSources.Count, categories.Count, totalCandidates, totalExamined, totalSkipped);
        var ms = Math.Round(clock.Elapsed.TotalMilliseconds, 3);
        var answer = new SweepAnswer(queryEvidence, searched, segments, ms, verdict, minClearanceFt, obstructions);
        return asSweepKind
            ? new SpaceReplayResponse(SpaceReplayProtocol.SchemaVersion, SpaceReplayStatus.Answered, provenance,
                Sweep: answer, ReplayMs: clock.Elapsed.TotalMilliseconds)
            : new SpaceReplayResponse(SpaceReplayProtocol.SchemaVersion, SpaceReplayStatus.Answered, provenance,
                Clearance: answer, ReplayMs: clock.Elapsed.TotalMilliseconds);
    }

    private static SpaceReplayResponse ExecuteCensus(
        SpaceObservationSnapshot snapshot,
        SpaceReplayProvenance provenance,
        SearchedRegion region,
        IReadOnlyList<SearchedRegion> effectiveRegions,
        List<ReplayedSource> replayedSources,
        List<Acquisition> allAcquisitions,
        CensusRequest? req,
        Stopwatch clock,
        Func<SpaceReplayGapKind, string, RegionGap?, string?, Placement?, string?, SpaceReplayResponse> gap,
        CancellationToken cancellation
    ) {
        if (req is null || !TryReadOrderedBox(req.Box, out var box))
            return gap(SpaceReplayGapKind.UnsupportedQuestion, "Census requires six ordered finite host-internal-feet bounds.", null, null, null, null);

        Filter filter;
        try { filter = req.Filter?.ToFilter() ?? Filter.Default; }
        catch (Exception ex) { return gap(SpaceReplayGapKind.UnsupportedQuestion, $"Invalid filter: {ex.Message}", null, null, null, null); }

        var askedRules = BuildAskedRules(region, replayedSources, filter, box, null);
        if (VerifyReachAndOmissions(snapshot, region, effectiveRegions, replayedSources, box, askedRules, gap) is { } coverageGap)
            return coverageGap;

        var activeSources = replayedSources.Where(s => filter.Wants(s.Kind)).ToList();
        var buckets = new Dictionary<(SourceKind, string, PrimKind, string?), (int Elements, int Triangles)>();
        var top = new List<CensusTop>();
        var cats = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        int candidates = 0, examined = 0, skipped = 0;

        foreach (var src in activeSources) {
            cancellation.ThrowIfCancellationRequested();
            foreach (var row in src.Rows) {
                candidates++;
                if (!filter.Wants(row, src.DocumentKey, src.Placement) || !row.Box.Overlaps(box)) {
                    skipped++;
                    continue;
                }
                examined++;
                cats.Add(row.Category);
                var key = (src.Kind, row.Category, row.Kind, row.Layer);
                var cur = buckets.TryGetValue(key, out var v) ? v : (0, 0);
                buckets[key] = (cur.Item1 + 1, cur.Item2 + row.Triangles);
                top.Add(new CensusTop(ToHandle(src, row), row.Triangles));
            }
        }

        var queryEvidence = BuildQueryEvidence(snapshot, region, box,
            askedRules with { Categories = cats.OrderBy(c => c, StringComparer.OrdinalIgnoreCase).ToArray() },
            allAcquisitions).Summarize();
        var answer = new CensusAnswer(
            queryEvidence,
            new Searched(activeSources.Count, cats.Count, candidates, examined, skipped),
            buckets.Select(kv => new CensusBucket(kv.Key.Item1, kv.Key.Item2, kv.Key.Item3, kv.Value.Elements,
                    kv.Value.Triangles, kv.Key.Item4))
                .OrderByDescending(b => b.Triangles).ToList(),
            top.OrderByDescending(t => t.Triangles).Take(10).ToList(),
            Math.Round(clock.Elapsed.TotalMilliseconds, 3));
        return new SpaceReplayResponse(
            SpaceReplayProtocol.SchemaVersion,
            SpaceReplayStatus.Answered,
            provenance,
            Census: answer,
            ReplayMs: clock.Elapsed.TotalMilliseconds);
    }

    private static SpaceReplayResponse ExecuteSlice(
        SpaceObservationSnapshot snapshot,
        SpaceReplayProvenance provenance,
        SearchedRegion region,
        IReadOnlyList<SearchedRegion> effectiveRegions,
        List<ReplayedSource> replayedSources,
        List<Acquisition> allAcquisitions,
        SliceRequest? req,
        Stopwatch clock,
        Func<SpaceReplayGapKind, string, RegionGap?, string?, Placement?, string?, SpaceReplayResponse> gap,
        CancellationToken cancellation
    ) {
        if (req is null)
            return gap(SpaceReplayGapKind.UnsupportedQuestion, "Slice question requires a SliceRequest payload.", null, null, null, null);
        if (!TryResolveBoxRegion(req.Region, out var regionBox, out var regionError))
            return gap(SpaceReplayGapKind.UnsupportedQuestion, regionError!, null, null, null, null);
        if (!ValidCoord(req.Z0) || !ValidCoord(req.Z1) || req.Z1 <= req.Z0
            || req.Z0 < regionBox.MinZ || req.Z1 > regionBox.MaxZ)
            return gap(SpaceReplayGapKind.UnsupportedQuestion, "Slice heights z0 < z1 must be finite and lie inside the region.", null, null, null, null);
        var maxPieces = req.MaxPieces ?? 50_000;
        if (maxPieces < 0)
            return gap(SpaceReplayGapKind.UnsupportedQuestion, "maxPieces must be nonnegative.", null, null, null, null);

        Filter filter;
        try { filter = req.Filter?.ToFilter() ?? Filter.Default; }
        catch (Exception ex) { return gap(SpaceReplayGapKind.UnsupportedQuestion, $"Invalid filter: {ex.Message}", null, null, null, null); }

        var slab = HorizontalSlice.Slab(req.Z0, req.Z1, regionBox);
        var askedRules = BuildAskedRules(region, replayedSources, filter, slab, null);
        if (VerifyReachAndOmissions(snapshot, region, effectiveRegions, replayedSources, slab, askedRules, gap) is { } coverageGap)
            return coverageGap;

        var activeSources = replayedSources.Where(s => filter.Wants(s.Kind)).ToList();
        var cats = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var kept = new List<SliceElement>();
        int candidates = 0, examined = 0, skipped = 0, totalPieces = 0, keptPieces = 0;
        var truncated = false;

        foreach (var src in activeSources) {
            cancellation.ThrowIfCancellationRequested();
            for (var i = 0; i < src.Rows.Length; i++) {
                candidates++;
                var row = src.Rows[i];
                var triStart = src.RowTriOffsets[i];
                var triEnd = triStart + row.Triangles;
                if (!filter.Wants(row, src.DocumentKey, src.Placement)
                    || HorizontalSlice.Pieces(src.Triangles, triStart, triEnd, row.Box, req.Z0, req.Z1, regionBox) is not { } mine) {
                    skipped++;
                    continue;
                }
                examined++;
                totalPieces += mine.Count;
                cats.Add(row.Category);
                if (!truncated) {
                    if (keptPieces + mine.Count > maxPieces) {
                        truncated = true;
                    } else {
                        kept.Add(new SliceElement(ToHandle(src, row), mine));
                        keptPieces += mine.Count;
                    }
                }
            }
        }

        var queryEvidence = BuildQueryEvidence(snapshot, region, slab,
            askedRules with { Categories = cats.OrderBy(c => c, StringComparer.OrdinalIgnoreCase).ToArray() },
            allAcquisitions).Summarize();
        var answer = new SliceAnswer(
            queryEvidence,
            new Searched(activeSources.Count, cats.Count, candidates, examined, skipped),
            kept,
            keptPieces,
            Math.Round(clock.Elapsed.TotalMilliseconds, 3),
            Total: totalPieces,
            Truncated: truncated);
        return new SpaceReplayResponse(
            SpaceReplayProtocol.SchemaVersion,
            SpaceReplayStatus.Answered,
            provenance,
            Slice: answer,
            ReplayMs: clock.Elapsed.TotalMilliseconds);
    }

    private static SpaceReplayResponse ExecuteProbe(
        SpaceObservationSnapshot snapshot,
        SpaceReplayProvenance provenance,
        SearchedRegion region,
        IReadOnlyList<SearchedRegion> effectiveRegions,
        List<ReplayedSource> replayedSources,
        List<Acquisition> allAcquisitions,
        ProbeRequest? req,
        Stopwatch clock,
        Func<SpaceReplayGapKind, string, RegionGap?, string?, Placement?, string?, SpaceReplayResponse> gap,
        CancellationToken cancellation
    ) {
        if (req is null)
            return gap(SpaceReplayGapKind.UnsupportedQuestion, "Probe question requires a ProbeRequest payload.", null, null, null, null);
        if (!TryResolveBoxRegion(req.Region, out var regionBox, out var regionError))
            return gap(SpaceReplayGapKind.UnsupportedQuestion, regionError!, null, null, null, null);
        if (!TryReadPoint(req.At, out var at))
            return gap(SpaceReplayGapKind.UnsupportedQuestion, "Probe requires a finite 3D point.", null, null, null, null);
        if (!regionBox.Contains(at))
            return gap(SpaceReplayGapKind.UnsupportedQuestion,
                $"Probe point ({at.X:0.###}, {at.Y:0.###}, {at.Z:0.###}) lies outside the declared region.", null, null, null, null);
        var maxDistanceFt = req.MaxDistanceFt ?? 200.0;
        if (!IsPositive(maxDistanceFt))
            return gap(SpaceReplayGapKind.UnsupportedQuestion, "maxDistanceFt must be positive and finite.", null, null, null, null);
        var purpose = req.Purpose ?? ProbePurpose.Obstructions;
        if (!Enum.IsDefined(typeof(ProbePurpose), purpose))
            return gap(SpaceReplayGapKind.UnsupportedQuestion, "Unknown ProbePurpose value.", null, null, null, null);

        Filter filter;
        try { filter = req.Filter?.ToFilter() ?? Filter.Default; }
        catch (Exception ex) { return gap(SpaceReplayGapKind.UnsupportedQuestion, $"Invalid filter: {ex.Message}", null, null, null, null); }

        var column = VerticalProbe.ProbeScope(new Aabb(at.X, at.Y, 0, at.X, at.Y, 0), at.Z, maxDistanceFt);
        var askedRules = BuildAskedRules(region, replayedSources, filter, column, null);
        if (VerifyReachAndOmissions(snapshot, region, effectiveRegions, replayedSources, column, askedRules, gap) is { } coverageGap)
            return coverageGap;

        IReadOnlyList<double> levelZs = [];
        if (purpose == ProbePurpose.RoomHeights) {
            if (snapshot.Levels is not { } levels)
                return gap(SpaceReplayGapKind.Omitted,
                    "RoomHeights probe requires host levels in the persisted observation snapshot.", RegionGap.Omitted, null, null, null);
            var hostLevelSource = levels.Sources.FirstOrDefault(s => s.Source == 0);
            if (hostLevelSource is null || hostLevelSource.Status != "loaded" || hostLevelSource.UnavailableLevelIds.Count > 0)
                return gap(SpaceReplayGapKind.Omitted,
                    "Host levels in the persisted snapshot are incomplete or unavailable for RoomHeights probe.", RegionGap.Omitted, null, null, null);
            levelZs = levels.Planes
                .SelectMany(p => p.Members)
                .Where(m => m.Source == 0)
                .Select(m => m.ProjectElevationFt)
                .Distinct()
                .OrderBy(z => z)
                .ToArray();
        }

        var activeSources = replayedSources.Where(s => filter.Wants(s.Kind)).ToList();
        var cats = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var candidates = 0;
        ProbeHit? down = null, up = null;

        foreach (var src in activeSources) {
            cancellation.ThrowIfCancellationRequested();
            candidates += src.Rows.Length;
            var tree = Bvh<Triangle3>.Build(src.Triangles);
            bool Wants(int pi) => filter.Wants(src.Rows[pi], src.DocumentKey, src.Placement);
            var (below, above) = tree.Probe(at, maxDistanceFt, Wants, purpose, pi => src.Rows[pi].HeightRole, levelZs);
            if (below is { } floor && (down is null || floor.DistanceFt < down.DistanceFt))
                down = Report(src, floor);
            if (above is { } ceiling && (up is null || ceiling.DistanceFt < up.DistanceFt))
                up = Report(src, ceiling);

            ProbeHit Report(ReplayedSource s, RayHit hit) {
                var row = s.Rows[hit.Prim];
                cats.Add(row.Category);
                return new ProbeHit(ToHandle(s, row), Math.Round(hit.DistanceFt, 6), Math.Round(hit.Z, 6));
            }
        }

        var queryEvidence = BuildQueryEvidence(snapshot, region, column,
            askedRules with { Categories = cats.OrderBy(c => c, StringComparer.OrdinalIgnoreCase).ToArray() },
            allAcquisitions).Summarize();
        var answer = new ProbeAnswer(
            queryEvidence,
            new Searched(activeSources.Count, cats.Count, candidates, (down is null ? 0 : 1) + (up is null ? 0 : 1), 0),
            down,
            up,
            maxDistanceFt,
            Math.Round(clock.Elapsed.TotalMilliseconds, 3),
            purpose);
        return new SpaceReplayResponse(
            SpaceReplayProtocol.SchemaVersion,
            SpaceReplayStatus.Answered,
            provenance,
            Probe: answer,
            ReplayMs: clock.Elapsed.TotalMilliseconds);
    }

    private static SpaceReplayResponse ExecuteScene(
        SpaceObservationSnapshot snapshot,
        SpaceReplayProvenance provenance,
        Dictionary<string, DecodedGeometryChunk> decodedChunks,
        SceneReplayRequest? req,
        Func<Action<Stream>, (SpaceStagedFile File, SpaceStagingReceipt? Receipt)>? stageScene,
        Stopwatch clock,
        Func<SpaceReplayGapKind, string, RegionGap?, string?, Placement?, string?, SpaceReplayResponse> gap,
        CancellationToken cancellation
    ) {
        if (req is null)
            return gap(SpaceReplayGapKind.UnsupportedQuestion, "Scene question requires a SceneReplayRequest payload.", null, null, null, null);
        if (req.Validate() is { } validationError)
            return gap(SpaceReplayGapKind.UnsupportedQuestion, validationError, null, null, null, null);

        SceneProjectionResult projected;
        using var vertices = new MemoryStream();
        try {
            projected = SceneProjector.Project(snapshot, decodedChunks, req, vertices, cancellation);
        } catch (ArgumentException ex) {
            return gap(SpaceReplayGapKind.OutsideReach, ex.Message, RegionGap.OutsideReach, null, null, null);
        } catch (InvalidOperationException ex) {
            return gap(SpaceReplayGapKind.Omitted, ex.Message, RegionGap.Omitted, null, null, null);
        }

        vertices.Position = 0;
        SpaceStagedFile staged;
        SpaceStagingReceipt? receipt;
        if (stageScene is not null) {
            (staged, receipt) = stageScene(output => SceneEncoder.Write(projected.Metadata, vertices, output));
        } else {
            using var psc1 = new MemoryStream();
            SceneEncoder.Write(projected.Metadata, vertices, psc1);
            var bytes = psc1.ToArray();
            staged = new SpaceStagedFile(SpaceGeometryChunkCodec.ComputeSha256Hex(bytes), bytes.LongLength);
            receipt = null;
        }

        var artifact = SceneEncoder.Receipt(projected.Metadata, staged);
        artifact = artifact with {
            Evidence = artifact.Evidence with {
                ObservationId = snapshot.ObservationId,
                Staging = receipt
            }
        };

        var answer = new SceneReplayAnswer(
            artifact,
            projected.Omissions,
            projected.DrawnFocus,
            projected.MissingFocus,
            projected.AllFocusDrawn,
            projected.Truncated,
            projected.LimitReason);

        return new SpaceReplayResponse(
            SpaceReplayProtocol.SchemaVersion,
            SpaceReplayStatus.Answered,
            provenance,
            Scene: answer,
            ReplayMs: clock.Elapsed.TotalMilliseconds);
    }

    private static SpaceReplayResponse ExecuteContainment(
        SpaceObservationSnapshot snapshot,
        SpaceReplayProvenance provenance,
        SearchedRegion region,
        IReadOnlyList<SearchedRegion> effectiveRegions,
        List<ReplayedSource> replayedSources,
        List<Acquisition> allAcquisitions,
        PointContainmentRequest? req,
        Stopwatch clock,
        Func<SpaceReplayGapKind, string, RegionGap?, string?, Placement?, string?, SpaceReplayResponse> gap,
        CancellationToken cancellation
    ) {
        if (req is null || req.Point is not { Length: 3 } || !TryReadPoint(req.Point, out var point))
            return gap(SpaceReplayGapKind.UnsupportedQuestion, "Containment question requires a finite 3D point.", null, null, null, null);

        Filter filter;
        try { filter = req.Filter?.ToFilter() ?? Filter.Default; }
        catch (Exception ex) { return gap(SpaceReplayGapKind.UnsupportedQuestion, $"Invalid filter: {ex.Message}", null, null, null, null); }

        var pointBox = new Aabb(point.X, point.Y, point.Z, point.X, point.Y, point.Z);
        var askedRules = BuildAskedRules(region, replayedSources, filter, pointBox, null);

        if (VerifyReachAndOmissions(snapshot, region, effectiveRegions, replayedSources, pointBox, askedRules, gap) is { } coverageGap)
            return coverageGap;

        var activeSources = replayedSources.Where(s => filter.Wants(s.Kind)).ToList();
        var result = ClassifyPointsAgainstSources(activeSources, filter, [point], cancellation);
        var categories = activeSources.SelectMany(s => s.Rows)
            .Where(r => r.Box.Contains(point))
            .Select(r => r.Category)
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .OrderBy(c => c, StringComparer.OrdinalIgnoreCase)
            .ToArray();

        var queryEvidence = BuildQueryEvidence(snapshot, region, pointBox, askedRules with { Categories = categories }, allAcquisitions);
        var answer = new PointContainmentAnswer(
            queryEvidence,
            result.Verdict,
            result.Subject,
            result.Handle,
            result.Reason,
            clock.Elapsed.TotalMilliseconds);
        return new SpaceReplayResponse(
            SpaceReplayProtocol.SchemaVersion,
            SpaceReplayStatus.Answered,
            provenance,
            Containment: answer,
            ReplayMs: clock.Elapsed.TotalMilliseconds);
    }

    private static SpaceReplayResponse ExecuteCorridor(
        SpaceObservationSnapshot snapshot,
        SpaceReplayProvenance provenance,
        SearchedRegion region,
        IReadOnlyList<SearchedRegion> effectiveRegions,
        List<ReplayedSource> replayedSources,
        List<Acquisition> allAcquisitions,
        CorridorQueryRequest? req,
        Stopwatch clock,
        Func<SpaceReplayGapKind, string, RegionGap?, string?, Placement?, string?, SpaceReplayResponse> gap,
        CancellationToken cancellation
    ) {
        if (req is null || !TryReadBox(req.Box, out var box))
            return gap(SpaceReplayGapKind.UnsupportedQuestion, "Corridor query requires ordered finite bounds [minX,minY,minZ,maxX,maxY,maxZ] with positive volume.", null, null, null, null);

        Filter filter;
        try { filter = req.Filter?.ToFilter() ?? Filter.Default; }
        catch (Exception ex) { return gap(SpaceReplayGapKind.UnsupportedQuestion, $"Invalid filter: {ex.Message}", null, null, null, null); }

        var askedRules = BuildAskedRules(region, replayedSources, filter, box, null);
        if (VerifyReachAndOmissions(snapshot, region, effectiveRegions, replayedSources, box, askedRules, gap) is { } coverageGap)
            return coverageGap;

        var activeSources = replayedSources.Where(s => filter.Wants(s.Kind)).ToList();
        var obstacles = new List<CorridorObstacle>();
        var categories = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var candidates = 0;
        var skipped = 0;

        foreach (var src in activeSources) {
            cancellation.ThrowIfCancellationRequested();
            foreach (var row in src.Rows) {
                if (!filter.Wants(row, src.DocumentKey, src.Placement)) {
                    skipped++;
                    continue;
                }
                candidates++;
                if (!row.Box.Overlaps(box)) continue;
                categories.Add(row.Category);
                obstacles.Add(new CorridorObstacle(ToHandle(src, row), src.Placement, row.Box, row.Triangles));
            }
        }

        var queryEvidence = BuildQueryEvidence(snapshot, region, box, askedRules with { Categories = categories.OrderBy(c => c, StringComparer.OrdinalIgnoreCase).ToArray() }, allAcquisitions);
        var searched = new Searched(activeSources.Count, categories.Count, candidates, candidates, skipped);
        var answer = new CorridorQueryAnswer(queryEvidence, searched, obstacles, clock.Elapsed.TotalMilliseconds);
        return new SpaceReplayResponse(
            SpaceReplayProtocol.SchemaVersion,
            SpaceReplayStatus.Answered,
            provenance,
            Corridor: answer,
            ReplayMs: clock.Elapsed.TotalMilliseconds);
    }

    private static SpaceReplayResponse? VerifyReachAndOmissions(
        SpaceObservationSnapshot snapshot,
        SearchedRegion region,
        IReadOnlyList<SearchedRegion> effectiveRegions,
        List<ReplayedSource> replayedSources,
        Aabb askedReach,
        Resolved askedRules,
        Func<SpaceReplayGapKind, string, RegionGap?, string?, Placement?, string?, SpaceReplayResponse> gap
    ) {
        var asked = new SearchedRegion(
            region.HostDocumentKey,
            region.Fence,
            region.Revision,
            askedReach,
            askedRules,
            [],
            region.Sources);

        if (effectiveRegions.CoverageGap(asked) is { } regionGap) {
            var (kind, reason) = regionGap switch {
                RegionGap.OtherDocument => (SpaceReplayGapKind.OtherDocument, "Question targets a different document than the persisted observation."),
                RegionGap.OtherOpening => (SpaceReplayGapKind.OtherOpening, "Question targets a different opening fence than the persisted observation."),
                RegionGap.OutsideReach => (SpaceReplayGapKind.OutsideReach, "Requested reach crosses outside the observation's proven searched region."),
                RegionGap.BroaderRules => (SpaceReplayGapKind.BroaderRules, "Requested rules or representation exceed what the persisted observation captured."),
                RegionGap.Omitted => (SpaceReplayGapKind.Omitted, "Persisted observation has an intersecting, unlocated, or partial-geometry omission."),
                RegionGap.IncompleteInterval => (SpaceReplayGapKind.IncompatibleRevision, "Persisted observation lacks matching complete source basis."),
                _ => (SpaceReplayGapKind.InvalidSnapshot, $"Region coverage gap: {regionGap}.")
            };
            return gap(kind, reason, regionGap, null, null, null);
        }

        if (region.HasWithholdingOmission(askedReach)) {
            return gap(SpaceReplayGapKind.Omitted,
                "Persisted observation has an intersecting, unlocated, or partial-geometry omission.",
                RegionGap.Omitted, null, null, null);
        }

        // Refuse any snapshot-level coverage gap that isn't explicitly proven located strictly outside askedReach.
        if (snapshot.Coverage is { Count: > 0 } coverageGaps) {
            var allOmissions = effectiveRegions.SelectMany(r => r.Omissions).Concat(region.Omissions).ToArray();
            foreach (var cg in coverageGaps) {
                var boundedOutside = cg.SubjectUniqueId is not null
                    && cg.Reason is not (CoverageReason.PartialGeometry or CoverageReason.SourceUnread or CoverageReason.Nested)
                    && allOmissions.Where(o => o.Placement == cg.Placement && o.SubjectUniqueId == cg.SubjectUniqueId)
                        is var matching && matching.Any()
                    && matching.All(o => o.Box is { } b && !b.Overlaps(askedReach));
                if (!boundedOutside) {
                    return gap(SpaceReplayGapKind.Omitted,
                        $"Persisted observation records coverage gap ({cg.Reason}, count={cg.Count}) on placement '{FormatPlacement(cg.Placement)}'.",
                        RegionGap.Omitted, null, cg.Placement, cg.SubjectUniqueId);
                }
            }
        }

        // Refuse any non-acquired/non-empty placed element whose extent is unknown or overlaps askedReach.
        foreach (var src in replayedSources) {
            foreach (var el in src.Elements) {
                if (el.Ref.Outcome == AcquisitionOutcome.Acquired && el.Ref.Reason == AcquisitionReason.None) continue;
                if (el.Ref.Outcome == AcquisitionOutcome.Empty && el.Ref.Reason == AcquisitionReason.None) continue;
                if (el.Ref.Outcome == AcquisitionOutcome.Partial || el.PlacedBox is not { } box || box.Overlaps(askedReach)) {
                    return gap(SpaceReplayGapKind.Omitted,
                        $"Element '{el.Ref.SubjectUniqueId}' in placement '{FormatPlacement(src.Placement)}' has incomplete acquisition ({el.Ref.Outcome}/{el.Ref.Reason}).",
                        RegionGap.Omitted, null, src.Placement, el.Ref.SubjectUniqueId);
                }
            }
        }

        return null;
    }

    private readonly record struct ContainmentCheckResult(
        PointContainmentVerdict Verdict,
        SubjectExclusion? Subject,
        Handle? Handle,
        string? Reason
    );

    private static ContainmentCheckResult ClassifyPointsAgainstSources(
        List<ReplayedSource> activeSources,
        Filter filter,
        Vec3[] points,
        CancellationToken cancellation
    ) {
        SubjectExclusion? unknownSubject = null;
        Handle? unknownHandle = null;
        string? unknownReason = null;

        foreach (var src in activeSources) {
            for (var r = 0; r < src.Rows.Length; r++) {
                cancellation.ThrowIfCancellationRequested();
                var row = src.Rows[r];
                if (!filter.Wants(row, src.DocumentKey, src.Placement)) continue;

                var overlapsAny = false;
                for (var p = 0; p < points.Length; p++) {
                    if (row.Box.Contains(points[p])) { overlapsAny = true; break; }
                }
                if (!overlapsAny) continue;

                var triOffset = src.RowTriOffsets[r];
                var faces = new ArraySegment<Triangle3>(src.Triangles, triOffset, row.Triangles);
                var subject = new SubjectExclusion(src.DocumentKey, src.Placement, row.UniqueId);
                var handle = ToHandle(src, row);

                foreach (var point in points) {
                    if (!row.Box.Contains(point)) continue;
                    var classification = ClosedSolid.Classify(faces, point, row.Kind, coverageComplete: true);
                    if (classification == Containment.Inside)
                        return new ContainmentCheckResult(PointContainmentVerdict.Inside, subject, handle, $"Point lies inside closed solid '{row.UniqueId}'.");
                    if (classification == Containment.Unknown && unknownReason is null) {
                        unknownSubject = subject;
                        unknownHandle = handle;
                        unknownReason = row.Kind != PrimKind.Solid
                            ? $"Point lies within non-solid {row.Kind} bounds of '{row.UniqueId}'."
                            : $"Solid '{row.UniqueId}' is open, on-boundary, or non-manifold at the queried point.";
                    }
                }
            }
        }

        return unknownReason is not null
            ? new ContainmentCheckResult(PointContainmentVerdict.Unknown, unknownSubject, unknownHandle, unknownReason)
            : new ContainmentCheckResult(PointContainmentVerdict.Outside, null, null, null);
    }

    private static Resolved BuildAskedRules(
        SearchedRegion region,
        List<ReplayedSource> replayedSources,
        Filter filter,
        Aabb scope,
        IReadOnlyList<Vec3[]>? reachPolys
    ) {
        var sources = filter.Sources ?? replayedSources.Select(s => s.Kind).Distinct().ToArray();
        var kinds = filter.Kinds ?? [PrimKind.Solid, PrimKind.Mesh];
        IReadOnlyList<IReadOnlyList<double>> reach = reachPolys is { Count: > 0 }
            ? reachPolys.Select(poly => (IReadOnlyList<double>)poly.SelectMany(v => v.ToArray()).ToArray()).ToArray()
            : [BoxCoverage.BoxCorners(scope)];
        return new Resolved(
            sources,
            filter.Categories ?? [],
            kinds,
            filter.Layers ?? [],
            filter.Exclusions ?? [],
            scope,
            reach,
            "native-mesh",
            AcquisitionRequested: true);
    }

    private static SpatialEvidence BuildQueryEvidence(
        SpaceObservationSnapshot snapshot,
        SearchedRegion region,
        Aabb askedReach,
        Resolved queryResolved,
        IReadOnlyList<Acquisition> acquisitions
    ) {
        var queryRegion = new SearchedRegion(
            region.HostDocumentKey,
            region.Fence,
            region.Revision,
            askedReach,
            queryResolved with { Categories = [] },
            [],
            region.Sources);
        return new SpatialEvidence(
            region.HostDocumentKey,
            region.Revision,
            snapshot.ObservedAt,
            SpatialEvidence.HostInternalFt,
            queryResolved,
            region.Sources,
            acquisitions,
            []) {
            SearchedRegion = queryRegion,
            Reused = true,
            ObservationId = snapshot.ObservationId
        };
    }

    private static Handle ToHandle(ReplayedSource src, PrimRow row) =>
        new(src.DocumentKey, row.ElementId, row.UniqueId, src.LinkInstanceId, row.Category, row.Kind,
            row.Layer, row.Extrusion, row.HeightRole, src.Placement.LinkUniqueId);

    private static bool TryResolveBoxRegion(Region? region, out Aabb box, out string? error) {
        box = default;
        error = null;
        if (region is null) {
            error = "Region is required.";
            return false;
        }
        if (!string.Equals(region.Kind, "box", StringComparison.OrdinalIgnoreCase)) {
            error = $"Offline replay requires an explicit 'box' region (got '{region.Kind}').";
            return false;
        }
        if (!TryReadBox(region.Box, out box)) {
            error = "Region box needs six finite ordered bounds with positive extent.";
            return false;
        }
        return true;
    }

    private static bool TryReadOrderedBox(double[]? raw, out Aabb box) {
        box = default;
        if (raw is not { Length: 6 } || !raw.All(ValidCoord)
            || raw[0] > raw[3] || raw[1] > raw[4] || raw[2] > raw[5])
            return false;
        box = new Aabb(raw[0], raw[1], raw[2], raw[3], raw[4], raw[5]);
        return true;
    }

    private static bool TryReadPoint(double[]? p, out Vec3 result) {
        result = default;
        if (p is not { Length: 3 } || !ValidCoord(p[0]) || !ValidCoord(p[1]) || !ValidCoord(p[2])) return false;
        result = new Vec3(p[0], p[1], p[2]);
        return true;
    }

    private static bool TryReadPoints(double[][] raw, out Vec3[] points) {
        points = new Vec3[raw.Length];
        for (var i = 0; i < raw.Length; i++) {
            if (!TryReadPoint(raw[i], out points[i])) return false;
        }
        return true;
    }

    private static bool TryReadBox(double[]? raw, out Aabb box) {
        box = default;
        if (raw is not { Length: 6 } || !raw.All(ValidCoord)
            || raw[0] >= raw[3] || raw[1] >= raw[4] || raw[2] >= raw[5])
            return false;
        box = new Aabb(raw[0], raw[1], raw[2], raw[3], raw[4], raw[5]);
        return true;
    }

    private static bool ValidCoord(double v) => !double.IsNaN(v) && !double.IsInfinity(v) && Math.Abs(v) <= 1e7;
    private static bool IsPositive(double v) => ValidCoord(v) && v > 1e-8;
    private static bool IsNonNegative(double v) => ValidCoord(v) && v >= 0;

    private static string FormatPlacement(Placement p) =>
        p.LinkUniqueId is null ? $"host:{p.HostDocumentKey}" : $"link:{p.HostDocumentKey}/{p.LinkUniqueId}";

    private static SpaceReplayResponse InvalidSnapshotResponse(SpaceReplayRequest request, string reason, Stopwatch clock) =>
        new(
            SpaceReplayProtocol.SchemaVersion,
            SpaceReplayStatus.Gap,
            new SpaceReplayProvenance(
                request.Snapshot?.ObservationId ?? string.Empty,
                request.Snapshot?.ObservedAt ?? default,
                request.Snapshot?.Region?.HostDocumentKey ?? string.Empty,
                request.Snapshot?.Region?.Fence ?? new DocumentOpenFence(string.Empty, string.Empty, 0),
                request.Snapshot?.Region?.Revision ?? 0,
                request.Snapshot?.RuleVersion ?? SpaceReplayProtocol.DefaultRuleVersion,
                request.Snapshot?.SchemaVersion ?? 0,
                request.Snapshot?.Region?.Sources ?? []),
            new SpaceReplayGap(SpaceReplayGapKind.InvalidSnapshot, reason),
            ReplayMs: clock.Elapsed.TotalMilliseconds);
}
