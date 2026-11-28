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
///     A link record is addressed by element version alone (UniqueId, VersionGuid, kind), so it is reused across Revit
///     restarts, link versions, files and placements: a record serves only the element whose live <c>VersionGuid</c> it was
///     stored under, and only under the open worksets it was captured with. Any identity anomaly (checksum,
///     decode, key, header identity, record length or tripwire mismatch) discards the whole file (kaitpw, 2026-11-24).
///     One owner per pack file: an operation holds its pack with no sharing, so a discard truncates in place and no other
///     process can read, write or delete it meanwhile.
/// </summary>
/// <param name="directory">The pack's own directory, which holds <c>geometry.pack</c>.</param>
/// <param name="identity">Written into the pack header and verified on open, so a pack serves only the identity it was built for.</param>
internal sealed class LinkedGeometryStore(string directory, string identity = "") : IDisposable {
    // 6: one link pack per Revit build and representation; records are link-frame and carry their open worksets.
    private const int Schema = 6;
    /// <summary>Bump whenever <see cref="Ingest" /> output changes: every stored record is then a different pack.</summary>
    private const string Representation = "medium-fine-symbol-v3";
    private const int PackMagic = 0x314B5047; // GPK1.
    private const int RecordHeaderBytes = 32 + 4 + 32; // Key, payload length, checksum.
    private const long MaxEntryBytes = 32L * 1024 * 1024;
    private const long MaxStoreBytes = 1024L * 1024 * 1024;
    // Walden ARCH has 571,120 elements. ponytail: about 200 B of index per key (1M keys is about 200 MB while a pack is open);
    // byte-array keys would halve it if a pack ever holds that many.
    internal const int MaxIndexEntries = 1 << 20;
    /// <summary>Pack generation (the random header nonce) and link lifetime (the SDK open id) pairs whose tripwire passed in
    ///     this process, each with the pack end offset its pass covered. It runs before the first hit of each pair, and again
    ///     over the records past that offset when the pack has grown: a pack discarded or pruned and refilled at the same path is
    ///     a new generation, and a link reload mints a new open id. A store with no <see cref="Lifetime" /> runs it every open.</summary>
    internal static readonly Dictionary<string, long> Witnessed = new(StringComparer.Ordinal);
    /// <summary>Packs whose rejection could not be written to disk. This process never opens them again.</summary>
    private static readonly HashSet<string> Poisoned = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, (long Offset, int Length)> _index = new(StringComparer.Ordinal);
    private FileStream? _stream;
    private SHA256? _hash;
    private bool _operation;
    private bool _unavailable;
    private string _generation = "";
    /// <summary>This open's <see cref="Witnessed" /> key, and the end offset its witness covered when this open began.</summary>
    private (string Key, long End)? _witness;
    /// <summary>A link pack's document version GUID this session: an element carrying it was touched in this open.</summary>
    private Guid? _session;
    internal sealed record Geometry(PrimRow[] Rows, Tri[] Triangles, Acquisition Acquisition);
    /// <summary>The loaded link's SDK open id; null when the SDK gives none.</summary>
    internal string? Lifetime { get; init; }
    /// <summary>The link's open user worksets: a record captured under other worksets is not served (a filter, not an address).</summary>
    internal string Worksets { get; init; } = "";
    /// <summary>Link-to-host placement as origin, basis X, Y, Z (12 doubles), applied to every served record; null serves records as stored.</summary>
    internal double[]? Frame { get; init; }
    internal Counters Stats { get; } = new();
    internal string PackPath => Path.Combine(directory, "geometry.pack");
    /// <summary>Set only by proofs, so a corruption proof never discards the shared pack of a real cache.</summary>
    internal static string? RootOverride;
    private static string Root => RootOverride ?? ProductRuntimeLayout.Current.Cache.ResolveModuleCachePath("space-linked-geometry");

    /// <summary>A loaded link's pack: one per Revit build and representation, shared by every link. Records are link-frame;
    ///     <see cref="Frame" /> places them on read and <see cref="Worksets" /> filters them.</summary>
    internal static LinkedGeometryStore? ForLink(Document doc, Transform transform) {
        try {
            if (!doc.IsLinked || doc.IsModified) return null;
            using var loaded = Document.GetDocumentVersion(doc);
            // Departs from the Source-keyed pack of slice 1 (kaitpw, 2026-11-27): Walden ARCH v2119 to v2192 kept 2,387 of 3,596
            // VersionGuids with byte-identical geometry and got 0 hits under it. The element version is the whole address, on the
            // 2026-11-24 evidence (no unchanged-VersionGuid element changed box or solid measures). What still holds: an edited
            // element takes the per-session version and is never stored, and a workset change refuses a record.
            var identity = $"{Schema}|{Representation}|{doc.Application.VersionNumber}|{doc.Application.VersionBuild}|link";
            return new LinkedGeometryStore(Directory(identity), identity) {
                _session = loaded.VersionGUID, Lifetime = PeDocumentIdentity.TryGetOpenId(doc, out var openId) ? openId.ToString() : null,
                Worksets = OpenWorksets(doc), Frame = transform.IsIdentity ? null : new[] { transform.Origin, transform.BasisX, transform.BasisY, transform.BasisZ }
                    .SelectMany(p => new[] { p.X, p.Y, p.Z }).ToArray()
            };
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
    ///     is kept, so a record is served only under the worksets it was captured with. UNPROVEN on Revit: no workshared link fixture has run it.</summary>
    private static string OpenWorksets(Document doc) => !doc.IsWorkshared ? "" : string.Join(",", new FilteredWorksetCollector(doc)
        .OfKind(WorksetKind.UserWorkset).Where(w => w.IsOpen).Select(w => w.Id.IntegerValue).OrderBy(id => id));

    private static string Placement(Transform transform) => string.Join(",", new[] { transform.Origin, transform.BasisX, transform.BasisY, transform.BasisZ }
        .SelectMany(p => new[] { p.X, p.Y, p.Z }).Select(v => v.ToString("R", CultureInfo.InvariantCulture)));

    private static string Directory(string identity) {
        using var hash = SHA256.Create();
        return Path.Combine(Root, Key(hash.ComputeHash(Encoding.UTF8.GetBytes(identity))));
    }

    /// <param name="witness">A link pack's tripwire: given a stored record's key text, a fresh capture of that element, or null when
    ///     the element is gone or its version moved on (a dead record). Runs before any hit, once per <see cref="Witnessed" /> pair.</param>
    /// <param name="planned">The key texts this operation will read; the tripwire samples only those the pack holds, because a shared
    ///     pack is mostly other links' records. Null samples the whole pack. Enumerated once, only when the tripwire runs.</param>
    internal LinkedGeometryStore Open(Func<string, Geometry?>? witness = null, IEnumerable<string>? planned = null) {
        if (this._operation) return this;
        this._operation = true;
        try {
            if (Poisoned.Contains(this.PackPath)) throw new InvalidDataException("Geometry pack was rejected earlier in this process");
            System.IO.Directory.CreateDirectory(directory);
            this._hash = SHA256.Create();
            // ponytail: one owner per pack. Two Revits reading the same link at the same moment means the second gets no reuse;
            // per-reader copies or a lock service would lift that, if it is ever measured to matter.
            this._stream = new FileStream(this.PackPath, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None, 4096);
        } catch (Exception ex) {
            // Another process holding the pack is not an anomaly: this operation reads fresh and writes nothing.
            this._unavailable = true;
            this.Stats.Held = ex is IOException && (ex.HResult & 0xFFFF) is 32 or 33; // sharing or lock violation
            Log.Debug(ex, "Linked geometry pack unavailable at {Path}; extracting current geometry", this.PackPath);
            return this;
        }
        try {
            if (this._stream.Length > MaxStoreBytes) throw new InvalidDataException("Geometry pack exceeds its storage limit");
            using var reader = new BinaryReader(this._stream, Encoding.UTF8, true);
            if (this._stream.Length == 0) this.WriteHeader();
            else if (this._stream.Length < 8 || reader.ReadInt32() != PackMagic || reader.ReadInt32() != Schema)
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
                // possible value that also runs past EOF looks the same; the records it hides are dropped, never served. A
                // trailing record marker would tell the two apart, if dropped cache data is ever measured to matter.
                if (this._stream.Length - this._stream.Position < length) break;
                var name = Key(key);
                if (this._index.Count >= MaxIndexEntries && !this._index.ContainsKey(name)) throw new InvalidDataException("Geometry pack exceeds its index limit");
                this._index[name] = (this._stream.Position, length);
                this._stream.Position += length;
                complete = this._stream.Position;
            }
            // Only a complete structural prefix is authoritative after an interrupted append. A torn tail is not an anomaly.
            if (complete != this._stream.Length) this._stream.SetLength(complete);
            var witnessed = this.Lifetime is null ? null : $"{this._generation}|{this.Lifetime}";
            // A witness covers only the records it saw: records appended past its end, by another owner, are sampled first.
            var covered = witnessed is not null && Witnessed.TryGetValue(witnessed, out var end) ? end : 0;
            if (witness is not null && this._index.Values.Any(r => r.Offset > covered)) {
                var clock = System.Diagnostics.Stopwatch.StartNew();
                bool live;
                try { live = this.Tripwire(witness, covered, planned); }
                finally { this.Stats.TripwireMilliseconds = clock.Elapsed.TotalMilliseconds; }
                // An all-dead sample passes nothing: no record it did not check is covered by it.
                if (live && witnessed is not null) Witnessed[witnessed] = covered = this._stream.Length;
            }
            // Only a witness of the whole pack may be extended over this open's own appends.
            if (witnessed is not null && Witnessed.TryGetValue(witnessed, out var whole) && whole == this._stream.Length) this._witness = (witnessed, whole);
        } catch (Exception ex) {
            this.Discard(ex);
        }
        return this;
    }

    /// <summary>A fresh pack header at the start of the held stream, with a new generation nonce.</summary>
    private void WriteHeader() {
        var nonce = Guid.NewGuid().ToByteArray();
        this._stream!.Position = 0;
        using var writer = new BinaryWriter(this._stream, Encoding.UTF8, true);
        writer.Write(PackMagic); writer.Write(Schema); writer.Write(identity); writer.Write(nonce); writer.Flush();
        this._generation = Key(nonce);
    }

    /// <summary>
    ///     Re-reads <c>clamp(ceil(0.25%), 4, 16)</c> random records against a fresh capture. A dead record, or one captured under
    ///     other worksets, is churn; any other
    ///     difference is an anomaly and throws, so <see cref="Open" /> discards the pack before any record is served.
    ///     The comparison is byte-exact over the encoded payload (rows, acquisition outcome and reason, float32 vertices).
    /// </summary>
    /// <returns>Whether the sample held a live record.</returns>
    private bool Tripwire(Func<string, Geometry?> witness, long after, IEnumerable<string>? planned) {
        var names = (planned?.Select(text => Key(this._hash!.ComputeHash(Encoding.UTF8.GetBytes(text)))).Distinct() ?? this._index.Keys)
            .Where(name => this._index.TryGetValue(name, out var r) && r.Offset > after).ToArray();
        var live = false;
        // The first fresh read after a link load costs 50 to 66 ms whatever the sample (1 or 4 on Walden), so the sample stays at
        // 4 and the cost moves to Revit idle (Partition.Prewitness); this inline pass runs only when no idle pass has (kaitpw, 2026-11-27).
        var take = Math.Min(names.Length, Math.Max(4, Math.Min(16, (names.Length + 399) / 400)));
        using var random = RandomNumberGenerator.Create();
        var bytes = new byte[4];
        for (var i = 0; i < take; i++) {
            // Partial Fisher-Yates from a cryptographic source, so the sample cannot be predicted.
            random.GetBytes(bytes);
            var j = i + (int)(BitConverter.ToUInt32(bytes, 0) % (uint)(names.Length - i));
            (names[i], names[j]) = (names[j], names[i]);
            var (text, worksets, stored, payload) = this.Load(names[i]);
            this.Stats.Sampled++;
            if (worksets != this.Worksets || witness(text) is not { } fresh) { this.Stats.Dead++; continue; }
            live = true;
            if (!Encode(text, worksets, fresh with { Acquisition = fresh.Acquisition with { Placement = stored.Acquisition.Placement } }).SequenceEqual(payload)) {
                this.Stats.Mismatched++;
                throw new InvalidDataException($"Geometry pack tripwire mismatch for {text}");
            }
        }
        return live;
    }

    /// <summary>The verb read of one element. A link record keys on the element's own version and is refused (captured, served,
    ///     never stored) when the element carries no version or this session's version.</summary>
    internal Geometry Read(Element element, bool curves, Func<Geometry> capture) {
        if (this._session is null) return this.Read($"{element.UniqueId}/{(curves ? "curves" : "mesh")}", capture);
        if (this.Address(element, curves) is not { } text) { this.Stats.Volatile++; return Place(capture(), this.Frame); }
        return this.Read(text, capture);
    }

    /// <summary>A link element's record address, or null when it is volatile: no version, this session's version, or a modified document.</summary>
    internal string? Address(Element element, bool curves) {
        var version = element.VersionGuid;
        return element.Document.IsModified || version == Guid.Empty || version == this._session ? null : Address(element.UniqueId, version, curves);
    }

    internal static string Address(string uniqueId, Guid version, bool curves) => $"{uniqueId}|{version:D}|{(curves ? "curves" : "mesh")}";

    /// <summary>Places a link-frame record in the host: every vertex through <paramref name="frame" />, every row box from its placed
    ///     triangles. The one placement law, so a served record and a fresh capture placed here are the same bytes.
    ///     ponytail: float vertices round twice (link frame, then host), about 1.5e-4 ft at 1300 ft; store doubles if a claim needs finer.</summary>
    internal static Geometry Place(Geometry geometry, double[]? frame) {
        if (frame is null) return geometry;
        var triangles = geometry.Triangles.Select(t => new Tri { A = P(t.A), B = P(t.B), C = P(t.C), Prim = t.Prim }).ToArray();
        var rows = new PrimRow[geometry.Rows.Length];
        for (int r = 0, start = 0; r < rows.Length; start += geometry.Rows[r].Triangles, r++) {
            var box = Aabb.Empty;
            for (var i = start; i < start + geometry.Rows[r].Triangles; i++) box = box.Include(triangles[i].A).Include(triangles[i].B).Include(triangles[i].C);
            rows[r] = geometry.Rows[r] with { Box = box };
        }
        return geometry with { Rows = rows, Triangles = triangles };
        Vector3 P(Vector3 v) => new((float)(frame[0] + v.X * frame[3] + v.Y * frame[6] + v.Z * frame[9]),
            (float)(frame[1] + v.X * frame[4] + v.Y * frame[7] + v.Z * frame[10]), (float)(frame[2] + v.X * frame[5] + v.Y * frame[8] + v.Z * frame[11]));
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
                    var (_, worksets, hit, _) = this.Load(name);
                    // A record captured under other open worksets is refused; this capture replaces it at the same address.
                    if (worksets == this.Worksets) {
                        this.Stats.Hits++;
                        return Place(hit, this.Frame);
                    }
                } catch (Exception ex) {
                    // Hits already served this operation passed their own checksum and key; they are not suspect.
                    this.Discard(ex);
                }
            }
            this.Stats.Misses++;
            var geometry = capture();
            if (!this._unavailable && this._stream is not null && key is not null) this.Append(key, name, text, geometry);
            return Place(geometry, this.Frame);
        } finally { if (ownsOperation) this.Dispose(); }
    }

    private void Append(byte[] key, string name, string text, Geometry geometry) {
        try {
            if (geometry.Triangles.LongLength * 40 + RecordHeaderBytes > MaxEntryBytes) return;
            var bytes = Encode(text, this.Worksets, geometry);
            if (bytes.Length + RecordHeaderBytes > MaxEntryBytes) return;
            var append = this._stream!.Length;
            if (append + RecordHeaderBytes + bytes.Length > MaxStoreBytes || (this._index.Count >= MaxIndexEntries && !this._index.ContainsKey(name))) {
                // A full pack admits nothing new and keeps serving what it holds. It leaves through an anomaly discard, or
                // Prune: 30 days unused, or least recently used past the 1 GiB store cap.
                this.Stats.Full = true;
                return;
            }
            if (this._stream.Position != append) this._stream.Position = append;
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
    private (string Text, string Worksets, Geometry Geometry, byte[] Payload) Load(string name) {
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
        var (text, worksets, geometry) = Decode(bytes);
        if (Key(this._hash!.ComputeHash(Encoding.UTF8.GetBytes(text))) != name) throw new InvalidDataException("Geometry pack key mismatch");
        return (text, worksets, geometry, bytes);
    }

    private void Close() {
        this._unavailable = true;
        this._index.Clear();
        this._stream?.Dispose();
        this._stream = null;
    }

    /// <summary>Every record's key text, read from its payload prefix without a checksum or decode; only while this store is open.
    ///     A selector for the tripwire's sample, never a served value: every sampled record is verified by <see cref="Load" />.</summary>
    internal IEnumerable<string> RecordTexts() {
        foreach (var (offset, _) in this._index.Values.ToList()) {
            if (this._stream is not { } stream) yield break;
            stream.Position = offset;
            using var reader = new BinaryReader(stream, Encoding.UTF8, true);
            string text;
            try { text = reader.ReadInt32() == Schema ? reader.ReadString() : ""; } catch (Exception) { text = ""; }
            if (text.Length > 0) yield return text;
        }
    }

    /// <summary>An anomaly: the rejection is made durable first (the header magic is zeroed and flushed, so every later open
    ///     refuses the header), then one notice is posted for the rejected bytes, then the held pack is emptied in place and
    ///     refills under a new generation. Nothing is renamed or deleted, so no other process's file is touched. Never throws.</summary>
    private void Discard(Exception exception) {
        this.Stats.Discarded = true;
        this._index.Clear();
        this._witness = null;
        if (this._stream is not { } stream) return;
        try {
            // Before the notice, so a process killed mid-notice still leaves a pack no opener serves from.
            stream.Position = 0;
            stream.Write(new byte[4], 0, 4);
            stream.Flush(true);
        } catch (Exception ex) {
            // ponytail: the poison set is this process's only; another process may still serve a record its own tripwire sample
            // missed. A machine-wide rejection list would close that, if a refused header write is ever seen.
            Log.Debug(ex, "Geometry pack rejection write failed at {Path}", this.PackPath);
            lock (Poisoned) Poisoned.Add(this.PackPath);
            this.Close();
            return;
        }
        StoredFile.Note(this.PackPath, StoredPolicy.Discard, "Geometry cache", exception, stream);
        try {
            stream.SetLength(0);
            this.WriteHeader();
        } catch (Exception ex) {
            // A user-mapped section (another process's memory map) refuses truncation. The zeroed magic already refuses the
            // header for every later opener; serve nothing more from this handle.
            Log.Debug(ex, "Geometry pack truncate failed at {Path}", this.PackPath);
            this.Close();
        }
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

    public void Dispose() {
        // This open was the pack's only owner, so its own appends past a full witness are fresh captures of this lifetime.
        if (this._witness is { } covered && this._stream is not null && Witnessed.TryGetValue(covered.Key, out var end) && end == covered.End)
            Witnessed[covered.Key] = this._stream.Length;
        this._witness = null;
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

    internal static void Prune() => Prune(Root);

    internal static void Prune(string root) {
        try {
            if (!System.IO.Directory.Exists(root)) return;
            var files = new DirectoryInfo(root).EnumerateFiles("*", SearchOption.AllDirectories)
                .OrderByDescending(f => f.LastWriteTimeUtc).ToList();
            long kept = 0;
            foreach (var file in files) {
                if (file.LastWriteTimeUtc >= DateTime.UtcNow.AddDays(-30) && kept + file.Length <= MaxStoreBytes) { kept += file.Length; continue; }
                // ponytail: the timestamp is from enumeration, so a pack refilled after it is still deleted (cache data only).
                // Re-reading the timestamp from the held handle before deleting would close that race.
                // Deletes only a pack nobody holds: an exclusive open fails while any operation reads or appends it.
                try { new FileStream(file.FullName, FileMode.Open, FileAccess.Read, FileShare.None, 1, FileOptions.DeleteOnClose).Dispose(); }
                catch (Exception ex) { Log.Debug(ex, "Held geometry pack kept at {Path}", file.FullName); }
            }
            foreach (var child in System.IO.Directory.EnumerateDirectories(root))
                if (!System.IO.Directory.EnumerateFileSystemEntries(child).Any()) System.IO.Directory.Delete(child);
        } catch (Exception ex) { Log.Debug(ex, "Linked geometry cache cleanup ignored"); }
    }

    private static string Key(byte[] bytes) => BitConverter.ToString(bytes).Replace("-", "").ToLowerInvariant();

    /// <summary>One operation's reuse, reported per source in <see cref="GeometrySourceCost.Reuse" />.</summary>
    internal sealed class Counters {
        public int Hits, Misses, Appended, Volatile, Dead, Sampled, Mismatched;
        public bool Discarded, Full, Held;
        public double TripwireMilliseconds;
        public GeometryReuse Report() => new(this.Hits, this.Misses, this.Appended, this.Volatile, this.Sampled, this.Dead, this.Mismatched, this.Discarded, this.Full, this.Held) {
            TripwireMilliseconds = Math.Round(this.TripwireMilliseconds, 1)
        };
    }
}
