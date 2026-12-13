using System.Collections.Concurrent;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using Pe.Revit.Loader.Documents;
using Serilog;
using OpenLifetime = Pe.Revit.Space.LinkedGeometryStore.OpenLifetime;

namespace Pe.Revit.Space;

/// <summary>One immutable id map per saved source and workset selection. Only managed metadata
/// survives the operation. Element ids are local to this map and never enter geometry segments.</summary>
internal sealed class ElementManifestStore : IDisposable {
    [Flags]
    internal enum Traits : byte {
        Allowed = 1, Demolished = 2, DirectShape = 4, Insulation = 8, Run = 16, Import = 32, HasLocalBox = 64
    }

    internal sealed record Entry(long ElementId, string UniqueId, Guid VersionGuid, Aabb? LocalBox,
        long CategoryId, string CategoryName, Traits Flags) {
        internal bool Allowed => (this.Flags & Traits.Allowed) != 0;
        internal bool Demolished => (this.Flags & Traits.Demolished) != 0;
        internal bool IsImport => (this.Flags & Traits.Import) != 0;

        // Same basis-sign extrema as AabbRevit.InFrame, using the pack's managed placement.
        internal Aabb? HostBox(double[]? frame) {
            if (frame is null || this.LocalBox is not { } b) return this.LocalBox;
            return new Aabb(Extreme(0, false), Extreme(1, false), Extreme(2, false),
                Extreme(0, true), Extreme(1, true), Extreme(2, true));
            double Extreme(int axis, bool max) {
                var x = frame[axis + 3];
                var y = frame[axis + 6];
                var z = frame[axis + 9];
                return frame[axis] + x * ((x < 0) != max ? b.MaxX : b.MinX)
                    + y * ((y < 0) != max ? b.MaxY : b.MinY) + z * ((z < 0) != max ? b.MaxZ : b.MinZ);
            }
        }

        internal bool Matches(Entry other) {
            if (this.ElementId != other.ElementId || this.UniqueId != other.UniqueId || this.VersionGuid != other.VersionGuid
                || this.Flags != other.Flags || this.CategoryId != other.CategoryId || this.CategoryName != other.CategoryName) return false;
            if (this.LocalBox is not { } a) return other.LocalBox is null;
            return other.LocalBox is { } b && Near(a.MinX, b.MinX) && Near(a.MinY, b.MinY) && Near(a.MinZ, b.MinZ)
                && Near(a.MaxX, b.MaxX) && Near(a.MaxY, b.MaxY) && Near(a.MaxZ, b.MaxZ);
            static bool Near(double a, double b) => Math.Abs(a - b) <= 1e-4;
        }
    }

    private const int Magic = 0x4E414D50; // PMAN
    private const int Footer = 0x504D414E; // NAMP
    private const int Schema = 1;
    private const int MaxBytes = 96 << 20;
    private const int MaxEntries = 1_000_000;
    private static readonly Encoding Utf8 = new UTF8Encoding(false, true);
    private static readonly ConcurrentDictionary<string, Snapshot> Resident = new(StringComparer.OrdinalIgnoreCase);

    private sealed class Snapshot(Dictionary<long, Entry> entries, long length, long stampTicks, byte[] digest) {
        internal readonly Dictionary<long, Entry> Entries = entries;
        internal readonly long[] Ids = entries.Keys.ToArray();
        internal readonly long Length = length;
        internal readonly byte[] Digest = digest;
        private long _stampTicks = stampTicks;
        internal long StampTicks {
            get => Interlocked.Read(ref this._stampTicks);
            set => Interlocked.Exchange(ref this._stampTicks, value);
        }
        internal readonly ConcurrentDictionary<OpenLifetime, bool> Witnesses = new();
    }

    private readonly OpenLifetime _lifetime;
    private readonly string? _host;
    private readonly Func<long, Entry?> _live;
    private readonly string _path;
    private readonly byte[] _identity;
    private Snapshot? _snapshot;
    private readonly Dictionary<long, Entry> _pending = new();

    internal ElementManifestStore(string directory, string version, string worksets, OpenLifetime lifetime,
        bool host, Func<long, Entry?> live) {
        this._lifetime = lifetime;
        this._host = host ? lifetime.Key.Value : null;
        this._live = live;
        var generation = host ? new LinkedGeometryStore.HostPackGeneration(lifetime, DocumentClock.LastSaveSeq(this._host!)).Text : "link";
        using var sha = SHA256.Create();
        this._identity = sha.ComputeHash(Utf8.GetBytes($"{Schema}|{Path.GetFileName(directory)}|{generation}|{version}|{worksets}"));
        this._path = Path.Combine(directory, BitConverter.ToString(this._identity, 0, 16).Replace("-", "") + ".pman");
        if (this._host is not null && DocumentClock.LastUncertainSeq(this._host) > DocumentClock.LastSaveSeq(this._host)) return;
        try {
            var file = new FileInfo(this._path);
            if (!file.Exists) {
                Resident.TryRemove(this._path, out _);
                return;
            }
            var stampTicks = file.LastWriteTimeUtc.Ticks;
            if (!Resident.TryGetValue(this._path, out var snapshot)
                || file.Length != snapshot.Length
                || (stampTicks != snapshot.StampTicks && !HasMatchingDigest(file.FullName, snapshot.Length, snapshot.Digest))) {
                Resident[this._path] = snapshot = this.Read(file);
            } else if (stampTicks != snapshot.StampTicks) {
                snapshot.StampTicks = stampTicks;
            }
            if (!this.Verify(snapshot)) return;
            this._snapshot = snapshot;
            if (new DateTime(snapshot.StampTicks, DateTimeKind.Utc) < DateTime.UtcNow.AddDays(-1)) {
                var now = DateTime.UtcNow;
                file.LastWriteTimeUtc = now;
                snapshot.StampTicks = now.Ticks;
            }
        } catch (Exception ex) when (ex is InvalidDataException or EndOfStreamException or FormatException or ArgumentException) {
            this.Discard(ex);
        } catch (Exception ex) when (ex is not OperationCanceledException) {
            Log.Debug(ex, "Manifest unavailable at {Path}", this._path);
        }
    }

    private bool Dirty(long id) => this._host is not null && DocumentClock.IsUnsavedDirty(this._host, id);

    internal bool TryGet(long id, out Entry entry) {
        entry = null!;
        return this._snapshot is { } snapshot && !this.Dirty(id) && snapshot.Entries.TryGetValue(id, out entry!);
    }

    internal void Record(Entry entry) {
        if (entry.VersionGuid == Guid.Empty || this.Dirty(entry.ElementId) || this._pending.Count >= MaxEntries) return;
        if (this.TryGet(entry.ElementId, out var old) && old == entry) return;
        this._pending[entry.ElementId] = entry;
    }

    // Floyd's sample without replacement. Neither sampling nor the number of native reads scales with the map.
    private bool Verify(Snapshot snapshot) {
        if (snapshot.Witnesses.ContainsKey(this._lifetime)) return true;
        var ids = snapshot.Ids;
        var selected = new HashSet<int>();
        var random = new Random(Guid.NewGuid().GetHashCode());
        var checkedCount = 0;
        for (var i = Math.Max(0, ids.Length - 16); i < ids.Length; i++) {
            var pick = random.Next(i + 1);
            if (!selected.Add(pick)) selected.Add(pick = i);
            var id = ids[pick];
            if (this.Dirty(id)) continue;
            if (this._live(id) is not { } live || !snapshot.Entries[id].Matches(live))
                throw new InvalidDataException($"Element manifest witness mismatch at {id}");
            checkedCount++;
        }
        if (checkedCount < Math.Min(4, ids.Length)) return false;
        snapshot.Witnesses.TryAdd(this._lifetime, true);
        return true;
    }

    private void Discard(Exception reason) {
        Resident.TryRemove(this._path, out _);
        this._snapshot = null;
        Log.Debug(reason, "Discarding element manifest at {Path}", this._path);
        try { File.Delete(this._path); }
        catch (Exception ex) { Log.Debug(ex, "Manifest removal failed at {Path}", this._path); }
    }

    private static bool HasMatchingDigest(string path, long expectedLength, byte[] expectedDigest) {
        try {
            using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete);
            if (stream.Length != expectedLength || expectedLength < 80) return false;
            stream.Position = expectedLength - 36;
            using var reader = new BinaryReader(stream, Utf8);
            var digest = reader.ReadBytes(32);
            var footer = reader.ReadInt32();
            return footer == Footer && digest.SequenceEqual(expectedDigest);
        } catch {
            return false;
        }
    }

    // PMAN, schema, SHA256(identity), count, records, SHA256(header + records), NAMP.
    private Snapshot Read(FileInfo file) {
        using var stream = new FileStream(file.FullName, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete);
        var streamLength = stream.Length;
        if (streamLength is < 80 or > MaxBytes) throw new InvalidDataException("Invalid manifest size");
        using var bytes = new MemoryStream((int)streamLength);
        stream.CopyTo(bytes);
        var end = (int)bytes.Length - 36;
        bytes.Position = end;
        using var reader = new BinaryReader(bytes, Utf8);
        using var sha = SHA256.Create();
        var digest = reader.ReadBytes(32);
        if (!sha.ComputeHash(bytes.GetBuffer(), 0, end).SequenceEqual(digest) || reader.ReadInt32() != Footer)
            throw new InvalidDataException("Invalid manifest checksum");
        bytes.Position = 0;
        if (reader.ReadInt32() != Magic || reader.ReadInt32() != Schema || !this._identity.SequenceEqual(reader.ReadBytes(32)))
            throw new InvalidDataException("Invalid manifest identity");
        var count = reader.ReadInt32();
        if (count < 1 || count > MaxEntries || count > end / 35) throw new InvalidDataException("Invalid manifest count");
        var entries = new Dictionary<long, Entry>(count);
        for (var i = 0; i < count; i++) {
            var id = reader.ReadInt64();
            var uid = reader.ReadString();
            var version = new Guid(reader.ReadBytes(16));
            var categoryId = reader.ReadInt64();
            var name = reader.ReadString();
            var flags = (Traits)reader.ReadByte();
            Aabb? box = (flags & Traits.HasLocalBox) == 0 ? null : new Aabb(reader.ReadDouble(), reader.ReadDouble(),
                reader.ReadDouble(), reader.ReadDouble(), reader.ReadDouble(), reader.ReadDouble());
            if (uid.Length == 0 || version == Guid.Empty || (byte)flags >= 128
                || box is { } b && !(Valid(b.MinX, b.MaxX) && Valid(b.MinY, b.MaxY) && Valid(b.MinZ, b.MaxZ)))
                throw new InvalidDataException("Invalid manifest entry");
            entries.Add(id, new Entry(id, uid, version, box, categoryId, name, flags & ~Traits.HasLocalBox));
        }
        if (bytes.Position != end) throw new InvalidDataException("Invalid manifest length");
        file.Refresh();
        return new Snapshot(entries, bytes.Length, file.LastWriteTimeUtc.Ticks, digest);
        static bool Valid(double min, double max) => min <= max && !double.IsInfinity(min) && !double.IsInfinity(max);
    }

    private (long Length, byte[] Digest) Write(string temp, Dictionary<long, Entry> entries) {
        using var bytes = new MemoryStream();
        using var writer = new BinaryWriter(bytes, Utf8, true);
        writer.Write(Magic);
        writer.Write(Schema);
        writer.Write(this._identity);
        writer.Write(entries.Count);
        foreach (var entry in entries.Values) {
            writer.Write(entry.ElementId);
            writer.Write(entry.UniqueId);
            writer.Write(entry.VersionGuid.ToByteArray());
            writer.Write(entry.CategoryId);
            writer.Write(entry.CategoryName);
            writer.Write((byte)(entry.Flags | (entry.LocalBox is null ? 0 : Traits.HasLocalBox)));
            if (entry.LocalBox is { } box) {
                writer.Write(box.MinX); writer.Write(box.MinY); writer.Write(box.MinZ);
                writer.Write(box.MaxX); writer.Write(box.MaxY); writer.Write(box.MaxZ);
            }
            if (bytes.Length + 36 > MaxBytes) throw new IOException("Manifest exceeds size limit");
        }
        using var sha = SHA256.Create();
        var digest = sha.ComputeHash(bytes.GetBuffer(), 0, (int)bytes.Length);
        writer.Write(digest);
        writer.Write(Footer);
        using var file = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.Read | FileShare.Delete);
        bytes.WriteTo(file);
        file.Flush(true);
        return (bytes.Length, digest);
    }

#if !NET5_0_OR_GREATER
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool MoveFileEx(string existingFileName, string newFileName, uint flags);
#endif

    private static void AtomicOverwriteMove(string temp, string dest) {
#if NET5_0_OR_GREATER
        File.Move(temp, dest, overwrite: true);
#else
        const uint MoveFileReplaceExisting = 0x1;
        if (!MoveFileEx(temp, dest, MoveFileReplaceExisting))
            throw new IOException($"Atomic manifest move failed (Win32 {Marshal.GetLastWin32Error()})");
#endif
    }

    public void Dispose() {
        if (this._pending.Count == 0) return;
        var directory = Path.GetDirectoryName(this._path)!;
        var temp = Path.Combine(directory, $"{Guid.NewGuid():N}.pman.tmp");
        try {
            var entries = this._snapshot is null ? new Dictionary<long, Entry>() : new Dictionary<long, Entry>(this._snapshot.Entries);
            foreach (var pair in this._pending) entries[pair.Key] = pair.Value;
            if (this._host is not null)
                foreach (var id in entries.Keys.Where(this.Dirty).ToArray()) entries.Remove(id);
            if (entries.Count is 0 or > MaxEntries) return;
            Directory.CreateDirectory(directory);
            var (length, digest) = this.Write(temp, entries);
            AtomicOverwriteMove(temp, this._path);
            var info = new FileInfo(this._path);
            var snapshot = new Snapshot(entries, length, info.Exists ? info.LastWriteTimeUtc.Ticks : DateTime.UtcNow.Ticks, digest);
            // Witness on the publishing API turn so even the very next read needs no native probes.
            if (this.Verify(snapshot)) Resident[this._path] = snapshot;
            var group = new DirectoryInfo(directory).Parent;
            if (group?.Name is "host" or "link") PruneGroup(group, group.Name == "host" ? HostBytes : LinkBytes);
        } catch (InvalidDataException ex) {
            this.Discard(ex);
        } catch (Exception ex) {
            Log.Debug(ex, "Could not publish element manifest at {Path}", this._path);
        } finally {
            this._pending.Clear();
            try { File.Delete(temp); }
            catch (Exception ex) { Log.Debug(ex, "Manifest temporary file retained at {Path}", temp); }
        }
    }

    internal static void Evict(DocumentKey key) {
        foreach (var pair in Resident) {
            var witnesses = pair.Value.Witnesses;
            foreach (var lifetime in witnesses.Keys.Where(l => l.Key == key)) witnesses.TryRemove(lifetime, out _);
            if (witnesses.IsEmpty) Resident.TryRemove(pair.Key, out _);
        }
    }

    private const long LinkBytes = 256L << 20;
    private const long HostBytes = 128L << 20;

    internal static void Prune(string root, long linkBytes = LinkBytes, long hostBytes = HostBytes) {
        PruneGroup(new DirectoryInfo(Path.Combine(root, "link")), linkBytes);
        PruneGroup(new DirectoryInfo(Path.Combine(root, "host")), hostBytes);
    }

    private static void PruneGroup(DirectoryInfo group, long limit) {
        try {
            if (!group.Exists) return;
            var staleTmpCutoff = DateTime.UtcNow.AddHours(-1);
            foreach (var tmp in group.GetFiles("*.pman.tmp", SearchOption.AllDirectories)) {
                try {
                    if (tmp.LastWriteTimeUtc < staleTmpCutoff) tmp.Delete();
                } catch (Exception ex) { Log.Debug(ex, "Stale manifest tmp cleanup skipped for {Path}", tmp.FullName); }
            }
            var files = group.GetFiles("*.pman", SearchOption.AllDirectories).OrderBy(f => f.LastWriteTimeUtc).ToArray();
            var total = files.Sum(f => f.Length);
            var cutoff = DateTime.UtcNow.AddDays(-30);
            foreach (var file in files) {
                if (file.LastWriteTimeUtc >= cutoff && total <= limit) break;
                try {
                    var stamp = file.LastWriteTimeUtc;
                    file.Refresh();
                    if (!file.Exists || stamp != file.LastWriteTimeUtc) continue;
                    var size = file.Length;
                    file.Delete();
                    Resident.TryRemove(file.FullName, out _);
                    total -= size;
                } catch (Exception ex) { Log.Debug(ex, "Manifest prune skipped locked file {Path}", file.FullName); }
            }
        } catch (Exception ex) { Log.Debug(ex, "Manifest cleanup failed at {Path}", group.FullName); }
    }
}
