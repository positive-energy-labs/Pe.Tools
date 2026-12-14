using System.Buffers;
using System.Collections.Concurrent;
using System.Globalization;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using Pe.Revit.Loader.Documents;
using Pe.Shared.Product;
using Pe.Shared.StorageRuntime;
using Serilog;

namespace Pe.Revit.Space;

/// <summary>One operation buffers local-frame captures. Only immutable segment directories and link
/// witnesses survive the operation. A cache miss always falls back to native geometry.</summary>
internal sealed partial class LinkedGeometryStore(string directory, string identity = "") : IDisposable {
    private const int Schema = 8;
    private const string Representation = "medium-fine-symbol-v3";
    private const long LinkBytes = 4L << 30;
    private const long HostBytes = 1L << 30;
    private static readonly ConcurrentDictionary<string, DirectoryIndex> Directories = new(StringComparer.OrdinalIgnoreCase);
    internal enum Verdict { Verified, Unavailable }
    internal static readonly ConcurrentDictionary<(OpenLifetime Lifetime, string Generation), Verdict> Witnessed = new();
    private static readonly Dictionary<DocumentKey, HashSet<string>> HostPacks = new();

    private sealed class DirectoryIndex(string identity) {
        internal readonly string Identity = identity;
        internal readonly Dictionary<string, Segment> Segments = new(StringComparer.OrdinalIgnoreCase);
        internal readonly Dictionary<(string Worksets, string Text), (Segment Segment, Entry Entry)> Records = new();
        internal readonly HashSet<string> Rejected = new(StringComparer.OrdinalIgnoreCase);

        internal void Remove(string path) {
            if (!this.Segments.TryGetValue(path, out var segment)) return;
            segment.Removed = true;
            this.Segments.Remove(path);
            foreach (var entry in segment.Entries) {
                var key = (segment.Worksets, entry.Text);
                if (this.Records.TryGetValue(key, out var found) && found.Segment == segment) this.Records.Remove(key);
            }
            foreach (var key in Witnessed.Keys.Where(k => k.Generation == path)) Witnessed.TryRemove(key, out _);
        }
    }

    private DirectoryIndex? _index;
    private readonly Dictionary<Segment, FileStream> _readers = new();
    private readonly Dictionary<string, Entry> _pending = new(StringComparer.Ordinal);
    private readonly HashSet<Segment> _trusted = [];
    private readonly HashSet<Segment> _touched = [];
    private MemoryStream? _payload;
    private SHA256? _hash;
    private bool _checked;
    private bool _operation;
    internal string SegmentDirectory { get; } = Path.GetFullPath(directory);
    internal static string? RootOverride;
    internal static string Root => RootOverride ?? ProductRuntimeLayout.Current.Cache.ResolveModuleCachePath("space-linked-geometry");

    /// <summary>An import's Curve2D ribbons read its document's levels, which do not move its VersionGuid: Source and levels digest.</summary>
    private string? _importContext;
    /// <summary>A link's document version GUID this session: an element carrying it was touched in this open.</summary>
    private Guid? _session;
    internal sealed record Geometry(PrimRow[] Rows, Tri[] Triangles, Acquisition Acquisition);
    /// <summary>The loaded link's exact open; null when the SDK cannot name it.</summary>
    internal OpenLifetime? Lifetime { get; init; }
    /// <summary>The link's open user worksets: a record captured under other worksets is not served.</summary>
    internal string Worksets { get; init; } = "";
    /// <summary>Link-to-host placement as origin, basis X, Y, Z (12 doubles), applied to every served record; null serves records as stored.</summary>
    internal double[]? Frame { get; init; }
    private Counters? _stats;
    internal Counters Stats => this._stats ??= new Counters(this);

    /// <summary>A loaded link's directory: one per Revit build and representation, shared by every link. Records are link-frame;
    ///     <see cref="Frame" /> places them on read and <see cref="Worksets" /> partitions them.</summary>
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

    /// <summary>A clean saved host's directory for one exact open and epoch (<paramref name="generation" />). Never reused across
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

    /// <summary>The host directory of one generation and saved version, recorded under its document so its close deletes it.</summary>
    internal static LinkedGeometryStore Host(HostPackGeneration generation, string version) {
        var identity = $"{Schema}|{Representation}|{generation.Text}|{version}";
        var directory = Directory("host", identity);

        lock (HostPacks) {
            if (!HostPacks.TryGetValue(generation.Lifetime.Key, out var packs)) HostPacks[generation.Lifetime.Key] = packs = new(StringComparer.OrdinalIgnoreCase);
            packs.Add(directory);
        }
        return new LinkedGeometryStore(directory, identity);
    }

    internal static void Evict(DocumentKey key) {
        foreach (var pair in Witnessed.Keys.Where(pair => pair.Lifetime.Key == key)) Witnessed.TryRemove(pair, out _);
        HashSet<string>? packs;
        lock (HostPacks) {
            if (!HostPacks.TryGetValue(key, out packs)) return;
            HostPacks.Remove(key);
        }
        foreach (var path in packs) {
            Directories.TryRemove(path, out _);
            try { if (System.IO.Directory.Exists(path)) System.IO.Directory.Delete(path, true); }
            catch (Exception ex) { Log.Debug(ex, "Closed host geometry retained at {Path}", path); }
        }
    }

    /// <summary>The link's open user worksets. A closed neighbour can change the join geometry of an element whose VersionGuid
    ///     is kept, so a record is served only under the worksets it was captured with. UNPROVEN on Revit: no workshared link fixture has run it.</summary>
    internal static string OpenWorksets(Document doc) => !doc.IsWorkshared ? "" : string.Join(",", new FilteredWorksetCollector(doc)
        .OfKind(WorksetKind.UserWorkset).Where(w => w.IsOpen).Select(w => w.Id.IntegerValue).OrderBy(id => id));

    private static string Placement(Transform transform) => string.Join(",", new[] { transform.Origin, transform.BasisX, transform.BasisY, transform.BasisZ }
        .SelectMany(p => new[] { p.X, p.Y, p.Z }).Select(v => v.ToString("R", CultureInfo.InvariantCulture)));

    /// <summary>Host and link folders have independent budgets.</summary>
    private static string Directory(string kind, string identity) {
        using var hash = SHA256.Create();
        return Path.Combine(Root, kind, Key(hash.ComputeHash(Encoding.UTF8.GetBytes(identity))));
    }

    internal bool IsOpen => this._operation;

    internal LinkedGeometryStore Open(Func<string, Geometry?>? witness = null, Func<string, bool>? live = null) {
        if (this._operation) return this;
        if (this._session is not null && witness is null) throw new InvalidOperationException("Link reads require a tripwire witness");
        this._operation = true;
        this._checked = witness is not null;
        try {
            this._hash = SHA256.Create();
            System.IO.Directory.CreateDirectory(this.SegmentDirectory);
            this._index = Directories.GetOrAdd(this.SegmentDirectory, _ => new DirectoryIndex(identity));
            if (this._index.Identity != identity) throw new InvalidDataException("Geometry directory identity mismatch");
            var uncheckedSegments = this.Refresh();
            if (witness is not null && uncheckedSegments.Length != 0) {
                var clock = System.Diagnostics.Stopwatch.StartNew();
                try {
                    this.Tripwire(uncheckedSegments, witness, live);
                } finally { this.Stats.TripwireMilliseconds = clock.Elapsed.TotalMilliseconds; }
            }
        } catch (SceneLimitException ex) when (ex.Reason == "element-acquisition-limit") {
            this._index = null; // Leave the requested element its own budget.
        } catch (Exception ex) when (ex is not (SceneLimitException or OperationCanceledException)) {
            this._index = null;
            Log.Debug(ex, "Geometry cache unavailable at {Path}", this.SegmentDirectory);
        } catch {
            this.Dispose();
            throw;
        }
        return this;
    }

    internal static void ResetIndexForTests(string directory) {
        if (!Directories.TryRemove(Path.GetFullPath(directory), out var index)) return;
        lock (index)
            foreach (var path in index.Segments.Keys.ToArray()) index.Remove(path);
    }

    // No Revit calls under the directory lock. The usual refresh lists filenames and timestamps only.
    private Segment[] Refresh() {
        var index = this._index!;
        lock (index) {
            var files = new DirectoryInfo(this.SegmentDirectory).GetFiles("*.pseg");
            var paths = new HashSet<string>(files.Select(f => f.FullName), StringComparer.OrdinalIgnoreCase);
            index.Rejected.IntersectWith(paths);
            foreach (var path in index.Segments.Keys.Where(p => !paths.Contains(p)).ToArray()) index.Remove(path);
            foreach (var file in files) {
                var path = file.FullName;
                if (index.Rejected.Contains(path)) continue;
                if (index.Segments.TryGetValue(path, out var cached)) {
                    // The nonce names immutable bytes. Another process can refresh their eviction time.
                    if (cached.Length == file.Length) {
                        cached.Stamp = file.LastWriteTimeUtc;
                        continue;
                    }
                    index.Remove(path);
                }
                try {
                    var segment = ReadDirectory(file, identity);
                    index.Segments.Add(path, segment);
                    foreach (var entry in segment.Entries) index.Records[(segment.Worksets, entry.Text)] = (segment, entry);
                } catch (Exception ex) { this.Reject(path, ex); }
            }
            if (!this._checked) return [];
            return index.Segments.Values.Where(s => s.Worksets == this.Worksets && !this._trusted.Contains(s)
                && (this.Lifetime is not { } lifetime || !Witnessed.ContainsKey((lifetime, s.Path)))).ToArray();
        }
    }

    private bool Trusted(Segment segment) => !this._checked || this._trusted.Contains(segment)
        || (this.Lifetime is { } lifetime && Witnessed.TryGetValue((lifetime, segment.Path), out var result) && result == Verdict.Verified);

    private void Trust(Segment segment) {
        this._trusted.Add(segment);
        if (this.Lifetime is { } lifetime) Witnessed[(lifetime, segment.Path)] = Verdict.Verified;
    }

    private static readonly TimeSpan TouchInterval = TimeSpan.FromHours(1);

    private void Touch(Segment segment) {
        if (!this._touched.Add(segment)) return;
        lock (this._index!) {
            if (segment.Removed) return;
            var now = DateTime.UtcNow;
            if (now - segment.Stamp < TouchInterval) return;
            try {
                File.SetLastWriteTimeUtc(segment.Path, now);
                segment.Stamp = now;
            } catch (Exception ex) { Log.Debug(ex, "Geometry segment touch failed at {Path}", segment.Path); }
        }
    }

    private const int MaxProbes = 4096;
    private const int MaxCaptures = 16;

    // Sample the concatenated directories without copying their records. A sparse Fisher-Yates
    // shuffle needs space only for the draws, even when the directory holds millions of keys.
    private static IEnumerable<(Segment Segment, Entry Entry)> Candidates(Segment[] segments, int count, int budget) {
        var ends = new int[segments.Length];
        for (var i = 0; i < ends.Length; i++)
            ends[i] = (i == 0 ? 0 : ends[i - 1]) + segments[i].Entries.Length;
        using var random = RandomNumberGenerator.Create();
        var bytes = new byte[4];
        var swaps = new Dictionary<int, int>();
        for (var i = 0; i < Math.Min(count, budget); i++) {
            random.GetBytes(bytes);
            var j = i + (int)(BitConverter.ToUInt32(bytes, 0) % (uint)(count - i));
            var offset = swaps.TryGetValue(j, out var value) ? value : j;
            swaps[j] = swaps.TryGetValue(i, out var first) ? first : i;
            var n = Array.BinarySearch(ends, offset + 1);
            if (n < 0) n = ~n;
            yield return (segments[n], segments[n].Entries[offset - (n == 0 ? 0 : ends[n - 1])]);
        }
    }

    // Witness exactly the unchecked snapshot, never a segment published while Revit was sampling.
    private void Tripwire(Segment[] segments, Func<string, Geometry?> witness, Func<string, bool>? live) {
        var probes = 0;
        var captures = 0;
        var sampledSegments = new HashSet<Segment>();
        while (segments.Length != 0 && probes < MaxProbes && captures < MaxCaptures) {
            var count = segments.Sum(s => s.Entries.Length);
            var target = Math.Min(MaxCaptures, captures + Math.Max(4, (count + 399) / 400));
            var dead = new Dictionary<Segment, int>();
            var verified = false;
            var retry = false;
            foreach (var (segment, entry) in Candidates(segments, count, MaxProbes - probes)) {
                if (segment.Removed) { retry = true; break; }
                probes++;
                if (live?.Invoke(entry.Text) != false) {
                    captures++;
                    this.Stats.Sampled++;
                    if (witness(entry.Text) is { } fresh) {
                        if (!this.Matches(segment, entry, fresh)) { retry = true; break; }
                        verified = true;
                        sampledSegments.Add(segment);
                        if (captures == target) break;
                        continue;
                    }
                    this.Stats.Dead++;
                }
                dead.TryGetValue(segment, out var skipped);
                dead[segment] = skipped + 1;
                if (captures == target) break;
            }

            // Rebuild the draw pool without rejected generations. Even a huge bad segment
            // cannot consume the remaining probes, and neither budget resets on a retry.
            lock (this._index!) {
                if (retry || segments.Any(s => s.Removed)) {
                    segments = segments.Where(s => !s.Removed).ToArray();
                    continue;
                }
                foreach (var segment in segments) {
                    // An all-dead search can only prevent hits, scoped to this exact open.
                    if (!verified || (dead.TryGetValue(segment, out var skipped) && skipped == segment.Entries.Length)) {
                        if (this.Lifetime is { } lifetime) Witnessed.TryAdd((lifetime, segment.Path), Verdict.Unavailable);
                        continue;
                    }
                    this.Trust(segment);
                    // Only bump LRU age on segments actually sampled during tripwire; unsampled segments
                    // keep their true last-hit timestamp so 30-day LRU eviction stays honest (B009).
                    if (sampledSegments.Contains(segment)) this.Touch(segment);
                }
            }
            return;
        }
    }

    private bool Matches(Segment segment, Entry entry, Geometry fresh) {
        // Compare in the original placement without decoding a second mesh or inventing an element ID.
        Pe.Shared.RevitData.Space.Placement placement;
        var bytes = ArrayPool<byte>.Shared.Rent(entry.Length);
        try {
            this.ReadVerified(segment, entry, bytes, 0);
            using var reader = new BinaryReader(new MemoryStream(bytes, 0, entry.Length, false), Utf8);
            placement = ReadPlacement(reader, entry);
        } catch (Exception ex) {
            this.Reject(segment.Path, ex);
            return false;
        } finally { ArrayPool<byte>.Shared.Return(bytes); }
        using var encoded = new MemoryStream();
        Encode(encoded, entry.Text, fresh with { Acquisition = fresh.Acquisition with { Placement = placement } });
        if (this._hash!.ComputeHash(encoded.GetBuffer(), 0, (int)encoded.Length).AsSpan().SequenceEqual(entry.Checksum)) return true;
        this.Stats.Mismatched++;
        this.Reject(segment.Path, new InvalidDataException($"Geometry tripwire mismatch for {entry.Text}"));
        return false;
    }

    /// <summary>The verb read of one element. A link record keys on the element's own version and is refused (captured, served,
    ///     never stored) when the element carries no version or this session's version.</summary>
    internal Geometry Read(Element element, bool curves, Func<Geometry> capture) {
        if (this._session is null) return this.Read($"{element.UniqueId}/{(curves ? "curves" : "mesh")}", capture, element.Id.Value());
        if (this.Address(element, curves) is not { } text) { this.Stats.Volatile++; return PlaceOwned(capture(), this.Frame); }
        return this.Read(text, capture, element.Id.Value());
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

    internal static string Address(string uniqueId, Guid version, bool curves) => $"{uniqueId}|{version:D}|{(curves ? "curves" : "mesh")}";

    // A host pack already names its saved version. Link imports with ribbons need the live levels digest.
    internal string? CachedAddress(string uniqueId, Guid version, bool curves, bool import) =>
        this._session is null ? $"{uniqueId}/{(curves ? "curves" : "mesh")}"
        : version == Guid.Empty || version == this._session || curves && import ? null
        : Address(uniqueId, version, curves);

    /// <summary>Places a link-frame record in the host: every vertex through <paramref name="frame" />, every row box from its placed
    ///     triangles. The one placement law, so a served record and a fresh capture placed here are the same bytes.
    ///     ponytail: float vertices round twice (link frame, then host), about 1.5e-4 ft at 1300 ft; store doubles if a claim needs finer.</summary>
    internal static Geometry Place(Geometry geometry, double[]? frame) {
        if (frame is null) return geometry;
        var copy = new Geometry((PrimRow[])geometry.Rows.Clone(), (Tri[])geometry.Triangles.Clone(), geometry.Acquisition);
        return PlaceOwned(copy, frame);
    }

    // A decoded hit and a fresh capture each transfer ownership of their arrays to the reader.
    private static Geometry PlaceOwned(Geometry geometry, double[]? frame) {
        if (frame is null) return geometry;
        var mirrored = (frame[4] * frame[8] - frame[5] * frame[7]) * frame[9]
            + (frame[5] * frame[6] - frame[3] * frame[8]) * frame[10]
            + (frame[3] * frame[7] - frame[4] * frame[6]) * frame[11] < 0;
        var index = 0;
        for (var r = 0; r < geometry.Rows.Length; r++) {
            var row = geometry.Rows[r];
            var box = Aabb.Empty;
            var end = index + row.Triangles;
            for (; index < end; index++) {
                ref var tri = ref geometry.Triangles[index];
                tri.A = P(tri.A);
                var b = P(tri.B);
                var c = P(tri.C);
                tri.B = mirrored ? c : b;
                tri.C = mirrored ? b : c;
                box = box.Include(tri.A).Include(b).Include(c);
            }
            geometry.Rows[r] = row with { Box = box };
        }
        return geometry;
        Vector3 P(Vector3 v) => new((float)(frame[0] + v.X * frame[3] + v.Y * frame[6] + v.Z * frame[9]),
            (float)(frame[1] + v.X * frame[4] + v.Y * frame[7] + v.Z * frame[10]), (float)(frame[2] + v.X * frame[5] + v.Y * frame[8] + v.Z * frame[11]));
    }

    internal Geometry Read(string text, Func<Geometry> capture, long liveElementId) {
        var ownsOperation = !this._operation;
        if (ownsOperation) this.Open();
        try {
            if (this.TryReadCached(text, liveElementId, out var hit)) return hit;
            this.Stats.Misses++;
            var fresh = capture();
            if (this._index is not null && fresh.Acquisition.Outcome != AcquisitionOutcome.Failed)
                this.TryWrite(text, fresh);
            // TryWrite has already serialized local coordinates. Only the caller sees these arrays.
            return PlaceOwned(fresh, this.Frame);
        } finally { if (ownsOperation) this.Dispose(); }
    }

    // A scene orders candidates before spending its mesh budget on the link tripwire. Until
    // Open, a resident directory can identify misses but only TryReadCached can authorize a hit.
    internal bool MayHaveCached(string address) {
        if (this._pending.ContainsKey(address)) return true;
        var index = this._index;
        if (index is null) {
            if (this.IsOpen) return false;
            if (!Directories.TryGetValue(this.SegmentDirectory, out index)) return true;
        }
        lock (index) return index.Records.TryGetValue((this.Worksets, address), out var found)
            && (!this.IsOpen || this.Trusted(found.Segment));
    }

    internal bool TryReadCached(string address, long liveElementId, out Geometry geometry) {
        if (this.TryRead(address, liveElementId) is not { } hit) {
            geometry = null!;
            return false;
        }
        this.Stats.Hits++;
        geometry = PlaceOwned(hit, this.Frame);
        return true;
    }

    private Geometry? TryRead(string text, long liveElementId) {
        if (this._index is not { } index) return null;
        if (this._pending.TryGetValue(text, out var pending))
            return Decode(this._payload!.GetBuffer(), pending.Offset, pending, liveElementId);
        (Segment Segment, Entry Entry) found;
        lock (index) {
            if (!index.Records.TryGetValue((this.Worksets, text), out found) || !this.Trusted(found.Segment)) return null;
        }
        var hit = this.Load(found.Segment, found.Entry, liveElementId);
        if (hit is not null) this.Touch(found.Segment);
        return hit;
    }

    private Geometry? Load(Segment segment, Entry entry, long liveElementId) {
        if (segment.Removed) return null;
        var bytes = ArrayPool<byte>.Shared.Rent(entry.Length);
        try {
            this.ReadVerified(segment, entry, bytes, 0);
            var hit = Decode(bytes, 0, entry, liveElementId);
            return segment.Removed ? null : hit;
        } catch (Exception ex) {
            this.Reject(segment.Path, ex);
            return null;
        } finally { ArrayPool<byte>.Shared.Return(bytes); }
    }

    private void ReadVerified(Segment segment, Entry entry, byte[] bytes, int offset) {
        if (!this._readers.TryGetValue(segment, out var file))
            this._readers.Add(segment, file = Reader(segment.Path));
        file.Position = entry.Offset;
        ReadFully(file, bytes, offset, entry.Length);
        if (!this._hash!.ComputeHash(bytes, offset, entry.Length).AsSpan().SequenceEqual(entry.Checksum))
            throw new InvalidDataException("Geometry record checksum mismatch");
    }

    private void Reject(string path, Exception error) {
        var index = this._index!;
        lock (index) {
            index.Remove(path);
            if (error is FileNotFoundException or DirectoryNotFoundException) return; // Concurrent eviction.
            if (error is IOException and not EndOfStreamException) {
                Log.Debug(error, "Geometry segment unavailable at {Path}", path);
                return;
            }
            this.Stats.Discarded = true;
            index.Rejected.Add(path);
            StoredFile.Refuse(path, StoredPolicy.Discard, "Geometry segment", error);
        }
    }

    private void TryWrite(string text, Geometry geometry) {
        if (geometry.Triangles.LongLength * 40 > MaxEntryBytes || Utf8.GetByteCount(text) > MaxAddressBytes
            || Utf8.GetByteCount(this.Worksets) > MaxAddressBytes) return;
        var payload = this._payload ??= new MemoryStream();
        var offset = (int)payload.Length;
        try {
            Encode(payload, text, geometry);
            var length = (int)payload.Length - offset;
            if (length > MaxEntryBytes) { payload.SetLength(offset); return; }
            this._pending.Add(text, new Entry(text, offset, length, this._hash!.ComputeHash(payload.GetBuffer(), offset, length)));
        } catch (Exception ex) {
            payload.SetLength(offset);
            Log.Debug(ex, "Could not buffer geometry for {Key}", text);
            return;
        }
        if (payload.Length >= MaxSegmentBytes || this._pending.Count >= MaxIndexEntries) this.Publish();
    }

    // Carry forward only current addresses from complete, verified generations. Never exceed
    // rotation limits or let a bad source strand this operation's newly captured records.
    private List<Segment> Compact(List<Entry> entries) {
        var index = this._index!;
        var payload = this._payload!;
        var sources = new List<Segment>();
        lock (index) {
            var small = index.Segments.Values.Where(s => s.Worksets == this.Worksets
                && s.Length < (2 << 20) && this.Trusted(s)).ToArray();
            if (small.Length <= 16) return sources;
            foreach (var segment in small.OrderBy(s => s.Length)) {
                if (payload.Length + segment.Length > MaxSegmentBytes) break;
                if (entries.Count + segment.Entries.Length > MaxIndexEntries) continue;
                var start = (int)payload.Length;
                var count = entries.Count;
                try {
                    foreach (var entry in segment.Entries) {
                        if (this._pending.ContainsKey(entry.Text)
                            || !index.Records.TryGetValue((segment.Worksets, entry.Text), out var record)
                            || record.Segment != segment) continue;
                        var offset = (int)payload.Length;
                        payload.SetLength(offset + entry.Length);
                        this.ReadVerified(segment, entry, payload.GetBuffer(), offset);
                        entries.Add(entry with { Offset = offset });
                    }
                    sources.Add(segment);
                } catch (Exception ex) {
                    payload.SetLength(start);
                    entries.RemoveRange(count, entries.Count - count);
                    this.Reject(segment.Path, ex);
                }
            }
        }
        return sources;
    }

    private void Publish() {
        if (this._pending.Count == 0) return;
        var nonce = Guid.NewGuid();
        var path = Path.Combine(this.SegmentDirectory, $"{nonce:N}.pseg");
        var temp = path + ".tmp";
        try {
            var entries = this._pending.Values.ToList();
            var sources = this.Compact(entries);
            using (var file = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.Read))
                WriteSegment(file, identity, nonce, this.Worksets, this._payload!, entries, entries.Count);
            File.Move(temp, path);
            this.Stats.Appended += this._pending.Count;
            this.Refresh();
            lock (this._index!) {
                if (!this._index.Segments.TryGetValue(path, out var segment)) return;
                this.Trust(segment);
                foreach (var source in sources) {
                    if (source.Removed) continue;
                    try {
                        File.Delete(source.Path);
                        this._index.Remove(source.Path);
                    } catch (Exception ex) { Log.Debug(ex, "Compacted geometry retained at {Path}", source.Path); }
                }
            }
            var bucket = new DirectoryInfo(this.SegmentDirectory).Parent;
            if (bucket?.Name is "link" or "host") PruneGroup(bucket, bucket.Name == "link" ? LinkBytes : HostBytes);
        } catch (Exception ex) {
            Log.Debug(ex, "Could not publish geometry segment at {Path}", path);
            try { File.Delete(temp); }
            catch (Exception cleanup) { Log.Debug(cleanup, "Geometry temporary file retained at {Path}", temp); }
        } finally {
            this._pending.Clear();
            this._payload!.SetLength(0);
        }
    }

    public void Dispose() {
        if (!this._operation) return;
        this.Publish();
        foreach (var reader in this._readers.Values) reader.Dispose();
        this._readers.Clear();
        this._touched.Clear();
        this._payload?.Dispose();
        this._payload = null;
        this._hash?.Dispose();
        this._hash = null;
        this._trusted.Clear();
        this._index = null;
        this._operation = false;
    }

    internal static void Prune() => Prune(Root);

    internal static void Prune(string root, long linkBytes = LinkBytes, long hostBytes = HostBytes) {
        try {
            if (!System.IO.Directory.Exists(root)) return;
            foreach (var group in new DirectoryInfo(root).EnumerateDirectories())
                PruneGroup(group, group.Name == "link" ? linkBytes : hostBytes);
        } catch (Exception ex) { Log.Debug(ex, "Geometry cache cleanup failed"); }
    }

    private static void PruneGroup(DirectoryInfo group, long limit) {
        try {
            var cutoff = DateTime.UtcNow.AddDays(-30);
            var files = group.GetFiles("*", SearchOption.AllDirectories).OrderBy(f => f.LastWriteTimeUtc).ToArray();
            var total = files.Where(f => f.Extension == ".pseg").Sum(f => f.Length);
            foreach (var file in files) {
                var sealedFile = file.Extension == ".pseg";
                if (file.Name != "geometry.pack" && file.LastWriteTimeUtc >= cutoff && (!sealedFile || total <= limit)) continue;
                if (!sealedFile && file.Extension is not (".pack" or ".tmp")) continue;
                try {
                    var stamp = file.LastWriteTimeUtc;
                    file.Refresh();
                    if (!file.Exists || file.LastWriteTimeUtc != stamp) continue;
                    var size = file.Length;
                    File.Delete(file.FullName);
                    if (sealedFile) total -= size;
                    if (Directories.TryGetValue(file.DirectoryName!, out var index))
                        lock (index) index.Remove(file.FullName);
                } catch (Exception ex) { Log.Debug(ex, "Geometry eviction skipped at {Path}", file.FullName); }
            }
        } catch (Exception ex) { Log.Debug(ex, "Geometry cleanup failed at {Path}", group.FullName); }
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
    internal sealed class Counters(LinkedGeometryStore store) {
        public int Hits, Misses, Appended, Volatile, Dead, Sampled, Mismatched;
        public bool Discarded;
        public bool Full => false;
        public bool Held => false;
        public double TripwireMilliseconds;
        public GeometryReuse Report() {
            // Scene snapshots its evidence before closing partitions. Count only durable publications.
            store.Publish();
            return new GeometryReuse(this.Hits, this.Misses, this.Appended, this.Volatile, this.Sampled, this.Dead, this.Mismatched, this.Discarded, this.Full, this.Held) {
                TripwireMilliseconds = Math.Round(this.TripwireMilliseconds, 1)
            };
        }
    }
}
