using System.Globalization;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using Newtonsoft.Json;
using Pe.Revit.Loader.Documents;
using Pe.Shared.Product;
using Serilog;
using Pe.Shared.StorageRuntime;

namespace Pe.Revit.Space;

/// <summary>
///     One operation's buffered geometry pack and derived offset index. No geometry or native object is retained.
///     A link pack is keyed per element version, so it is reused across Revit restarts and link versions: a record
///     serves only the element whose live <c>VersionGuid</c> it was stored under. Any identity anomaly (checksum,
///     decode, key, header or tripwire mismatch) discards the whole file (kaitpw, 2026-11-24).
/// </summary>
internal sealed class LinkedGeometryStore(string directory) : IDisposable {
    private const int Schema = 3;
    /// <summary>Bump whenever <see cref="Ingest" /> output changes: every stored record is then a different pack.</summary>
    private const string Representation = "medium-fine-symbol-v3";
    private const int PackMagic = 0x314B5047; // GPK1.
    private const int RecordHeaderBytes = 32 + 4 + 32; // Key, payload length, checksum.
    private const long MaxEntryBytes = 32L * 1024 * 1024;
    private const long MaxStoreBytes = 1024L * 1024 * 1024;
    // Walden ARCH has 571,120 elements. ponytail: about 200 B of index per key (1M keys is about 200 MB while a pack is open);
    // byte-array keys would halve it if a pack ever holds that many.
    internal const int MaxIndexEntries = 1 << 20;
    /// <summary>Packs whose tripwire ran in this process; it runs once per pack, before the pack's first hit.</summary>
    internal static readonly HashSet<string> Witnessed = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, (long Offset, int Length)> _index = new(StringComparer.Ordinal);
    private FileStream? _stream;
    private SHA256? _hash;
    private bool _operation;
    private bool _unavailable;
    /// <summary>A link pack's document version GUID this session: an element carrying it was touched in this open.</summary>
    private Guid? _session;
    internal sealed record Geometry(PrimRow[] Rows, Tri[] Triangles, Acquisition Acquisition);
    internal Counters Stats { get; } = new();
    internal string PackPath => Path.Combine(directory, "geometry.pack");
    private static string Root => ProductRuntimeLayout.Current.Cache.ResolveModuleCachePath("space-linked-geometry");

    /// <summary>The link's Source, the one identity reuse is keyed on; reuse never crosses Sources.</summary>
    // Rule: Source is the SDK's document identity. It does not apply yet: the SDK names no linked document, so the
    // interim is GetDocumentKey (cloud model id, else path). Boundary: a renamed or moved link misses; nothing is served
    // stale, because every record is keyed on its element's own VersionGuid. Swap this one line for the SDK Source.
    internal static string LinkSource(Document doc) => PeDocumentIdentity.KeyOf(doc).Value;

    /// <summary>A loaded link's pack: one per Revit build, representation, link Source and placement. Rows are host-frame.</summary>
    internal static LinkedGeometryStore? ForLink(Document doc, Transform transform) {
        try {
            if (!doc.IsLinked || doc.IsModified) return null;
            using var loaded = Document.GetDocumentVersion(doc);
            var identity = $"{Schema}|{Representation}|{doc.Application.VersionNumber}|{doc.Application.VersionBuild}|link|{LinkSource(doc)}|{Placement(transform)}";
            return new LinkedGeometryStore(Directory(identity)) { _session = loaded.VersionGUID };
        } catch (Exception ex) {
            Log.Debug(ex, "Linked geometry cache identity unavailable; extracting current geometry");
            return null;
        }
    }

    /// <summary>A clean saved host's pack for one SDK open lifetime and epoch (<paramref name="generation" />). Never reused across opens.</summary>
    internal static LinkedGeometryStore? ForHost(Document doc, string generation) {
        try {
            if (doc.IsModified || doc.IsModifiable) return null;
            using var loaded = Document.GetDocumentVersion(doc);
            if (loaded.VersionGUID == Guid.Empty || loaded.NumberOfSaves < 1) return null;
            var identity = $"{Schema}|{Representation}|{doc.Application.VersionNumber}|{doc.Application.VersionBuild}|{generation}||{PeDocumentIdentity.SourceOf(doc).Value}|{loaded.VersionGUID:D}|{loaded.NumberOfSaves}|{Placement(Transform.Identity)}";
            return new LinkedGeometryStore(Directory(identity));
        } catch (Exception ex) {
            Log.Debug(ex, "Host geometry cache identity unavailable; extracting current geometry");
            return null;
        }
    }

    private static string Placement(Transform transform) => string.Join(",", new[] { transform.Origin, transform.BasisX, transform.BasisY, transform.BasisZ }
        .SelectMany(p => new[] { p.X, p.Y, p.Z }).Select(v => v.ToString("R", CultureInfo.InvariantCulture)));

    private static string Directory(string identity) {
        using var hash = SHA256.Create();
        return Path.Combine(Root, Key(hash.ComputeHash(Encoding.UTF8.GetBytes(identity))));
    }

    /// <param name="witness">A link pack's tripwire: given a stored record's key text, a fresh capture of that element, or null when
    ///     the element is gone or its version moved on (a dead record). Runs once per pack per process, before any hit.</param>
    internal LinkedGeometryStore Open(Func<string, Geometry?>? witness = null) {
        if (this._operation) return this;
        this._operation = true;
        try {
            System.IO.Directory.CreateDirectory(directory);
            this._hash = SHA256.Create();
            this._stream = new FileStream(this.PackPath, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.Read, 65536);
        } catch (Exception ex) {
            // Another process holding the pack is not an anomaly: this operation reads fresh.
            this._unavailable = true;
            Log.Debug(ex, "Linked geometry pack unavailable at {Path}; extracting current geometry", this.PackPath);
            return this;
        }
        try {
            if (this._stream.Length > MaxStoreBytes) throw new InvalidDataException("Geometry pack exceeds its storage limit");
            using var reader = new BinaryReader(this._stream, Encoding.UTF8, true);
            if (this._stream.Length == 0) {
                this._stream.Position = 0;
                using var writer = new BinaryWriter(this._stream, Encoding.UTF8, true);
                writer.Write(PackMagic); writer.Write(Schema); writer.Flush();
            } else if (this._stream.Length < 8 || reader.ReadInt32() != PackMagic || reader.ReadInt32() != Schema)
                throw new InvalidDataException("Invalid geometry pack header");
            long complete = 8;
            this._stream.Position = complete;
            while (this._stream.Length - this._stream.Position >= RecordHeaderBytes) {
                var key = reader.ReadBytes(32);
                var length = reader.ReadInt32();
                this._stream.Position += 32; // Payload checksum is verified only when this entry is read.
                if (length < 1 || length + (long)RecordHeaderBytes > MaxEntryBytes || this._stream.Length - this._stream.Position < length) break;
                var name = Key(key);
                if (this._index.Count >= MaxIndexEntries && !this._index.ContainsKey(name)) throw new InvalidDataException("Geometry pack exceeds its index limit");
                this._index[name] = (this._stream.Position, length);
                this._stream.Position += length;
                complete = this._stream.Position;
            }
            // Only a complete structural prefix is authoritative after an interrupted append. A torn tail is not an anomaly.
            if (complete != this._stream.Length) this._stream.SetLength(complete);
            if (witness is not null && this._index.Count > 0 && Witnessed.Add(this.PackPath)) {
                var clock = System.Diagnostics.Stopwatch.StartNew();
                try { this.Tripwire(witness); }
                finally { this.Stats.TripwireMilliseconds = clock.Elapsed.TotalMilliseconds; }
            }
        } catch (Exception ex) {
            this.Discard(ex);
        }
        return this;
    }

    /// <summary>
    ///     Re-reads <c>clamp(ceil(1%), 8, 64)</c> random records against a fresh capture. A dead record is churn; any other
    ///     difference is an anomaly and throws, so <see cref="Open" /> discards the pack before any record is served.
    ///     The comparison is byte-exact over the encoded payload (rows, acquisition outcome and reason, float32 vertices).
    /// </summary>
    private void Tripwire(Func<string, Geometry?> witness) {
        var names = this._index.Keys.ToArray();
        var take = Math.Min(names.Length, Math.Max(8, Math.Min(64, (names.Length + 99) / 100)));
        using var random = RandomNumberGenerator.Create();
        var bytes = new byte[4];
        for (var i = 0; i < take; i++) {
            // Partial Fisher-Yates from a cryptographic source, so the sample cannot be predicted.
            random.GetBytes(bytes);
            var j = i + (int)(BitConverter.ToUInt32(bytes, 0) % (uint)(names.Length - i));
            (names[i], names[j]) = (names[j], names[i]);
            var (text, stored, payload) = this.Load(names[i]);
            this.Stats.Sampled++;
            if (witness(text) is not { } fresh) { this.Stats.Dead++; continue; }
            if (!Encode(text, fresh with { Acquisition = fresh.Acquisition with { Placement = stored.Acquisition.Placement } }).SequenceEqual(payload)) {
                this.Stats.Mismatched++;
                throw new InvalidDataException($"Geometry pack tripwire mismatch for {text}");
            }
        }
    }

    /// <summary>The verb read of one element. A link record keys on the element's own version and is refused (captured, served,
    ///     never stored) when the element carries no version or this session's version.</summary>
    internal Geometry Read(Element element, bool curves, Func<Geometry> capture) {
        var kind = curves ? "curves" : "mesh";
        if (this._session is not { } session) return this.Read($"{element.UniqueId}/{kind}", capture);
        var version = element.VersionGuid;
        if (element.Document.IsModified || version == Guid.Empty || version == session) { this.Stats.Volatile++; return capture(); }
        return this.Read($"{element.UniqueId}|{version:D}|{kind}", capture);
    }

    internal Geometry Read(string text, Func<Geometry> capture) {
        // Standalone callers get a one-read operation; partition builds explicitly share one open stream.
        var ownsOperation = !this._operation;
        if (ownsOperation) this.Open();
        try {
            var key = this._hash?.ComputeHash(Encoding.UTF8.GetBytes(text));
            var name = key is null ? "" : Key(key);
            if (!this._unavailable && this._index.ContainsKey(name)) {
                try {
                    var hit = this.Load(name).Geometry;
                    this.Stats.Hits++;
                    return hit;
                } catch (Exception ex) {
                    // Hits already served this operation passed their own checksum and key; they are not suspect.
                    this.Discard(ex);
                }
            }
            this.Stats.Misses++;
            var geometry = capture();
            if (this._unavailable || this._stream is null || key is null) return geometry;
            this.Append(key, name, text, geometry);
            return geometry;
        } finally { if (ownsOperation) this.Dispose(); }
    }

    private void Append(byte[] key, string name, string text, Geometry geometry) {
        try {
            if (geometry.Triangles.LongLength * 40 + RecordHeaderBytes > MaxEntryBytes) return;
            var bytes = Encode(text, geometry);
            if (bytes.Length + RecordHeaderBytes > MaxEntryBytes) return;
            var append = this._stream!.Length;
            if (append + RecordHeaderBytes + bytes.Length > MaxStoreBytes || (this._index.Count >= MaxIndexEntries && !this._index.ContainsKey(name))) {
                // ponytail: discard-when-full. Old element versions are dead records inside a live file, and compaction would
                // visit every element. Ceiling: one cold read per link when its pack fills. Upgrade: keep records hit in the
                // last N sessions through a hit-log sidecar.
                this.Stats.Full = true;
                this.Close();
                File.Delete(this.PackPath);
                return;
            }
            this._stream.Position = append;
            try {
                using var writer = new BinaryWriter(this._stream, Encoding.UTF8, true);
                writer.Write(key); writer.Write(bytes.Length); writer.Write(this.Digest(key, bytes)); writer.Write(bytes);
                this._index[name] = (append + RecordHeaderBytes, bytes.Length);
                this.Stats.Appended++;
            } catch {
                this._stream.SetLength(append);
                throw;
            }
        } catch (Exception ex) {
            this.Close();
            Log.Debug(ex, "Linked geometry pack append ignored at {Path}", this.PackPath);
        }
    }

    /// <summary>One record, verified: checksum, the key text hashing to its record key, then a valid decode. Throws on any anomaly.</summary>
    private (string Text, Geometry Geometry, byte[] Payload) Load(string name) {
        var (offset, length) = this._index[name];
        var stream = this._stream!;
        stream.Position = offset - RecordHeaderBytes;
        using var reader = new BinaryReader(stream, Encoding.UTF8, true);
        var key = reader.ReadBytes(32);
        stream.Position += 4;
        var checksum = reader.ReadBytes(32);
        var bytes = reader.ReadBytes(length);
        if (bytes.Length != length || !this.Digest(key, bytes).SequenceEqual(checksum))
            throw new InvalidDataException("Geometry pack checksum mismatch");
        var (text, geometry) = Decode(bytes);
        if (Key(this._hash!.ComputeHash(Encoding.UTF8.GetBytes(text))) != name) throw new InvalidDataException("Geometry pack key mismatch");
        return (text, geometry, bytes);
    }

    private void Close() {
        this._unavailable = true;
        this._index.Clear();
        this._stream?.Dispose();
        this._stream = null;
    }

    private void Discard(Exception exception) {
        this.Stats.Discarded = true;
        this.Close();
        StoredFile.Refuse(this.PackPath, StoredPolicy.Discard, "Geometry cache", exception);
    }

    private byte[] Digest(byte[] key, byte[] payload) {
        var hash = this._hash!;
        hash.Initialize();
        hash.TransformBlock(key, 0, key.Length, null, 0);
        var length = BitConverter.GetBytes(payload.Length);
        hash.TransformBlock(length, 0, length.Length, null, 0);
        hash.TransformFinalBlock(payload, 0, payload.Length);
        return hash.Hash!;
    }

    private static byte[] Encode(string text, Geometry geometry) {
        using var payload = new MemoryStream();
        using (var writer = new BinaryWriter(payload, Encoding.UTF8, true)) {
            writer.Write(Schema); writer.Write(text);
            writer.Write(JsonConvert.SerializeObject(geometry.Rows)); writer.Write(JsonConvert.SerializeObject(geometry.Acquisition));
            writer.Write(geometry.Triangles.Length);
            foreach (var triangle in geometry.Triangles) {
                Write(triangle.A); Write(triangle.B); Write(triangle.C); writer.Write(triangle.Prim);
            }
            void Write(Vector3 point) { writer.Write(point.X); writer.Write(point.Y); writer.Write(point.Z); }
        }
        return payload.ToArray();
    }

    private static (string Text, Geometry Geometry) Decode(byte[] bytes) {
        using var reader = new BinaryReader(new MemoryStream(bytes));
        if (reader.ReadInt32() != Schema) throw new InvalidDataException("Geometry schema mismatch");
        var text = reader.ReadString();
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
        return (text, new Geometry(rows, triangles, acquisition));
    }

    public void Dispose() {
        try { this._stream?.Dispose(); }
        catch (Exception ex) { Log.Debug(ex, "Linked geometry pack close ignored"); }
        finally {
            if (this._stream is not null) {
                try { File.SetLastWriteTimeUtc(this.PackPath, DateTime.UtcNow); }
                catch (Exception ex) { Log.Debug(ex, "Linked geometry pack touch ignored"); }
            }
            this._stream = null;
            this._hash?.Dispose(); this._hash = null;
            this._index.Clear(); this._operation = false; this._unavailable = false;
        }
    }

    internal static void Prune() {
        try {
            if (!System.IO.Directory.Exists(Root)) return;
            var files = new DirectoryInfo(Root).EnumerateFiles("*", SearchOption.AllDirectories)
                .OrderByDescending(f => f.LastWriteTimeUtc).ToList();
            long kept = 0;
            foreach (var file in files) {
                if (file.LastWriteTimeUtc < DateTime.UtcNow.AddDays(-30) || kept + file.Length > MaxStoreBytes) file.Delete();
                else kept += file.Length;
            }
            foreach (var child in System.IO.Directory.EnumerateDirectories(Root))
                if (!System.IO.Directory.EnumerateFileSystemEntries(child).Any()) System.IO.Directory.Delete(child);
        } catch (Exception ex) { Log.Debug(ex, "Linked geometry cache cleanup ignored"); }
    }

    private static string Key(byte[] bytes) => BitConverter.ToString(bytes).Replace("-", "").ToLowerInvariant();

    /// <summary>One operation's reuse, reported per source in <see cref="GeometrySourceCost.Reuse" />.</summary>
    internal sealed class Counters {
        public int Hits, Misses, Appended, Volatile, Dead, Sampled, Mismatched;
        public bool Discarded, Full;
        public double TripwireMilliseconds;
        public GeometryReuse Report() => new(this.Hits, this.Misses, this.Appended, this.Volatile, this.Sampled, this.Dead, this.Mismatched, this.Discarded, this.Full) {
            TripwireMilliseconds = Math.Round(this.TripwireMilliseconds, 1)
        };
    }
}
