using Microsoft.Win32.SafeHandles;
using System.ComponentModel;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using Newtonsoft.Json;
using Pe.Revit.Extensions.ProjDocument;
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
    // ponytail: an address (a DWG's carries its Source and a levels digest) or a worksets list longer than 64 KiB is never stored,
    // and one read back longer is a corrupt pack. Raise it if a real link ever needs more.
    internal const int MaxAddressBytes = 64 * 1024;
    /// <summary>Link lifetime (SDK document key plus full fence, ADR 0060) and pack generation (the random header nonce) pairs
    ///     whose tripwire passed in this process, each with the pack end offset its pass covered. It runs before the first hit of
    ///     each pair, and again over the records past that offset that this pair did not append itself: a pack discarded or pruned
    ///     and refilled at the same path is a new generation, and a link reload mints a new fence. <see cref="Evict" /> removes a
    ///     document's pairs when it closes. A store with no <see cref="Lifetime" /> runs it every open.</summary>
    internal static readonly Dictionary<(OpenLifetime Lifetime, string Generation), Witness> Witnessed = new();
    /// <summary>The host pack directories each open document wrote, by SDK key: deleted by <see cref="Evict" /> when it closes.</summary>
    private static readonly Dictionary<DocumentKey, HashSet<string>> HostPacks = new();
    /// <summary>One pack generation and link lifetime in this process: the end offset a passed sample covered, and the payload
    ///     offsets this lifetime appended (its own fresh captures, servable without a sample). Clearing it is a new process.</summary>
    internal sealed class Witness {
        public long End;
        public readonly HashSet<long> Own = [];
    }
    /// <summary>Packs whose rejection could not be written to disk. This process never opens them again.</summary>
    private static readonly HashSet<string> Poisoned = new(StringComparer.OrdinalIgnoreCase);
    /// <summary>One held handle and index per pack file in this process, shared by every open store: two links of one Revit read
    ///     and append the one link pack together, so <see cref="Counters.Held" /> only ever means another process holds it.
    ///     ponytail: no lock, because every caller runs on the Revit API thread; a worker-thread reader would need one.</summary>
    private static readonly Dictionary<string, Pack> Open_ = new(StringComparer.OrdinalIgnoreCase);
    private sealed class Pack(string path, FileStream stream) {
        public readonly string Path = path;
        public FileStream? Stream = stream;
        public readonly Dictionary<string, (long Offset, int Length)> Index = new(StringComparer.Ordinal);
        public string Generation = "";
        public int Refs = 1;
    }
    private Pack? _pack;
    private SHA256? _hash;
    private bool _operation;
    private bool _unavailable;
    private FileStream? _stream => this._pack?.Stream;
    private Dictionary<string, (long Offset, int Length)> _index => this._pack?.Index ?? NoIndex;
    private static readonly Dictionary<string, (long Offset, int Length)> NoIndex = new();
    /// <summary>This open's witness, for the pack generation it was taken under. With a tripwire, a record is served only below its
    ///     end or from its own appends, never unchecked; a discard by any sharer is a new generation and an empty witness.</summary>
    private Witness _seen = new();
    private string? _seenGeneration;
    private bool _checked;
    /// <summary>An import's Curve2D ribbons read its document's levels, which do not move its VersionGuid: Source and levels digest.</summary>
    private string? _importContext;
    /// <summary>A link pack's document version GUID this session: an element carrying it was touched in this open.</summary>
    private Guid? _session;
    internal sealed record Geometry(PrimRow[] Rows, Tri[] Triangles, Acquisition Acquisition);
    /// <summary>The loaded link's exact open; null when the SDK cannot name it.</summary>
    internal OpenLifetime? Lifetime { get; init; }
    /// <summary>The link's open user worksets: a record captured under other worksets is not served (a filter, not an address).</summary>
    internal string Worksets { get; init; } = "";
    /// <summary>Link-to-host placement as origin, basis X, Y, Z (12 doubles), applied to every served record; null serves records as stored.</summary>
    internal double[]? Frame { get; init; }
    internal Counters Stats { get; } = new();
    internal string PackPath => Path.Combine(directory, "geometry.pack");
    /// <summary>Set only by proofs, so a corruption proof never discards the shared pack of a real cache.</summary>
    internal static string? RootOverride;
    /// <summary>Set only by proofs: throws after an append's flush, as a failed write would, so the rollback is exercised.</summary>
    internal static Action? AppendFault;
    /// <summary>Set only by proofs: runs the moment the last close releases a pack's handle, where a Prune can first open it.</summary>
    internal static Action<string>? Released;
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
            return new LinkedGeometryStore(Directory("link", identity), identity) {
                _session = loaded.VersionGUID, Lifetime = OpenLifetime.Of(doc),
                Worksets = OpenWorksets(doc), Frame = transform.IsIdentity ? null : new[] { transform.Origin, transform.BasisX, transform.BasisY, transform.BasisZ }
                    .SelectMany(p => new[] { p.X, p.Y, p.Z }).ToArray()
            };
        } catch (Exception ex) {
            Log.Debug(ex, "Linked geometry cache identity unavailable; extracting current geometry");
            return null;
        }
    }

    /// <summary>A clean saved host's pack for one exact open and epoch (<paramref name="generation" />). Never reused across
    ///     opens, and deleted when that open closes.</summary>
    internal static LinkedGeometryStore? ForHost(Document doc, HostPackGeneration generation) {
        try {
            if (doc.IsModified || doc.IsModifiable) return null;
            using var loaded = Document.GetDocumentVersion(doc);
            if (loaded.VersionGUID == Guid.Empty || loaded.NumberOfSaves < 1) return null;
            return Host(generation, $"{doc.Application.VersionNumber}|{doc.Application.VersionBuild}||{PeDocumentIdentity.SourceOf(doc).Value}|{loaded.VersionGUID:D}|{loaded.NumberOfSaves}|{Placement(Transform.Identity)}");
        } catch (Exception ex) {
            Log.Debug(ex, "Host geometry cache identity unavailable; extracting current geometry");
            return null;
        }
    }

    /// <summary>The host pack of one generation and saved version, recorded under its document so its close deletes it.</summary>
    internal static LinkedGeometryStore Host(HostPackGeneration generation, string version) {
        var identity = $"{Schema}|{Representation}|{generation.Text}|{version}";
        var directory = Directory("host", identity);
        if (!HostPacks.TryGetValue(generation.Lifetime.Key, out var packs)) HostPacks[generation.Lifetime.Key] = packs = new(StringComparer.OrdinalIgnoreCase);
        packs.Add(directory);
        return new LinkedGeometryStore(directory, identity);
    }

    /// <summary>A document closed or was re-keyed: nothing of that open is served again, so its witnesses leave this process
    ///     and its host packs leave the disk. A loaded link's final close arrives here under the link's own key.</summary>
    internal static void Evict(DocumentKey key) {
        foreach (var pair in Witnessed.Keys.Where(pair => pair.Lifetime.Key == key).ToList()) Witnessed.Remove(pair);
        if (!HostPacks.TryGetValue(key, out var packs)) return;
        HostPacks.Remove(key);
        foreach (var pack in packs) {
            // A pack an operation still holds refuses the delete and is left to Prune's age budget.
            try { if (System.IO.Directory.Exists(pack)) System.IO.Directory.Delete(pack, true); }
            catch (Exception ex) { Log.Debug(ex, "Closed host geometry pack kept at {Path}", pack); }
        }
    }

    /// <summary>The link's open user worksets. A closed neighbour can change the join geometry of an element whose VersionGuid
    ///     is kept, so a record is served only under the worksets it was captured with. UNPROVEN on Revit: no workshared link fixture has run it.</summary>
    private static string OpenWorksets(Document doc) => !doc.IsWorkshared ? "" : string.Join(",", new FilteredWorksetCollector(doc)
        .OfKind(WorksetKind.UserWorkset).Where(w => w.IsOpen).Select(w => w.Id.IntegerValue).OrderBy(id => id));

    private static string Placement(Transform transform) => string.Join(",", new[] { transform.Origin, transform.BasisX, transform.BasisY, transform.BasisZ }
        .SelectMany(p => new[] { p.X, p.Y, p.Z }).Select(v => v.ToString("R", CultureInfo.InvariantCulture)));

    /// <param name="kind"><c>host</c> or <c>link</c>: each folder is pruned on its own budget, so never-reused host packs cannot evict the shared link pack.</param>
    private static string Directory(string kind, string identity) {
        using var hash = SHA256.Create();
        return Path.Combine(Root, kind, Key(hash.ComputeHash(Encoding.UTF8.GetBytes(identity))));
    }

    internal bool IsOpen => this._operation;

    /// <param name="witness">A link pack's tripwire: given a stored record's key text, a fresh capture of that element, or null when
    ///     the element is gone or its version moved on (a dead record). Runs before any hit, once per <see cref="Witnessed" /> pair.</param>
    /// <param name="live">Whether a record's key text addresses an element this reader holds at that version, so the sample draws
    ///     records this reader could be served (a shared pack is mostly other links' records). Null counts every record.</param>
    internal LinkedGeometryStore Open(Func<string, Geometry?>? witness = null, Func<string, bool>? live = null) {
        if (this._operation) return this;
        // A link pack is shared by every link and reused across Sources, so it is read only through its tripwire: an unwitnessed
        // open (a standalone Read included) would serve every record unchecked.
        if (this._session is not null && witness is null) throw new InvalidOperationException("A link geometry pack opens only with a tripwire witness");
        this._operation = true;
        try {
            if (Poisoned.Contains(this.PackPath)) throw new InvalidDataException("Geometry pack was rejected earlier in this process");
            this._hash = SHA256.Create();
            if (Open_.TryGetValue(this.PackPath, out var shared) && shared.Stream is not null) {
                // Another store of this process holds it: its index is current, because every append goes through it.
                shared.Refs++;
                this._pack = shared;
                return this.Witnessing(witness, live);
            }
            System.IO.Directory.CreateDirectory(directory);
            // ponytail: one owning process per pack. Two Revits reading the same link at the same moment means the second gets no
            // reuse; per-reader copies or a lock service would lift that, if it is ever measured to matter.
            this._pack = Open_[this.PackPath] = new Pack(this.PackPath, new FileStream(this.PackPath, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None, 4096));
        } catch (Exception ex) when (ex is not (SceneLimitException or OperationCanceledException)) {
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
            this._pack!.Generation = Key(nonce);
            var complete = this._stream.Position;
            while (this._stream.Length - this._stream.Position >= RecordHeaderBytes) {
                var key = reader.ReadBytes(32);
                var length = reader.ReadInt32();
                this._stream.Position += 32; // Payload checksum is verified only when this entry is read.
                if (length < 1 || length + (long)RecordHeaderBytes > MaxEntryBytes) throw new InvalidDataException("Impossible geometry record length");
                // ponytail: only the last record can run past EOF, so that is a torn append. A middle length corrupted into a
                // possible value that also runs past EOF looks the same; the records it hides are dropped, never served, and the
                // repair below is a new generation, so no trust in the dropped offsets survives their refill. A trailing record
                // marker would tell the two apart, if dropped cache data is ever measured to matter. An impossible length throws above.
                if (this._stream.Length - this._stream.Position < length) break;
                var name = Key(key);
                if (this._index.Count >= MaxIndexEntries && !this._index.ContainsKey(name)) throw new InvalidDataException("Geometry pack exceeds its index limit");
                this._index[name] = (this._stream.Position, length);
                this._stream.Position += length;
                complete = this._stream.Position;
            }
            // Only a complete structural prefix is authoritative after an interrupted append. A torn tail is not an anomaly, but
            // its repair is a new generation exactly as a discard is (main-agent ruling, 2026-11-28): the offsets it frees are
            // refilled with other records, so every witness and own append over them, in any process, must lapse. The header
            // keeps its length (same identity), so rewriting it in place leaves every record where it is.
            if (complete != this._stream.Length) {
                // The new generation is durable before any byte is freed, so a crash between the two never leaves a repaired
                // pack under the old generation.
                this.WriteHeader();
                this._stream.Flush(true);
                this._stream.SetLength(complete);
            }
        } catch (Exception ex) {
            this.Discard(ex);
            return this;
        }
        return this.Witnessing(witness, live);
    }

    private LinkedGeometryStore Witnessing(Func<string, Geometry?>? witness, Func<string, bool>? live) {
        this._checked = witness is not null;
        try {
            // A witness covers only the records it saw: records past its end that this lifetime did not append are sampled first.
            if (witness is not null && this._stream is not null && this._index.Values.Any(r => !this.Servable(r.Offset))) {
                var clock = System.Diagnostics.Stopwatch.StartNew();
                bool passed;
                try { passed = this.Tripwire(witness, live); }
                finally { this.Stats.TripwireMilliseconds = clock.Elapsed.TotalMilliseconds; }
                // A pass trusts the pack up to the end it sampled, for this link lifetime. An empty or all-dead sample passes
                // nothing, so the records it did not check are captured fresh, never served.
                if (passed && this._stream is not null) this.Seen().End = this._stream.Length;
            }
        } catch (SceneLimitException ex) when (ex.Reason == "element-acquisition-limit") {
            // A witness may be outside the crop. Leave this open uncached and let the requested element spend its own budget.
            this._unavailable = true;
        } catch (Exception ex) when (ex is not (SceneLimitException or OperationCanceledException)) {
            this.Discard(ex);
        }
        return this;
    }

    /// <summary>This store's witness for the pack's current generation: the shared <see cref="Witnessed" /> entry of its lifetime,
    ///     or a per-open one with no lifetime. A generation change (a discard by any sharer) starts it empty.</summary>
    private Witness Seen() {
        var generation = this._pack?.Generation ?? "";
        if (this._seenGeneration == generation) return this._seen;
        this._seenGeneration = generation;
        if (this.Lifetime is null) return this._seen = new Witness();
        var key = (this.Lifetime, generation);
        if (!Witnessed.TryGetValue(key, out var seen)) Witnessed[key] = seen = new Witness();
        return this._seen = seen;
    }

    /// <summary>A fresh pack header at the start of the held stream, with a new generation nonce.</summary>
    private void WriteHeader() {
        var nonce = Guid.NewGuid().ToByteArray();
        this._stream!.Position = 0;
        using var writer = new BinaryWriter(this._stream, Encoding.UTF8, true);
        writer.Write(PackMagic); writer.Write(Schema); writer.Write(identity); writer.Write(nonce); writer.Flush();
        this._pack!.Generation = Key(nonce);
    }

    /// <summary>
    ///     A statistical spot check of the pack, not a per-record proof (kaitpw ruling via the main agent, 2026-11-28): re-reads
    ///     <c>clamp(ceil(0.25%), 4, 16)</c> random records of the whole unchecked pack that this reader could be served (its open
    ///     worksets, live in this link) against a fresh capture. A dead record is churn; any other difference is an anomaly and
    ///     throws, so <see cref="Open" /> discards the pack before any record is served. The comparison is byte-exact over the
    ///     encoded payload (rows, acquisition outcome and reason, float32 vertices).
    /// </summary>
    /// <returns>Whether the sample held a live record.</returns>
    private bool Tripwire(Func<string, Geometry?> witness, Func<string, bool>? live) {
        var names = this._index.Where(r => !this.Servable(r.Value.Offset)).Select(r => r.Key).ToArray();
        var passed = false;
        // The first fresh read after a link load costs 50 to 66 ms whatever the sample (1 or 4 on Walden), so the sample stays at
        // 4 and the cost moves to Revit idle (Partition.Prewitness); this inline pass runs only when no idle pass has (kaitpw, 2026-11-27).
        var take = Math.Max(4, Math.Min(16, (names.Length + 399) / 400));
        using var random = RandomNumberGenerator.Create();
        var bytes = new byte[4];
        // ponytail: examines at most 4096 shuffled records' 512-byte prefixes for ones this reader could be served, so a pack
        // that is mostly other links' records stays a bounded read; past that the sample is what it found (none: nothing served).
        for (int i = 0, drawn = 0; i < names.Length && i < 4096 && drawn < take; i++) {
            // Partial Fisher-Yates from a cryptographic source, so the sample cannot be predicted.
            random.GetBytes(bytes);
            var j = i + (int)(BitConverter.ToUInt32(bytes, 0) % (uint)(names.Length - i));
            (names[i], names[j]) = (names[j], names[i]);
            var prefix = this.Prefix(this._index[names[i]]);
            if (prefix.Worksets != this.Worksets || live?.Invoke(prefix.Text) == false) continue;
            drawn++;
            var (text, worksets, stored, payload) = this.Load(names[i]);
            this.Stats.Sampled++;
            if (worksets != this.Worksets || witness(text) is not { } fresh) { this.Stats.Dead++; continue; }
            passed = true;
            if (!Encode(text, worksets, fresh with { Acquisition = fresh.Acquisition with { Placement = stored.Acquisition.Placement } }).SequenceEqual(payload)) {
                this.Stats.Mismatched++;
                throw new InvalidDataException($"Geometry pack tripwire mismatch for {text}");
            }
        }
        return passed;
    }

    /// <summary>The verb read of one element. A link record keys on the element's own version and is refused (captured, served,
    ///     never stored) when the element carries no version or this session's version.</summary>
    internal Geometry Read(Element element, bool curves, Func<Geometry> capture) {
        if (this._session is null) return this.Read($"{element.UniqueId}/{(curves ? "curves" : "mesh")}", capture);
        if (this.Address(element, curves) is not { } text) { this.Stats.Volatile++; return Place(capture(), this.Frame); }
        return this.Read(text, capture);
    }

    /// <summary>A link element's record address, or null when it is volatile: no version, this session's version, or a modified document.
    ///     An import's curves record also names its Source and levels, because its ribbons read the levels (never reused across Sources).</summary>
    internal string? Address(Element element, bool curves) {
        var version = element.VersionGuid;
        if (element.Document.IsModified || version == Guid.Empty || version == this._session) return null;
        var text = Address(element.UniqueId, version, curves);
        return curves && element is ImportInstance ? $"{text}|{this._importContext ??= ImportContext(element.Document)}" : text;
    }

    private static string ImportContext(Document doc) {
        using var levels = new FilteredElementCollector(doc).OfClass(typeof(Level));
        var digest = string.Join(";", levels.Cast<Level>().Select(l => $"{l.ProjectElevation.ToString("R", CultureInfo.InvariantCulture)}:{l.Name}").OrderBy(x => x, StringComparer.Ordinal));
        using var hash = SHA256.Create();
        return $"{PeDocumentIdentity.SourceOf(doc).Value}|{Key(hash.ComputeHash(Encoding.UTF8.GetBytes(digest)))}";
    }

    /// <summary>Whether a record at <paramref name="offset" /> may be served: no tripwire for this store (a host), below the
    ///     witnessed end, or appended by this lifetime in this process.</summary>
    private bool Servable(long offset) => !this._checked || offset < this.Seen().End || this.Seen().Own.Contains(offset);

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
            if (!this._unavailable && this._stream is not null && this._index.TryGetValue(name, out var record) && this.Servable(record.Offset)) {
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
            // A failed read may be transient: never stored, so the next read of this address retries it.
            if (!this._unavailable && this._stream is not null && key is not null && geometry.Acquisition.Outcome != AcquisitionOutcome.Failed)
                this.Append(key, name, text, geometry);
            return Place(geometry, this.Frame);
        } finally { if (ownsOperation) this.Dispose(); }
    }

    private void Append(byte[] key, string name, string text, Geometry geometry) {
        try {
            if (geometry.Triangles.LongLength * 40 + RecordHeaderBytes > MaxEntryBytes) return;
            var bytes = Encode(text, this.Worksets, geometry);
            if (bytes.Length + RecordHeaderBytes > MaxEntryBytes) return;
            if (Encoding.UTF8.GetByteCount(text) > MaxAddressBytes || Encoding.UTF8.GetByteCount(this.Worksets) > MaxAddressBytes) return;
            var append = this._stream!.Length;
            if (append + RecordHeaderBytes + bytes.Length > MaxStoreBytes || (this._index.Count >= MaxIndexEntries && !this._index.ContainsKey(name))) {
                // A full pack admits nothing new and keeps serving what it holds. It leaves through an anomaly discard, or
                // Prune: 30 days unused, or least recently used past the 1 GiB store cap.
                this.Stats.Full = true;
                return;
            }
            if (this._stream.Position != append) this._stream.Position = append;
            try {
                using (var writer = new BinaryWriter(this._stream, Encoding.UTF8, true)) {
                    writer.Write(key); writer.Write(bytes.Length); writer.Write(this.Digest(key, bytes)); writer.Write(bytes);
                    writer.Flush();
                }
                AppendFault?.Invoke();
            } catch {
                this._stream.SetLength(append);
                throw;
            }
            // Only a flushed record is indexed or authorized as this lifetime's own: a rolled-back offset is reused by the next append.
            this._index[name] = (append + RecordHeaderBytes, bytes.Length);
            this.Seen().Own.Add(append + RecordHeaderBytes);
            this.Stats.Appended++;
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

    /// <summary>Serve nothing more from this pack in this process: every sharer sees no stream and reads fresh.</summary>
    private void Close() {
        this._unavailable = true;
        if (this._pack is not { } pack) return;
        pack.Index.Clear();
        // Detach before disposing: a dispose that retries a failed append's flush can throw, and the
        // pack must already be unregistered so the caller still returns its fresh geometry.
        var stream = pack.Stream;
        pack.Stream = null;
        if (Open_.TryGetValue(pack.Path, out var open) && open == pack) Open_.Remove(pack.Path);
        try { stream?.Dispose(); }
        catch (Exception ex) { Log.Debug(ex, "Linked geometry pack close ignored"); }
    }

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

    /// <summary>An anomaly: the rejection is made durable first (the header magic is zeroed and flushed, so every later open
    ///     refuses the header), then one notice is posted for the rejected bytes, then the held pack is emptied in place and
    ///     refills under a new generation. Nothing is renamed or deleted, so no other process's file is touched. Never throws.</summary>
    private void Discard(Exception exception) {
        this.Stats.Discarded = true;
        this._index.Clear();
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
        var pack = this._pack;
        this._pack = null;
        this._seen = new Witness(); this._seenGeneration = null;
        this._hash?.Dispose(); this._hash = null;
        this._operation = false; this._unavailable = false;
        if (pack is null || --pack.Refs > 0) return;
        if (Open_.TryGetValue(pack.Path, out var open) && open == pack) Open_.Remove(pack.Path);
        if (pack.Stream is not { } stream) return;
        // The last close touches the pack through the held handle, before releasing it, so a hit-only or full pack is recent
        // when Prune can first open it.
        try {
            var writeTime = DateTime.UtcNow.ToFileTimeUtc();
            if (!SetFileTime(stream.SafeFileHandle, IntPtr.Zero, IntPtr.Zero, ref writeTime))
                throw new Win32Exception(Marshal.GetLastWin32Error());
        }
        catch (Exception ex) { Log.Debug(ex, "Linked geometry pack touch ignored"); }
        try { stream.Dispose(); }
        catch (Exception ex) { Log.Debug(ex, "Linked geometry pack close ignored"); }
        Released?.Invoke(pack.Path);
    }

    [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetFileTime(SafeFileHandle file, IntPtr creationTime, IntPtr accessTime, ref long writeTime);

    internal static void Prune() => Prune(Root);

    /// <summary>Per top-level folder (<c>host</c>, <c>link</c>, or a retired schema's pack folder): 30 days unused, or least recently
    ///     used past 1 GiB. Every open touches its pack on close, so a hit-only or full link pack stays recent while it is used.</summary>
    internal static void Prune(string root) {
        try {
            if (!System.IO.Directory.Exists(root)) return;
            foreach (var group in new DirectoryInfo(root).EnumerateDirectories()) PruneGroup(group);
            foreach (var child in new DirectoryInfo(root).EnumerateDirectories("*", SearchOption.AllDirectories).OrderByDescending(d => d.FullName.Length))
                if (!child.EnumerateFileSystemInfos().Any()) child.Delete();
        } catch (Exception ex) { Log.Debug(ex, "Linked geometry cache cleanup ignored"); }
    }

    private static void PruneGroup(DirectoryInfo group) {
        try {
            var files = group.EnumerateFiles("*", SearchOption.AllDirectories).OrderByDescending(f => f.LastWriteTimeUtc).ToList();
            long kept = 0;
            foreach (var file in files) {
                if (file.LastWriteTimeUtc >= DateTime.UtcNow.AddDays(-30) && kept + file.Length <= MaxStoreBytes) { kept += file.Length; continue; }
                // Deletes only a pack nobody holds: the open shares delete only, so it fails while any operation reads or appends
                // it and no operation can open it meanwhile. The timestamp is re-read under that handle, so a pack touched since
                // enumeration is kept.
                try {
                    var enumerated = file.LastWriteTimeUtc;
                    using var held = new FileStream(file.FullName, FileMode.Open, FileAccess.Read, FileShare.Delete, 1);
                    file.Refresh();
                    if (file.LastWriteTimeUtc != enumerated) continue;
                    File.Delete(file.FullName); // removed when this handle closes
                } catch (Exception ex) { Log.Debug(ex, "Held geometry pack kept at {Path}", file.FullName); }
            }
        } catch (Exception ex) { Log.Debug(ex, "Linked geometry cache cleanup ignored at {Path}", group.FullName); }
    }

    private static string Key(byte[] bytes) => BitConverter.ToString(bytes).Replace("-", "").ToLowerInvariant();

    /// <summary>One exact open of a document (ADR 0060): the SDK key plus its full fence. Scopes a cache; never an address.</summary>
    internal sealed record OpenLifetime(DocumentKey Key, OpenFence Fence) {
        /// <summary>API thread only. Null when no SDK authority can name this open.</summary>
        internal static OpenLifetime? Of(Document document) => document.TryGetOpenLifetime(out var key, out var fence) ? new(key, fence) : null;
    }

    /// <summary>A host pack's generation: one exact open at one change epoch.</summary>
    internal sealed record HostPackGeneration(OpenLifetime Lifetime, long Epoch) {
        internal string Text => $"{this.Lifetime.Key.Value}|{this.Lifetime.Fence.IncarnationId}|{this.Lifetime.Fence.OpenId}|{this.Lifetime.Fence.KeyEpoch}|{this.Epoch}";
    }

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
