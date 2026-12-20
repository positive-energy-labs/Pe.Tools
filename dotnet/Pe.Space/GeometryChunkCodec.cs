using System.Numerics;
using System.Security.Cryptography;
using System.Text;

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
            if (!IsFiniteBox(row.Box)) throw new ArgumentException("Row bounds must be finite.", nameof(localRows));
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
                    WriteFloat3(w, tri.A); WriteFloat3(w, tri.B); WriteFloat3(w, tri.C);
                } else {
                    WriteDouble3(w, tri.A); WriteDouble3(w, tri.B); WriteDouble3(w, tri.C);
                }
            }
        }

        var bytes = ms.ToArray();
        var sha = ComputeSha256Hex(bytes);
        var chunkRef = new GeometryChunkRef(
            sha, bytes.LongLength, key, category, precision,
            localRows.Count, localTriangles.Count, hasCurves, SpaceReplayProtocol.ChunkFormatVersion);
        return new EncodedGeometryChunk(bytes, chunkRef);
    }

    public static bool TryDecodeVerified(
        byte[] bytes,
        GeometryChunkRef expected,
        out DecodedGeometryChunk? chunk,
        out string? error
    ) {
        chunk = null;
        if (!TryVerifyBytes(bytes, expected, out _, out error)) return false;
        return DecodeVerifiedPayload(bytes, expected, out chunk, out error);
    }

    public static bool TryDecodeVerified(byte[] bytes, string expectedSha256, out DecodedGeometryChunk? chunk, out string? error) {
        chunk = null;
        if (bytes is null || string.IsNullOrWhiteSpace(expectedSha256)) { error = "Chunk bytes or digest missing."; return false; }
        var actual = ComputeSha256Hex(bytes);
        if (!string.Equals(actual, expectedSha256, StringComparison.OrdinalIgnoreCase)) { error = $"Chunk SHA-256 mismatch: expected {expectedSha256}, got {actual}."; return false; }
        return DecodeVerifiedPayload(bytes, expected: null, out chunk, out error);
    }

    /// <summary>Verifies format version, exact byte length, and SHA-256 of <paramref name="bytes" /> once.
    /// Shared by <see cref="TryDecodeVerified" /> and <see cref="SpaceReplayCache" /> so cache misses never re-hash.</summary>
    internal static bool TryVerifyBytes(
        byte[] bytes,
        GeometryChunkRef expected,
        out string actualSha,
        out string? error
    ) {
        actualSha = string.Empty;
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
        actualSha = ComputeSha256Hex(bytes);
        if (!string.Equals(actualSha, expected.Sha256, StringComparison.OrdinalIgnoreCase)) {
            error = $"Chunk SHA-256 mismatch: expected {expected.Sha256}, got {actualSha}.";
            return false;
        }
        return true;
    }

    internal static bool DecodeVerifiedPayload(
        byte[] bytes,
        GeometryChunkRef? expected,
        out DecodedGeometryChunk? chunk,
        out string? error
    ) {
        chunk = null;
        error = null;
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
            if (!Enum.IsDefined(typeof(GeometryCoordinatePrecision), precision) || (expected is not null && precision != expected.Precision)) {
                error = $"Chunk precision byte {precByte} does not match expected {expected?.Precision}.";
                return false;
            }
            if (r.ReadByte() != 0) { error = "Non-zero reserved byte in chunk header."; return false; }
            var rowCount = r.ReadInt32();
            var triCount = r.ReadInt32();
            if (rowCount < 0 || rowCount > MaxRowsPerChunk || (expected is not null && rowCount != expected.RowCount)) {
                error = $"Chunk row count mismatch: expected {expected?.RowCount}, got {rowCount}.";
                return false;
            }
            if (triCount < 0 || triCount > MaxTrianglesPerChunk || (expected is not null && triCount != expected.TriangleCount)) {
                error = $"Chunk triangle count mismatch: expected {expected?.TriangleCount}, got {triCount}.";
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
                if (!IsFiniteBox(box)) { error = $"Non-finite row bounds in chunk row {i}."; return false; }
                var rowTris = r.ReadInt32();
                if (rowTris < 0) { error = $"Negative triangle count in chunk row {i}."; return false; }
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
            if (expected is not null && hasCurves != expected.HasCurves) {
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
