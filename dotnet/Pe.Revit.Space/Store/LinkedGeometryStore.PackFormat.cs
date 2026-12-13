using System.IO;
using Extrusion = Pe.Shared.RevitData.Space.Extrusion;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;

namespace Pe.Revit.Space;

internal sealed partial class LinkedGeometryStore {
    private const int Magic = 0x47455350; // PSEG
    private const int EndMagic = 0x50534547; // GESP
    private const int DigestBytes = 32;
    private const int MaxEntryBytes = 32 << 20;
    private const int MaxSegmentBytes = 32 << 20;
    private const int MaxAddressBytes = 64 << 10;
    internal const int MaxIndexEntries = 16_384; // Rotate to another segment at either limit.
    private static readonly Encoding Utf8 = new UTF8Encoding(false, true);

    private sealed record Entry(string Text, int Offset, int Length, byte[] Checksum);
    private sealed class Segment(string path, string worksets, Entry[] entries, long length, DateTime stamp) {
        internal readonly string Path = path;
        internal readonly string Worksets = worksets;
        internal readonly Entry[] Entries = entries;
        internal readonly long Length = length;
        internal DateTime Stamp = stamp;
        internal volatile bool Removed;
    }

    // Header | contiguous records | worksets, count, (address, offset, length, SHA256)*,
    // SHA256(header + directory) | Int64 footer length | GESP. The directory digest binds
    // the ordered payload checksums to the identity and nonce without reading all triangles.
    private static void WriteSegment(FileStream file, string identity, Guid nonce, string worksets,
        MemoryStream payload, IEnumerable<Entry> entries, int count) {
        using var metadata = new MemoryStream();
        using var writer = new BinaryWriter(metadata, Utf8, true);
        writer.Write(Magic);
        writer.Write(Schema);
        writer.Write(identity);
        writer.Write(nonce.ToByteArray());
        var header = (int)metadata.Length;
        file.Write(metadata.GetBuffer(), 0, header);
        payload.WriteTo(file);
        writer.Write(worksets);
        writer.Write(count);
        foreach (var entry in entries) {
            writer.Write(entry.Text);
            writer.Write(header + entry.Offset);
            writer.Write(entry.Length);
            writer.Write(entry.Checksum);
        }
        using var sha = SHA256.Create();
        writer.Write(sha.ComputeHash(metadata.GetBuffer(), 0, (int)metadata.Length));
        writer.Write(metadata.Length - header);
        writer.Write(EndMagic);
        file.Write(metadata.GetBuffer(), header, (int)metadata.Length - header);
        file.Flush(true);
    }

    private static FileStream Reader(string path) =>
        new(path, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete, 4096, FileOptions.RandomAccess);

    private static Segment ReadDirectory(FileInfo file, string identity) {
        using var stream = Reader(file.FullName);
        using var reader = new BinaryReader(stream, Utf8, true);
        if (stream.Length < 12 || stream.Length > 4L * MaxSegmentBytes || reader.ReadInt32() != Magic
            || reader.ReadInt32() != Schema || reader.ReadString() != identity
            || new Guid(reader.ReadBytes(16)).ToString("N") != Path.GetFileNameWithoutExtension(file.Name))
            throw new InvalidDataException("Geometry segment identity mismatch");
        var header = (int)stream.Position;
        stream.Position = stream.Length - 12;
        var footer = reader.ReadInt64();
        var end = stream.Length - 12 - footer;
        if (reader.ReadInt32() != EndMagic || footer < DigestBytes + 5 || footer > 2L * MaxSegmentBytes
            || end <= header || end > header + 2L * MaxSegmentBytes)
            throw new InvalidDataException("Invalid segment footer length");
        var bytes = new byte[header + (int)footer - DigestBytes];
        stream.Position = 0;
        ReadFully(stream, bytes, 0, header);
        stream.Position = end;
        ReadFully(stream, bytes, header, bytes.Length - header);
        using var sha = SHA256.Create();
        if (!sha.ComputeHash(bytes).AsSpan().SequenceEqual(reader.ReadBytes(DigestBytes)))
            throw new InvalidDataException("Geometry directory checksum mismatch");
        using var index = new BinaryReader(new MemoryStream(bytes, header, bytes.Length - header), Utf8);
        var worksets = index.ReadString();
        var count = index.ReadInt32();
        if (count is < 1 or > MaxIndexEntries || Utf8.GetByteCount(worksets) > MaxAddressBytes)
            throw new InvalidDataException("Invalid geometry directory");
        var entries = new Entry[count];
        var offset = header;
        for (var i = 0; i < count; i++) {
            var entry = new Entry(index.ReadString(), index.ReadInt32(), index.ReadInt32(), index.ReadBytes(DigestBytes));
            if (entry.Offset != offset || entry.Length is < 1 or > MaxEntryBytes || offset + entry.Length > end
                || entry.Checksum.Length != DigestBytes || Utf8.GetByteCount(entry.Text) > MaxAddressBytes)
                throw new InvalidDataException("Invalid geometry record bounds");
            entries[i] = entry;
            offset += entry.Length;
        }
        if (offset != end || index.BaseStream.Position != index.BaseStream.Length)
            throw new InvalidDataException("Incomplete geometry directory");
        return new Segment(file.FullName, worksets, entries, stream.Length, file.LastWriteTimeUtc);
    }

    private static void ReadFully(Stream stream, byte[] buffer, int offset, int length) {
        while (length > 0) {
            var read = stream.Read(buffer, offset, length);
            if (read == 0) throw new EndOfStreamException();
            offset += read;
            length -= read;
        }
    }

    private static void Encode(MemoryStream stream, string text, Geometry geometry) {
        using var writer = new BinaryWriter(stream, Utf8, true);
        writer.Write(text);
        var acquisition = geometry.Acquisition;
        writer.Write(acquisition.Placement.HostDocumentKey);
        Optional(acquisition.Placement.LinkUniqueId);
        writer.Write(acquisition.SubjectUniqueId);
        writer.Write((byte)acquisition.Outcome);
        writer.Write((byte)acquisition.Reason);
        writer.Write(geometry.Rows.Length);
        foreach (var row in geometry.Rows) {
            if (row.UniqueId != acquisition.SubjectUniqueId) throw new InvalidDataException("Geometry subject mismatch");
            writer.Write(row.Source);
            writer.Write(row.Category);
            writer.Write((byte)row.Kind);
            writer.Write(row.Box.MinX); writer.Write(row.Box.MinY); writer.Write(row.Box.MinZ);
            writer.Write(row.Box.MaxX); writer.Write(row.Box.MaxY); writer.Write(row.Box.MaxZ);
            writer.Write(row.Triangles);
            Optional(row.Layer);
            writer.Write(row.Extrusion is not null);
            if (row.Extrusion is { } extrusion) {
                writer.Write(extrusion.MaxHeightFt);
                writer.Write(extrusion.Reasons.Count);
                foreach (var reason in extrusion.Reasons) writer.Write(reason);
            }
            writer.Write((byte)row.HeightRole);
        }
        writer.Write(geometry.Triangles.Length);
        var raw = MemoryMarshal.Cast<Tri, byte>(geometry.Triangles.AsSpan());
        var start = (int)stream.Position;
        stream.SetLength(start + raw.Length);
        raw.CopyTo(stream.GetBuffer().AsSpan(start));
        stream.Position = stream.Length;
        void Optional(string? value) {
            writer.Write(value is not null);
            if (value is not null) writer.Write(value);
        }
    }

    private static Pe.Shared.RevitData.Space.Placement ReadPlacement(BinaryReader reader, Entry entry) {
        if (reader.ReadString() != entry.Text) throw new InvalidDataException("Geometry address mismatch");
        return new(reader.ReadString(), reader.ReadBoolean() ? reader.ReadString() : null);
    }

    private static Geometry Decode(byte[] bytes, int offset, Entry entry, long liveElementId) {
        using var stream = new MemoryStream(bytes, offset, entry.Length, false);
        using var reader = new BinaryReader(stream, Utf8);
        var placement = ReadPlacement(reader, entry);
        var acquisition = new Acquisition(placement, reader.ReadString(), (AcquisitionOutcome)reader.ReadByte(), (AcquisitionReason)reader.ReadByte());
        var rowCount = reader.ReadInt32();
        if (string.IsNullOrEmpty(acquisition.SubjectUniqueId) || rowCount < 0 || rowCount > entry.Length / 61
            || acquisition.Outcome is not (AcquisitionOutcome.Acquired or AcquisitionOutcome.Partial or AcquisitionOutcome.Empty or AcquisitionOutcome.OutsideScope)
            || (rowCount > 0) != (acquisition.Outcome is AcquisitionOutcome.Acquired or AcquisitionOutcome.Partial))
            throw new InvalidDataException("Invalid geometry acquisition");
        var rows = new PrimRow[rowCount];
        long total = 0;
        for (var i = 0; i < rows.Length; i++) {
            var source = reader.ReadInt32();
            var category = reader.ReadString();
            var kind = (PrimKind)reader.ReadByte();
            var box = new Aabb(reader.ReadDouble(), reader.ReadDouble(), reader.ReadDouble(), reader.ReadDouble(), reader.ReadDouble(), reader.ReadDouble());
            var size = reader.ReadInt32();
            if (size < 0 || kind > PrimKind.Element) throw new InvalidDataException("Invalid geometry row");
            total += size;
            var layer = Optional();
            Extrusion? extrusion = null;
            if (reader.ReadBoolean()) {
                var height = reader.ReadDouble();
                var reasons = reader.ReadInt32();
                if (reasons < 0 || reasons > stream.Length - stream.Position) throw new InvalidDataException("Invalid extrusion");
                var list = new string[reasons];
                for (var j = 0; j < list.Length; j++) list[j] = reader.ReadString();
                extrusion = new Extrusion(height, list);
            }
            rows[i] = new PrimRow(source, liveElementId, acquisition.SubjectUniqueId, category, kind, box, size,
                layer, extrusion, (HeightRole)reader.ReadByte());
        }
        var count = reader.ReadInt32();
        if (total != count || stream.Length - stream.Position != count * 40L)
            throw new InvalidDataException("Invalid geometry length");
        var triangles = new Tri[count];
        bytes.AsSpan(offset + (int)stream.Position, count * 40).CopyTo(MemoryMarshal.Cast<Tri, byte>(triangles.AsSpan()));
        return new Geometry(rows, triangles, acquisition);

        string? Optional() => reader.ReadBoolean() ? reader.ReadString() : null;
    }
}
