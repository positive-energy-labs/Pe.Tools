using System.Globalization;
using System.Text;

namespace Pe.Space.Ifc;

/// <summary>Single-pass indexed STEP Part 21 (<c>.ifc</c>) reader over a <see cref="FileStream" /> with a bounded block cache.</summary>
internal sealed class StepFile : IDisposable {
    private const int PageBits = 12, PageSize = 1 << PageBits, PageMask = PageSize - 1, WinBits = 13, WinSize = 1 << WinBits, WinSlots = 64;

    private readonly FileStream _fs;
    private readonly long _length;
    private readonly List<uint[]?>? _pages32;
    private readonly List<long[]?>? _pages64;
    private readonly byte[][] _winBufs = new byte[WinSlots][];
    private readonly long[] _winStarts = new long[WinSlots];
    private readonly int[] _winLens = new int[WinSlots];

    internal readonly List<(int EntityId, int ShapeId)> ProductCandidates = [];
    internal readonly HashSet<int> ShapeIds = [], VoidedProductIds = [];
    internal readonly List<int> UnitAssignmentIds = [], ProjectIds = [];
    internal int EntityCount { get; private set; }

    private StepFile(FileStream fs, long length) {
        this._fs = fs;
        this._length = length;
        if (length <= uint.MaxValue - 1) this._pages32 = []; else this._pages64 = [];
        for (var i = 0; i < WinSlots; i++) { this._winBufs[i] = new byte[WinSize]; this._winStarts[i] = -1; }
        this.ScanOnce();
    }

    internal static StepFile Open(string path) {
        var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 4096);
        try { return new StepFile(fs, fs.Length); }
        catch { fs.Dispose(); throw; }
    }

    public void Dispose() => this._fs.Dispose();

    private void SetOffset(int id, long offset) {
        if (id < 0) return;
        int page = id >> PageBits, slot = id & PageMask;
        if (this._pages32 is not null) {
            while (this._pages32.Count <= page) this._pages32.Add(null);
            (this._pages32[page] ??= new uint[PageSize])[slot] = (uint)(offset + 1);
        } else {
            while (this._pages64!.Count <= page) this._pages64.Add(null);
            (this._pages64[page] ??= new long[PageSize])[slot] = offset + 1;
        }
    }

    internal bool TryGetOffset(int id, out long offset) {
        offset = 0;
        if (id < 0) return false;
        int page = id >> PageBits, slot = id & PageMask;
        if (this._pages32 is not null) {
            if (page >= this._pages32.Count || this._pages32[page] is not { } a || a[slot] == 0) return false;
            offset = (long)a[slot] - 1;
            return true;
        }
        if (page >= this._pages64!.Count || this._pages64[page] is not { } a64 || a64[slot] == 0) return false;
        offset = a64[slot] - 1;
        return true;
    }

    /// <summary>Zero-copy read for leaf records that do not recurse into other records.</summary>
    internal bool TryReadLeaf(int id, ref byte[] fallback, out byte[] buf, out int start, out int end) {
        buf = fallback; start = 0; end = 0;
        if (!this.TryGetOffset(id, out var offset)) return false;
        var slot = this.AcquireWindow(offset);
        var wbuf = this._winBufs[slot];
        int wStart = (int)(offset - this._winStarts[slot]), scan = wStart;
        bool inStr = false, inCom = false;
        var recEnd = ScanRecordEnd(wbuf, ref scan, this._winLens[slot], false, ref inStr, ref inCom);
        if (recEnd > 0) { buf = wbuf; start = wStart; end = recEnd; return true; }
        if (!this.ReadRecordUncached(offset, ref fallback, out var len)) return false;
        buf = fallback; end = len;
        return true;
    }

    /// <summary>Reads one complete STEP record into caller-owned <paramref name="buf" /> (safe across recursive reads).</summary>
    internal bool TryReadRecord(int id, ref byte[] buf, out int length) {
        length = 0;
        if (!this.TryReadLeaf(id, ref buf, out var src, out var start, out var end)) return false;
        length = end - start;
        if (!ReferenceEquals(src, buf)) {
            if (buf.Length < length) Array.Resize(ref buf, Math.Max(length, buf.Length * 2));
            Buffer.BlockCopy(src, start, buf, 0, length);
        }
        return true;
    }

    private int ReadExact(long offset, byte[] dst, int dstOffset, int count) {
        this._fs.Position = offset;
        var got = 0;
        while (got < count) { var n = this._fs.Read(dst, dstOffset + got, count - got); if (n <= 0) break; got += n; }
        return got;
    }

    private int AcquireWindow(long offset) {
        var block = offset & ~((long)WinSize - 1);
        var slot = (int)((block >> WinBits) & (WinSlots - 1));
        if (this._winStarts[slot] == block) return slot;
        this._winLens[slot] = this.ReadExact(block, this._winBufs[slot], 0, (int)Math.Min(WinSize, this._length - block));
        this._winStarts[slot] = block;
        return slot;
    }

    private bool ReadRecordUncached(long offset, ref byte[] buf, out int length) {
        length = 0;
        var maxAvail = this._length - offset;
        if (maxAvail <= 0) return false;
        var readLen = (int)Math.Min(1024, maxAvail);
        if (buf.Length < readLen) buf = new byte[readLen];
        int filled = 0, scan = 0;
        bool inStr = false, inCom = false;
        while (true) {
            var toRead = (int)Math.Min(readLen - filled, maxAvail - filled);
            var n = toRead > 0 ? this.ReadExact(offset + filled, buf, filled, toRead) : 0;
            filled += n;
            var hit = ScanRecordEnd(buf, ref scan, filled, filled < maxAvail, ref inStr, ref inCom);
            if (hit > 0) { length = hit; return true; }
            if (n <= 0 || filled >= maxAvail) { length = filled; return filled > 0; }
            readLen = (int)Math.Min((long)readLen * 2, maxAvail);
            if (buf.Length < readLen) Array.Resize(ref buf, readLen);
        }
    }

    private static int ScanRecordEnd(byte[] buf, ref int p, int limit, bool moreData, ref bool inStr, ref bool inCom) {
        while (p < limit) {
            var b = buf[p];
            if (inCom) {
                if (b == (byte)'*') { if (p + 1 >= limit && moreData) return -1; if (p + 1 < limit && buf[p + 1] == (byte)'/') { inCom = false; p += 2; continue; } }
            } else if (inStr) {
                if (b == (byte)'\'') { if (p + 1 >= limit && moreData) return -1; if (p + 1 < limit && buf[p + 1] == (byte)'\'') { p += 2; continue; } inStr = false; }
            } else if (b == (byte)'\'') inStr = true;
            else if (b == (byte)'/') { if (p + 1 >= limit && moreData) return -1; if (p + 1 < limit && buf[p + 1] == (byte)'*') { inCom = true; p += 2; continue; } }
            else if (b == (byte)';') return ++p;
            p++;
        }
        return -1;
    }

    private void ScanOnce() {
        var buf = new byte[1 << 20];
        int valid = 0, recStart = 0, scan = 0;
        long bufFilePos = 0;
        bool inData = false, inStr = false, inCom = false;
        while (true) {
            if (recStart > 0) {
                var rem = valid - recStart;
                Buffer.BlockCopy(buf, recStart, buf, 0, rem);
                bufFilePos += recStart; scan -= recStart; valid = rem; recStart = 0;
            } else if (valid == buf.Length) Array.Resize(ref buf, buf.Length * 2);
            var n = this._fs.Read(buf, valid, buf.Length - valid);
            if (n <= 0) break;
            valid += n;
            while (ScanRecordEnd(buf, ref scan, valid, true, ref inStr, ref inCom) is > 0 and var recEnd) {
                if (!inData) {
                    var p = recStart; StepParse.SkipWs(buf, ref p, recEnd);
                    if (p + 4 <= recEnd && StepParse.Eq(buf, p, 4, "DATA") && (p + 4 == recEnd || !StepParse.IsIdentChar(buf[p + 4]))) inData = true;
                } else this.IndexRecord(buf, recStart, recEnd, bufFilePos);
                recStart = recEnd;
            }
        }
    }

    private void IndexRecord(byte[] buf, int start, int end, long bufFilePos) {
        var p = start; StepParse.SkipWs(buf, ref p, end);
        if (p >= end || buf[p] != (byte)'#') return;
        var hashPos = p++;
        var id = StepParse.ReadUnsignedInt(buf, ref p, end);
        if (id < 0 || !StepParse.Consume(buf, ref p, end, (byte)'=')) return;
        StepParse.SkipWs(buf, ref p, end);
        var ns = p; while (p < end && StepParse.IsIdentChar(buf[p])) p++;
        var nl = p - ns;
        if (nl == 0) return;

        this.SetOffset(id, bufFilePos + hashPos);
        this.EntityCount++;
        if (!StepParse.Consume(buf, ref p, end, (byte)'(')) return;

        if (nl == 25 && StepParse.Eq(buf, ns, nl, "IFCPRODUCTDEFINITIONSHAPE")) { this.ShapeIds.Add(id); return; }
        if (nl == 17 && StepParse.Eq(buf, ns, nl, "IFCUNITASSIGNMENT")) { this.UnitAssignmentIds.Add(id); return; }
        if (nl == 10 && StepParse.Eq(buf, ns, nl, "IFCPROJECT")) { this.ProjectIds.Add(id); return; }
        if (nl == 18 && StepParse.Eq(buf, ns, nl, "IFCRELVOIDSELEMENT")) {
            if (StepParse.SkipArgs(buf, ref p, end, 4) && StepParse.ReadRef(buf, ref p, end) is > 0 and var rel) this.VoidedProductIds.Add(rel);
            return;
        }
        // Every IfcProduct subtype starts with GlobalId ('...') at arg 0 and Representation (#IfcProductDefinitionShape) at arg 6.
        StepParse.SkipWs(buf, ref p, end);
        if (p >= end || buf[p] != (byte)'\'' || StepParse.Starts(buf, ns, nl, "IFCREL") || StepParse.Starts(buf, ns, nl, "IFCPROPERTY")) return;
        if (!StepParse.SkipArgs(buf, ref p, end, 6)) return;
        StepParse.SkipWs(buf, ref p, end);
        if (p < end && buf[p] == (byte)'#' && StepParse.ReadRef(buf, ref p, end) is > 0 and var shapeRef)
            this.ProductCandidates.Add((id, shapeRef));
    }
}

/// <summary>Zero-allocation ASCII STEP Part 21 token parser over byte slices.</summary>
internal static class StepParse {
    private static readonly double[] Pow10 = [
        1e0, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11,
        1e12, 1e13, 1e14, 1e15, 1e16, 1e17, 1e18, 1e19, 1e20, 1e21, 1e22
    ];

    internal static bool IsIdentChar(byte b) =>
        (uint)(b - 'A') <= 25u || (uint)(b - 'a') <= 25u || (uint)(b - '0') <= 9u || b == (byte)'_';

    internal static void SkipWs(byte[] buf, ref int p, int end) {
        while (p < end) {
            var b = buf[p];
            if (b is (byte)' ' or (byte)'\t' or (byte)'\r' or (byte)'\n') { p++; continue; }
            if (b == (byte)'/' && p + 1 < end && buf[p + 1] == (byte)'*') {
                p += 2; while (p + 1 < end && !(buf[p] == (byte)'*' && buf[p + 1] == (byte)'/')) p++; p = Math.Min(end, p + 2); continue;
            }
            break;
        }
    }

    internal static bool Eq(byte[] buf, int start, int len, string upper) {
        if (len != upper.Length) return false;
        for (var i = 0; i < len; i++) { var b = buf[start + i]; if ((uint)(b - 'a') <= 25u) b -= 32; if (b != (byte)upper[i]) return false; }
        return true;
    }

    internal static bool Starts(byte[] buf, int start, int len, string upper) => len >= upper.Length && Eq(buf, start, upper.Length, upper);

    internal static string ReadUpper(byte[] buf, int start, int len) {
        var c = new char[len];
        for (var i = 0; i < len; i++) { var b = buf[start + i]; c[i] = (char)((uint)(b - 'a') <= 25u ? b - 32 : b); }
        return new string(c);
    }

    internal static bool TryReadEntityName(byte[] buf, ref int p, int end, out int ns, out int nl) {
        SkipWs(buf, ref p, end);
        if (p < end && buf[p] == (byte)'#') { p++; ReadUnsignedInt(buf, ref p, end); Consume(buf, ref p, end, (byte)'='); SkipWs(buf, ref p, end); }
        ns = p; while (p < end && IsIdentChar(buf[p])) p++; nl = p - ns;
        return nl > 0 && Consume(buf, ref p, end, (byte)'(');
    }

    internal static int ReadUnsignedInt(byte[] buf, ref int p, int end) {
        SkipWs(buf, ref p, end);
        var s = p; long v = 0;
        while (p < end && (uint)(buf[p] - '0') <= 9u) v = v * 10 + (buf[p++] - '0');
        return p == s || v > int.MaxValue ? -1 : (int)v;
    }

    internal static int ReadInt(byte[] buf, ref int p, int end) {
        SkipWs(buf, ref p, end);
        var neg = p < end && buf[p] == (byte)'-';
        if (p < end && buf[p] is (byte)'-' or (byte)'+') p++;
        var v = ReadUnsignedInt(buf, ref p, end);
        return v < 0 ? 0 : (neg ? -v : v);
    }

    internal static int ReadRef(byte[] buf, ref int p, int end) {
        SkipWs(buf, ref p, end);
        if (p >= end || buf[p] is (byte)'$' or (byte)'*') { if (p < end) p++; return 0; }
        if (buf[p] != (byte)'#') { SkipValue(buf, ref p, end); return 0; }
        p++;
        return Math.Max(0, ReadUnsignedInt(buf, ref p, end));
    }

    internal static bool Consume(byte[] buf, ref int p, int end, byte ch) { SkipWs(buf, ref p, end); if (p < end && buf[p] == ch) { p++; return true; } return false; }
    internal static bool Comma(byte[] buf, ref int p, int end) => Consume(buf, ref p, end, (byte)',');
    internal static int NextRef(byte[] buf, ref int p, int end) => Comma(buf, ref p, end) ? ReadRef(buf, ref p, end) : 0;
    internal static double NextDouble(byte[] buf, ref int p, int end) => Comma(buf, ref p, end) ? ReadDouble(buf, ref p, end) : 0;
    internal static string? NextEnum(byte[] buf, ref int p, int end) => Comma(buf, ref p, end) ? ReadEnum(buf, ref p, end) : null;

    internal static bool SkipArgs(byte[] buf, ref int p, int end, int count) {
        for (var i = 0; i < count; i++) { SkipValue(buf, ref p, end); if (!Comma(buf, ref p, end)) return false; }
        return true;
    }

    internal static string? ReadString(byte[] buf, ref int p, int end) {
        SkipWs(buf, ref p, end);
        if (p >= end || buf[p] is (byte)'$' or (byte)'*') { if (p < end) p++; return null; }
        if (buf[p] != (byte)'\'') { SkipValue(buf, ref p, end); return null; }
        int start = ++p; var esc = false;
        while (p < end) {
            if (buf[p] == (byte)'\'') {
                if (p + 1 < end && buf[p + 1] == (byte)'\'') { esc = true; p += 2; continue; }
                var strEnd = p++;
                if (!esc) return Encoding.ASCII.GetString(buf, start, strEnd - start);
                var sb = new StringBuilder(strEnd - start);
                for (var i = start; i < strEnd; i++) { sb.Append((char)buf[i]); if (buf[i] == (byte)'\'' && i + 1 < strEnd && buf[i + 1] == (byte)'\'') i++; }
                return sb.ToString();
            }
            p++;
        }
        return null;
    }

    internal static string? ReadEnum(byte[] buf, ref int p, int end) {
        SkipWs(buf, ref p, end);
        if (p >= end || buf[p] is (byte)'$' or (byte)'*') { if (p < end) p++; return null; }
        if (buf[p] != (byte)'.') { SkipValue(buf, ref p, end); return null; }
        var start = ++p; while (p < end && buf[p] != (byte)'.') p++;
        var res = ReadUpper(buf, start, p - start);
        if (p < end) p++;
        return res;
    }

    internal static double? ReadNullableDouble(byte[] buf, ref int p, int end) {
        SkipWs(buf, ref p, end);
        if (p >= end || buf[p] is (byte)'$' or (byte)'*') { if (p < end) p++; return null; }
        return ReadDouble(buf, ref p, end);
    }

    internal static double ReadDouble(byte[] buf, ref int p, int end) {
        SkipWs(buf, ref p, end);
        if (p >= end || buf[p] is (byte)'$' or (byte)'*') { if (p < end) p++; return 0; }
        if ((uint)(buf[p] - 'A') <= 25u || (uint)(buf[p] - 'a') <= 25u) {
            while (p < end && IsIdentChar(buf[p])) p++;
            if (!Consume(buf, ref p, end, (byte)'(')) return 0;
            var inner = ReadDouble(buf, ref p, end); Consume(buf, ref p, end, (byte)')');
            return inner;
        }
        int tokStart = p, sig = 0, frac = 0; ulong mant = 0; var ovf = false;
        var neg = buf[p] == (byte)'-'; if (buf[p] is (byte)'-' or (byte)'+') p++;
        while (p < end && (uint)(buf[p] - '0') <= 9u) { var d = (uint)(buf[p++] - '0'); if (sig < 18) { if (mant != 0 || d != 0) sig++; mant = mant * 10 + d; } else ovf = true; }
        if (p < end && buf[p] == (byte)'.') {
            p++;
            while (p < end && (uint)(buf[p] - '0') <= 9u) { var d = (uint)(buf[p++] - '0'); if (sig < 18) { if (mant != 0 || d != 0) sig++; mant = mant * 10 + d; frac++; } else ovf = true; }
        }
        var exp = -frac;
        if (p < end && buf[p] is (byte)'E' or (byte)'e') {
            p++; var eneg = p < end && buf[p] == (byte)'-'; if (p < end && buf[p] is (byte)'-' or (byte)'+') p++;
            var ev = 0; while (p < end && (uint)(buf[p] - '0') <= 9u) ev = ev * 10 + (buf[p++] - '0');
            exp += eneg ? -ev : ev;
        }
        if (ovf || exp < -22 || exp > 22)
            return double.TryParse(Encoding.ASCII.GetString(buf, tokStart, p - tokStart), NumberStyles.Float, CultureInfo.InvariantCulture, out var v) ? v : 0;
        double res = exp > 0 ? mant * Pow10[exp] : exp < 0 ? mant / Pow10[-exp] : mant;
        return neg ? -res : res;
    }

    internal static void SkipValue(byte[] buf, ref int p, int end) {
        SkipWs(buf, ref p, end);
        if (p >= end) return;
        if (buf[p] == (byte)'\'') { SkipString(buf, ref p, end); return; }
        if (buf[p] == (byte)'(') { SkipBalanced(buf, ref p, end); return; }
        while (p < end && buf[p] is not ((byte)',' or (byte)')' or (byte)';')) {
            if (buf[p] == (byte)'(') { SkipBalanced(buf, ref p, end); return; }
            if (buf[p] == (byte)'\'') SkipString(buf, ref p, end); else p++;
        }
    }

    private static void SkipString(byte[] buf, ref int p, int end) {
        for (p++; p < end; p++) if (buf[p] == (byte)'\'') { if (p + 1 < end && buf[p + 1] == (byte)'\'') p++; else { p++; return; } }
    }

    private static void SkipBalanced(byte[] buf, ref int p, int end) {
        for (var depth = 0; p < end;) {
            var b = buf[p];
            if (b == (byte)'\'') { SkipString(buf, ref p, end); continue; }
            if (b == (byte)'/' && p + 1 < end && buf[p + 1] == (byte)'*') { SkipWs(buf, ref p, end); continue; }
            p++;
            if (b == (byte)'(') depth++; else if (b == (byte)')' && --depth <= 0) return;
        }
    }

    internal static void ReadListInto(byte[] buf, ref int p, int end, bool refs, List<int> dest) {
        dest.Clear();
        if (!Consume(buf, ref p, end, (byte)'(')) { SkipValue(buf, ref p, end); return; }
        while (p < end) {
            SkipWs(buf, ref p, end);
            if (p >= end || buf[p] == (byte)')') { if (p < end) p++; break; }
            var v = refs ? ReadRef(buf, ref p, end) : ReadInt(buf, ref p, end);
            if (!refs || v > 0) dest.Add(v);
            Comma(buf, ref p, end);
        }
    }

    internal static int[] ReadRefList(byte[] buf, ref int p, int end) { var l = new List<int>(); ReadListInto(buf, ref p, end, true, l); return l.ToArray(); }
    internal static int[] ReadIntList(byte[] buf, ref int p, int end) { var l = new List<int>(); ReadListInto(buf, ref p, end, false, l); return l.ToArray(); }
}