using System.Buffers.Binary;
using System.Diagnostics;
using Pe.Space;

namespace Lab.Engine;

/// <summary>
///     The spatial workload: a Chadds SA 7 overview plenum (the exact generator, counts and seed of
///     Pe.Shared.Portable.Tests SpaceSearchWireTests.Plenum(7, 501, 3_000, 270, 105, 20, seed 7) at 54b75cdd1, which models the
///     live Chadds SA 7 capture) meshed as closed boxes (12 triangles per element, Prim = element index), and one
///     clearance probe per focus member: the duct centreline through its padded box, nearest obstacle within 2 ft via
///     the real Pe.Space Bvh&lt;Triangle3&gt;.ClosestToSegment.
/// </summary>
public static class Space {
    public const uint Magic = 0x314E4C50; // "PLN1"

    public sealed record Plenum(double[] Tris, int[] Prims, double[] Queries, double Radius) {
        public int TriCount => this.Prims.Length;
        public int QueryCount => this.Queries.Length / 6;
    }

    public static Plenum Generate() {
        // SpaceSearchWireTests.Plenum, verbatim draws: members first, then elements, one Random(seed).
        const int members = 501, elements = 3_000; const double width = 270, depth = 105, reach = 20;
        var random = new Random(7);
        double At(double max) => random.NextDouble() * max;
        var boxes = Enumerable.Range(0, members).Select(_ => {
            var (x, y) = (At(width), At(depth));
            return new[] { x - reach, y - reach, 9 - reach / 4, x + reach + At(12), y + reach + At(3), 12 + reach / 4 };
        }).ToArray();
        var tris = new List<double>(elements * 12 * 9);
        var prims = new List<int>(elements * 12);
        for (var i = 0; i < elements; i++) {
            var (x, y, z) = (At(width), At(depth), 9 + At(3));
            var b = new[] { x, y, z, x + 0.5 + At(8), y + 0.5 + At(1.5), z + 0.5 + At(1) };
            foreach (var t in BoxTriangles(b)) { tris.AddRange(t); prims.Add(i); }
        }
        // The probe: each member box's own duct centreline, along x at the box's centre (y, z), 2 ft clearance.
        var queries = boxes.SelectMany(b => new[] { b[0], (b[1] + b[4]) / 2, (b[2] + b[5]) / 2, b[3], (b[1] + b[4]) / 2, (b[2] + b[5]) / 2 }).ToArray();
        return new Plenum(tris.ToArray(), prims.ToArray(), queries, 2.0);
    }

    private static IEnumerable<double[]> BoxTriangles(double[] b) {
        double[] V(int i) => [(i & 1) == 0 ? b[0] : b[3], (i & 2) == 0 ? b[1] : b[4], (i & 4) == 0 ? b[2] : b[5]];
        int[][] faces = [[0, 2, 3, 1], [4, 5, 7, 6], [0, 1, 5, 4], [2, 6, 7, 3], [0, 4, 6, 2], [1, 3, 7, 5]];
        foreach (var f in faces) {
            yield return [.. V(f[0]), .. V(f[1]), .. V(f[2])];
            yield return [.. V(f[0]), .. V(f[2]), .. V(f[3])];
        }
    }

    public static byte[] Encode(Plenum p) {
        var bytes = new byte[4 + 4 + 4 + 8 + p.Tris.Length * 8 + p.Prims.Length * 4 + p.Queries.Length * 8];
        var s = bytes.AsSpan();
        BinaryPrimitives.WriteUInt32LittleEndian(s, Magic);
        BinaryPrimitives.WriteInt32LittleEndian(s[4..], p.TriCount);
        BinaryPrimitives.WriteInt32LittleEndian(s[8..], p.QueryCount);
        BinaryPrimitives.WriteDoubleLittleEndian(s[12..], p.Radius);
        var o = 20;
        foreach (var v in p.Tris) { BinaryPrimitives.WriteDoubleLittleEndian(s[o..], v); o += 8; }
        foreach (var v in p.Prims) { BinaryPrimitives.WriteInt32LittleEndian(s[o..], v); o += 4; }
        foreach (var v in p.Queries) { BinaryPrimitives.WriteDoubleLittleEndian(s[o..], v); o += 8; }
        return bytes;
    }

    public static Plenum Decode(ReadOnlySpan<byte> s) {
        if (BinaryPrimitives.ReadUInt32LittleEndian(s) != Magic) throw new InvalidDataException("not a PLN1 plenum");
        var (n, m) = (BinaryPrimitives.ReadInt32LittleEndian(s[4..]), BinaryPrimitives.ReadInt32LittleEndian(s[8..]));
        var radius = BinaryPrimitives.ReadDoubleLittleEndian(s[12..]);
        var o = 20;
        var tris = new double[n * 9];
        for (var i = 0; i < tris.Length; i++, o += 8) tris[i] = BinaryPrimitives.ReadDoubleLittleEndian(s[o..]);
        var prims = new int[n];
        for (var i = 0; i < n; i++, o += 4) prims[i] = BinaryPrimitives.ReadInt32LittleEndian(s[o..]);
        var q = new double[m * 6];
        for (var i = 0; i < q.Length; i++, o += 8) q[i] = BinaryPrimitives.ReadDoubleLittleEndian(s[o..]);
        return new Plenum(tris, prims, q, radius);
    }

    public sealed record Index(Bvh<Triangle3> Bvh, Triangle3[] Tris, double BuildMs);

    public static Index Build(Plenum p) {
        var sw = Stopwatch.StartNew();
        var tris = new Triangle3[p.TriCount];
        for (var i = 0; i < tris.Length; i++) {
            var k = i * 9;
            tris[i] = new Triangle3(new Vec3(p.Tris[k], p.Tris[k + 1], p.Tris[k + 2]), new Vec3(p.Tris[k + 3], p.Tris[k + 4], p.Tris[k + 5]),
                new Vec3(p.Tris[k + 6], p.Tris[k + 7], p.Tris[k + 8]), p.Prims[i]);
        }
        var bvh = Bvh<Triangle3>.Build(tris);
        return new Index(bvh, tris, sw.Elapsed.TotalMilliseconds);
    }

    public sealed record Answer(int[] Prim, double[] Distance, long Examined, double QueryMs, int Hits);

    public static Answer Query(Index ix, Plenum p) {
        var sw = Stopwatch.StartNew();
        var m = p.QueryCount;
        var prim = new int[m];
        var dist = new double[m];
        long examined = 0;
        var hits = 0;
        for (var i = 0; i < m; i++) {
            var q = i * 6;
            var best = ix.Bvh.ClosestToSegment(new Vec3(p.Queries[q], p.Queries[q + 1], p.Queries[q + 2]),
                new Vec3(p.Queries[q + 3], p.Queries[q + 4], p.Queries[q + 5]), p.Radius, null, out var d, out _, out var ex);
            examined += ex;
            prim[i] = best < 0 ? -1 : ix.Tris[best].Prim;
            dist[i] = d;
            if (best >= 0) hits++;
        }
        return new Answer(prim, dist, examined, sw.Elapsed.TotalMilliseconds, hits);
    }
}
