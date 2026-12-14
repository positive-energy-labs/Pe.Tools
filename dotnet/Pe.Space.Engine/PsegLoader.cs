using System.Numerics;
using System.Security.Cryptography;
using System.Text;

namespace Pe.Space.Engine;

internal static class PsegLoader {
    private const int Magic = 0x47455350;
    private const int EndMagic = 0x50534547;
    private const int Schema = 8;
    private const int DigestBytes = 32;
    private const int MaxSegmentBytes = 32 << 20;
    private const int MaxAddressBytes = 64 << 10;
    private static readonly Encoding Utf8 = new UTF8Encoding(false, true);

    internal static WorldGeometry Load(string directory, string worksets, double[]? frame, long budget) {
        var placement = new Placement(frame);
        var elements = new Dictionary<string, ElementGeometry>(StringComparer.Ordinal);
        var addresses = new Dictionary<string, byte[]>(StringComparer.Ordinal);
        string? identity = null;
        var triangleCount = 0;
        long estimated = 0;
        foreach (var path in Directory.EnumerateFiles(directory, "*.pseg")) {
            using var file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete);
            using var reader = new BinaryReader(file, Utf8);
            if (file.Length < 12 || file.Length > 4L * MaxSegmentBytes || reader.ReadInt32() != Magic || reader.ReadInt32() != Schema)
                throw new InvalidDataException("Invalid Schema 8 segment header.");
            var currentIdentity = ReadText(reader);
            identity ??= currentIdentity;
            if (currentIdentity != identity || new Guid(reader.ReadBytes(16)).ToString("N") != Path.GetFileNameWithoutExtension(path))
                throw new InvalidDataException("Geometry segment identity mismatch.");
            var header = (int)file.Position;
            file.Position = file.Length - 12;
            var footerLength = reader.ReadInt64();
            var end = file.Length - 12 - footerLength;
            if (reader.ReadInt32() != EndMagic || footerLength is < DigestBytes + 5 or > 2L * MaxSegmentBytes
                || end <= header || end > header + 2L * MaxSegmentBytes)
                throw new InvalidDataException("Invalid segment footer.");

            using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            file.Position = 0;
            hash.AppendData(reader.ReadBytes(header));
            file.Position = end;
            var directoryBytes = reader.ReadBytes((int)footerLength - DigestBytes);
            hash.AppendData(directoryBytes);
            if (!hash.GetHashAndReset().AsSpan().SequenceEqual(reader.ReadBytes(DigestBytes)))
                throw new InvalidDataException("Geometry directory checksum mismatch.");
            using var index = new BinaryReader(new MemoryStream(directoryBytes), Utf8);
            var indexWorksets = ReadText(index);
            var count = index.ReadInt32();
            if (count is < 1 or > 16_384) throw new InvalidDataException("Invalid geometry directory.");
            var offset = header;
            for (var i = 0; i < count; i++) {
                var address = ReadText(index);
                var recordOffset = index.ReadInt32();
                var length = index.ReadInt32();
                var digest = index.ReadBytes(DigestBytes);
                if (recordOffset != offset || length is < 1 or > MaxSegmentBytes || (long)offset + length > end
                    || digest.Length != DigestBytes) throw new InvalidDataException("Invalid geometry record bounds.");
                offset += length;
                if (indexWorksets != worksets) continue;
                file.Position = recordOffset;
                var bytes = reader.ReadBytes(length);
                if (bytes.Length != length || !SHA256.HashData(bytes).AsSpan().SequenceEqual(digest))
                    throw new InvalidDataException("Geometry record checksum mismatch.");
                var (element, triangles) = Decode(address, bytes, placement);
                if (element is null) continue;
                if (addresses.TryGetValue(element.Key, out var previous)) {
                    if (!previous.AsSpan().SequenceEqual(digest))
                        throw new InvalidDataException("Conflicting records for one placed geometry address.");
                    continue;
                }
                estimated += element.IdentityBytes + element.Triangles.Length * 36L;
                if (estimated > budget) throw new EngineException(413, "world-exceeds-budget");
                addresses.Add(element.Key, digest);
                elements.Add(element.Key, element);
                triangleCount = checked(triangleCount + triangles);
            }
            if (offset != end || index.BaseStream.Position != index.BaseStream.Length)
                throw new InvalidDataException("Incomplete geometry directory.");
        }
        // A verified cache record proves its bytes and placement. It carries no completeness claim
        // for the document inventory or the set of revisions still live in Revit.
        return new WorldGeometry(elements.Values.ToArray(), false, null, triangleCount);
    }

    private static (ElementGeometry? Element, int TriangleCount) Decode(string address, byte[] payload, Placement placement) {
        using var stream = new MemoryStream(payload);
        using var reader = new BinaryReader(stream, Utf8);
        if (ReadText(reader) != address) throw new InvalidDataException("Geometry address mismatch.");
        var document = ReadText(reader);
        var link = Optional();
        var subject = ReadText(reader);
        var outcome = reader.ReadByte();
        reader.ReadByte(); // Acquisition reason.
        var rowCount = reader.ReadInt32();
        if (string.IsNullOrEmpty(subject) || rowCount < 0 || rowCount > payload.Length / 61
            || outcome is not (0 or 1 or 2 or 6) || (rowCount > 0) != (outcome is 0 or 2))
            throw new InvalidDataException("Invalid geometry acquisition.");

        var rows = new (int Size, byte Kind)[rowCount];
        long total = 0;
        var kept = 0;
        var category = "";
        for (var i = 0; i < rowCount; i++) {
            reader.ReadInt32(); // Source ordinal.
            var rowCategory = ReadText(reader);
            var kind = reader.ReadByte();
            var bounds = new Aabb(reader.ReadDouble(), reader.ReadDouble(), reader.ReadDouble(),
                reader.ReadDouble(), reader.ReadDouble(), reader.ReadDouble());
            var size = reader.ReadInt32();
            if (size < 0 || kind > 3 || size > 0 && !bounds.IsValid) throw new InvalidDataException("Invalid geometry row.");
            total += size;
            Optional(); // Layer.
            if (reader.ReadBoolean()) {
                reader.ReadDouble(); // Extrusion height.
                var reasons = reader.ReadInt32();
                if (reasons < 0 || reasons > stream.Length - stream.Position) throw new InvalidDataException("Invalid extrusion.");
                for (var j = 0; j < reasons; j++) ReadText(reader);
            }
            reader.ReadByte(); // Height role.
            rows[i] = (size, kind);
            if (kind is not (0 or 1)) continue;
            category = rowCategory;
            kept = checked(kept + size);
        }
        var count = reader.ReadInt32();
        if (total != count || stream.Length - stream.Position != count * 40L)
            throw new InvalidDataException("Invalid geometry length.");
        var triangles = new Tri[kept];
        var written = 0;
        for (var i = 0; i < rows.Length; i++) {
            var (size, kind) = rows[i];
            for (var j = 0; j < size; j++) {
                var a = Psc1Loader.ReadVertex(reader);
                var b = Psc1Loader.ReadVertex(reader);
                var c = Psc1Loader.ReadVertex(reader);
                if (reader.ReadInt32() != i) throw new InvalidDataException("Triangle refers to the wrong geometry row.");
                if (kind is 0 or 1) triangles[written++] = placement.Apply(a, b, c);
            }
        }

        // Schema 8 deliberately stores no session-local Revit ElementId. The address includes
        // the version GUID, so several retained versions cannot silently replace each other.
        var key = Wire.PlacedKey(document, link, address);
        var element = kept == 0 ? null : new ElementGeometry(key, subject, category, triangles,
            UniqueId: subject, DocumentKey: document, LinkInstanceUniqueId: link);
        return (element, count);

        string? Optional() => reader.ReadBoolean() ? ReadText(reader) : null;
    }

    private static string ReadText(BinaryReader reader) {
        var length = reader.Read7BitEncodedInt();
        if (length is < 0 or > MaxAddressBytes || length > reader.BaseStream.Length - reader.BaseStream.Position)
            throw new InvalidDataException("Invalid geometry string length.");
        return Utf8.GetString(reader.ReadBytes(length));
    }

    // LinkedGeometryStore's native frame is origin, basis X, basis Y, basis Z (four XYZ triples).
    private sealed class Placement {
        private readonly double[]? _frame;
        private readonly bool _mirrored;

        internal Placement(double[]? frame) {
            if (frame is null) return;
            if (frame.Length != 12 || frame.Any(x => !double.IsFinite(x)))
                throw new ArgumentException("placementMatrix must contain 12 numbers (origin and three basis vectors).");
            var determinant = (frame[4] * frame[8] - frame[5] * frame[7]) * frame[9]
                + (frame[5] * frame[6] - frame[3] * frame[8]) * frame[10]
                + (frame[3] * frame[7] - frame[4] * frame[6]) * frame[11];
            if (!double.IsFinite(determinant) || Math.Abs(determinant) <= 1e-12)
                throw new ArgumentException("placementMatrix has a singular basis.");
            this._frame = frame;
            this._mirrored = determinant < 0;
        }

        internal Tri Apply(Vector3 a, Vector3 b, Vector3 c) => this._mirrored
            ? new Tri(this.Apply(a), this.Apply(c), this.Apply(b))
            : new Tri(this.Apply(a), this.Apply(b), this.Apply(c));

        private Vector3 Apply(Vector3 v) {
            var f = this._frame;
            return f is null ? v : Psc1Loader.FiniteVertex(new Vector3(
                (float)(f[0] + v.X * f[3] + v.Y * f[6] + v.Z * f[9]),
                (float)(f[1] + v.X * f[4] + v.Y * f[7] + v.Z * f[10]),
                (float)(f[2] + v.X * f[5] + v.Y * f[8] + v.Z * f[11])));
        }
    }
}
