using System.IO;
using System.Numerics;
using System.Text;
using Newtonsoft.Json;

namespace Pe.Revit.Space;

internal sealed partial class LinkedGeometryStore {
    /// <summary>A record's key text and worksets, each read by its declared length, unverified. A field past
    ///     <see cref="MaxAddressBytes" /> or past the record, or an unreadable one, throws: a corrupt pack, discarded, so no record
    ///     is ever ineligible for the sample for its size.</summary>
    private (string Text, string Worksets) Prefix((long Offset, int Length) record) {
        var stream = this._stream!;
        stream.Position = record.Offset;
        using var reader = new BinaryReader(stream, Encoding.UTF8, true);
        if (record.Length < 4 || reader.ReadInt32() != Schema) throw new InvalidDataException("Geometry record schema mismatch");
        return (Field(), Field());
        string Field() {
            var length = ReadLength(reader);
            if (length < 0 || length > MaxAddressBytes || stream.Position + length > record.Offset + record.Length)
                throw new InvalidDataException("Impossible geometry record address length");
            var bytes = reader.ReadBytes(length);
            if (bytes.Length != length) throw new InvalidDataException("Truncated geometry record address");
            return Encoding.UTF8.GetString(bytes);
        }
    }

    // String lengths are non-negative Int32s. .NET Framework's decoder wraps an overflowing fifth byte.
    private static int ReadLength(BinaryReader reader) {
        var length = 0;
        for (var shift = 0; shift <= 28; shift += 7) {
            var next = reader.ReadByte();
            if (shift == 28 && next > 0x07) break;
            length |= (next & 0x7f) << shift;
            if (next < 0x80) return length;
        }
        throw new InvalidDataException("Invalid geometry record address length encoding");
    }

    private byte[] Digest(byte[] key, byte[] payload) {
        var hash = this._hash!;
        hash.Initialize();
        hash.TransformBlock(key, 0, key.Length, null, 0);
        var length = BitConverter.GetBytes(payload.Length);
        hash.TransformBlock(length, 0, length.Length, null, 0);
        // TransformFinalBlock returns a copy of its input, which the record checksum does not use.
        hash.TransformBlock(payload, 0, payload.Length, null, 0);
        hash.TransformFinalBlock(Array.Empty<byte>(), 0, 0);
        return hash.Hash!;
    }

    private static byte[] Encode(string text, string worksets, Geometry geometry) {
        using var payload = new MemoryStream();
        using (var writer = new BinaryWriter(payload, Encoding.UTF8, true)) {
            writer.Write(Schema); writer.Write(text); writer.Write(worksets);
            writer.Write(JsonConvert.SerializeObject(geometry.Rows)); writer.Write(JsonConvert.SerializeObject(geometry.Acquisition));
            writer.Write(geometry.Triangles.Length);
            foreach (var triangle in geometry.Triangles) {
                Write(triangle.A); Write(triangle.B); Write(triangle.C); writer.Write(triangle.Prim);
            }
            void Write(Vector3 point) { writer.Write(point.X); writer.Write(point.Y); writer.Write(point.Z); }
        }
        return payload.ToArray();
    }

    private static (string Text, string Worksets, Geometry Geometry) Decode(byte[] bytes) {
        using var reader = new BinaryReader(new MemoryStream(bytes));
        if (reader.ReadInt32() != Schema) throw new InvalidDataException("Geometry schema mismatch");
        var text = reader.ReadString();
        var worksets = reader.ReadString();
        var rows = JsonConvert.DeserializeObject<PrimRow[]>(reader.ReadString()) ?? throw new InvalidDataException("Missing geometry rows");
        var acquisition = JsonConvert.DeserializeObject<Acquisition>(reader.ReadString()) ?? throw new InvalidDataException("Missing acquisition evidence");
        if (acquisition.Placement is null || string.IsNullOrEmpty(acquisition.SubjectUniqueId)
            || acquisition.Outcome is not (AcquisitionOutcome.Acquired or AcquisitionOutcome.Empty or AcquisitionOutcome.Partial or AcquisitionOutcome.Failed or AcquisitionOutcome.OutsideScope)
            || rows.Any(r => r.UniqueId != acquisition.SubjectUniqueId)
            || (rows.Length > 0) != (acquisition.Outcome is AcquisitionOutcome.Acquired or AcquisitionOutcome.Partial))
            throw new InvalidDataException("Invalid acquisition evidence");
        var count = reader.ReadInt32();
        if (count < 0 || count > MaxEntryBytes / 40 || rows.Any(r => r.Triangles < 0)
            || rows.Sum(r => (long)r.Triangles) != count || reader.BaseStream.Length - reader.BaseStream.Position != count * 40L)
            throw new InvalidDataException("Invalid geometry length");
        var triangles = new Tri[count];
        for (var i = 0; i < count; i++) triangles[i] = new Tri {
            A = new Vector3(reader.ReadSingle(), reader.ReadSingle(), reader.ReadSingle()),
            B = new Vector3(reader.ReadSingle(), reader.ReadSingle(), reader.ReadSingle()),
            C = new Vector3(reader.ReadSingle(), reader.ReadSingle(), reader.ReadSingle()), Prim = reader.ReadInt32()
        };
        return (text, worksets, new Geometry(rows, triangles, acquisition));
    }
}
