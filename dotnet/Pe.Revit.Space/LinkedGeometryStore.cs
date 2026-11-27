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
///     decode, key, header identity, record length or tripwire mismatch) discards the whole file (kaitpw, 2026-11-24).
/// </summary>
/// <param name="directory">The pack's own directory, which holds <c>geometry.pack</c>.</param>
/// <param name="identity">Written into the pack header and verified on open, so a pack serves only the identity it was built for.</param>
internal sealed class LinkedGeometryStore(string directory, string identity = "") : IDisposable {
    private const int Schema = 4;
    /// <summary>Bump whenever <see cref="Ingest" /> output changes: every stored record is then a different pack.</summary>
    private const string Representation = "medium-fine-symbol-v3";
    private const int PackMagic = 0x314B5047; // GPK1.
    private const int RecordHeaderBytes = 32 + 4 + 32; // Key, payload length, checksum.
    private const long MaxEntryBytes = 32L * 1024 * 1024;
    private const long MaxStoreBytes = 1024L * 1024 * 1024;
    // Walden ARCH has 571,120 elements. ponytail: about 200 B of index per key (1M keys is about 200 MB while a pack is open);
    // byte-array keys would halve it if a pack ever holds that many.
    internal const int MaxIndexEntries = 1 << 20;
    /// <summary>Pack generations (the random header nonce) whose tripwire passed in this process. It runs once per generation,
    ///     before its first hit; a pack discarded, retired or pruned and refilled at the same path is a new generation.</summary>
    internal static readonly HashSet<string> Witnessed = new(StringComparer.Ordinal);
    private readonly Dictionary<string, (long Offset, int Length)> _index = new(StringComparer.Ordinal);
    private FileStream? _stream;
    private SHA256? _hash;
    private bool _operation;
    private bool _unavailable;
    private string _generation = "";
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

    /// <summary>A loaded link's pack: one per Revit build, representation, link Source, open worksets and placement. Rows are host-frame.</summary>
    internal static LinkedGeometryStore? ForLink(Document doc, Transform transform) {
        try {
            if (!doc.IsLinked || doc.IsModified) return null;
            using var loaded = Document.GetDocumentVersion(doc);
            var identity = $"{Schema}|{Representation}|{doc.Application.VersionNumber}|{doc.Application.VersionBuild}|link|{LinkSource(doc)}|{Worksets(doc)}|{Placement(transform)}";
            return new LinkedGeometryStore(Directory(identity), identity) { _session = loaded.VersionGUID };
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
            return new LinkedGeometryStore(Directory(identity), identity);
        } catch (Exception ex) {
            Log.Debug(ex, "Host geometry cache identity unavailable; extracting current geometry");
            return null;
        }
    }

    /// <summary>The link's open user worksets. A closed neighbour can change the join geometry of an element whose VersionGuid
    ///     is kept, so another workset state opens another pack. UNPROVEN on Revit: no workshared link fixture has run it.</summary>
    private static string Worksets(Document doc) => !doc.IsWorkshared ? "" : string.Join(",", new FilteredWorksetCollector(doc)
        .OfKind(WorksetKind.UserWorkset).Where(w => w.IsOpen).Select(w => w.Id.IntegerValue).OrderBy(id => id));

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
            // Delete sharing lets Discard rename a rejected pack while still holding it; no other process can write it meanwhile.
            this._stream = new FileStream(this.PackPath, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.Read | FileShare.Delete, 65536);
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
                writer.Write(PackMagic); writer.Write(Schema); writer.Write(identity); writer.Write(Guid.NewGuid().ToByteArray()); writer.Flush();
            } else if (this._stream.Length < 8 || reader.ReadInt32() != PackMagic || reader.ReadInt32() != Schema)
                throw new InvalidDataException("Invalid geometry pack header");
            this._stream.Position = 8;
            if (reader.ReadString() != identity) throw new InvalidDataException("Geometry pack identity mismatch");
            var nonce = reader.ReadBytes(16);
            if (nonce.Length != 16) throw new InvalidDataException("Invalid geometry pack header");
            this._generation = Key(nonce);
            var complete = this._stream.Position;
            while (this._stream.Length - this._stream.Position >= RecordHeaderBytes) {
                var key = reader.ReadBytes(32);
                var length = reader.ReadInt32();
                this._stream.Position += 32; // Payload checksum is verified only when this entry is read.
                if (length < 1 || length + (long)RecordHeaderBytes > MaxEntryBytes) throw new InvalidDataException("Impossible geometry record length");
                // ponytail: only the last record can run past EOF, so that is a torn append. A middle length corrupted into a
                // possible value that also runs past EOF looks the same; the records it hides are dropped, never served.
                if (this._stream.Length - this._stream.Position < length) break;
                var name = Key(key);
                if (this._index.Count >= MaxIndexEntries && !this._index.ContainsKey(name)) throw new InvalidDataException("Geometry pack exceeds its index limit");
                this._index[name] = (this._stream.Position, length);
                this._stream.Position += length;
                complete = this._stream.Position;
            }
            // Only a complete structural prefix is authoritative after an interrupted append. A torn tail is not an anomaly.
            if (complete != this._stream.Length) this._stream.SetLength(complete);
            if (witness is not null && this._index.Count > 0 && !Witnessed.Contains(this._generation)) {
                var clock = System.Diagnostics.Stopwatch.StartNew();
                try { this.Tripwire(witness); }
                finally { this.Stats.TripwireMilliseconds = clock.Elapsed.TotalMilliseconds; }
                // The pruning rule: a sample that is mostly dead records means the pack holds mostly old versions, so it is
                // retired whole and refills with live ones. A full pack of live records stays and serves what it holds.
                if (this.Stats.Dead * 2 > this.Stats.Sampled) { this.Retire(); return this; }
                Witnessed.Add(this._generation);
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
                // A full pack admits nothing new and keeps serving what it holds. It leaves through the tripwire's dead-majority
                // retirement (Open), or Prune: 30 days unused, or least recently used past the 1 GiB store cap.
                this.Stats.Full = true;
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
        StoredFile.Refuse(this.Remove(), StoredPolicy.Discard, "Geometry cache", exception);
    }

    /// <summary>Not an anomaly, so no notice: the pack leaves its path and is deleted.</summary>
    private void Retire() {
        this.Stats.Retired = true;
        var path = this.Remove();
        try { File.Delete(path); }
        catch (Exception ex) { Log.Debug(ex, "Retired geometry pack delete ignored at {Path}", path); }
    }

    /// <summary>
    ///     Takes the pack out of its path while this process still holds the write handle, so no other process can open what
    ///     this one rejected: a rename to a unique tombstone or, when another handle blocks the rename, an empty file in place.
    ///     Returns the path that now holds the rejected bytes.
    /// </summary>
    private string Remove() {
        var path = this.PackPath;
        if (this._stream is not null) {
            var tombstone = $"{path}.{Guid.NewGuid():N}.rejected";
            try {
                File.Move(path, tombstone);
                path = tombstone;
            } catch (Exception ex) {
                Log.Debug(ex, "Geometry pack rename refused at {Path}; emptying it in place", path);
                this._stream.SetLength(0);
            }
        }
        this.Close();
        return path;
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
        public bool Discarded, Full, Retired;
        public double TripwireMilliseconds;
        public GeometryReuse Report() => new(this.Hits, this.Misses, this.Appended, this.Volatile, this.Sampled, this.Dead, this.Mismatched, this.Discarded, this.Full, this.Retired) {
            TripwireMilliseconds = Math.Round(this.TripwireMilliseconds, 1)
        };
    }
}
