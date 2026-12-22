using NetTopologySuite.Geometries;
using NetTopologySuite.Operation.Overlay.Snap;

namespace Pe.Revit.Takeoff;

public static class Kernel
{
    public static double Shoelace(List<double[]> p)
    {
        double s = 0;
        int m = p.Count;
        for (int i = 0; i < m; i++)
        {
            var a = p[i];
            var b = p[(i + 1) % m];
            s += (a[0] * b[1]) - (b[0] * a[1]);
        }

        return s / 2;
    }

    // FOOTGUN: Revit refuses filled regions with edges below ShortCurveTolerance and reads near-collinear retraces as self-intersections.
    public const double WeldFt = 0.01;
    public const double SpikeFt = 0.005;

    public const double MinRingSqft = 1.0;

    public static List<CurveLoop> ToLoops(List<double[]> outer, IEnumerable<List<double[]>> holes, double z = 0) =>
        Rings(outer, holes).Select(r => ToLoop(r, z)).ToList();

    public static CurveLoop ToLoop(List<double[]> ring, double z)
    {
        var cl = new CurveLoop();
        for (int i = 0; i < ring.Count; i++)
            cl.Append(Line.CreateBound(new XYZ(ring[i][0], ring[i][1], z),
                new XYZ(ring[(i + 1) % ring.Count][0], ring[(i + 1) % ring.Count][1], z)));
        return cl;
    }

    // FOOTGUN: Revit refuses a filled region when a hole touches its outer loop, even when the contact is a narrow notch.
    public static List<List<double[]>> Rings(List<double[]> outer, IEnumerable<List<double[]>> holes)
    {
        var f = NetTopologySuite.NtsGeometryServices.Instance.CreateGeometryFactory();
        LinearRing Ring(List<double[]> r) => f.CreateLinearRing([.. r.Select(p => new Coordinate(p[0], p[1])), new Coordinate(r[0][0], r[0][1])]);
        var shell = CleanRing(outer);
        if (Math.Abs(Shoelace(shell)) < MinRingSqft) return [];
        var inner = holes.Select(CleanRing).Where(h => Math.Abs(Shoelace(h)) >= MinRingSqft).ToList();
        var touching = inner.Where(h => Ring(shell).Distance(Ring(h)) <= WeldFt).ToList();
        Geometry face = f.CreatePolygon(Ring(shell), [.. inner.Except(touching).Select(Ring)]);
        foreach (var h in touching)
            face = face.Difference(new GeometrySnapper(f.CreatePolygon(Ring(h))).SnapTo(face, WeldFt));
        return Enumerable.Range(0, face.NumGeometries).Select(i => (Polygon)face.GetGeometryN(i))
            .SelectMany(p => p.InteriorRings.Prepend(p.Shell))
            .Select(r => CleanRing([.. r.Coordinates.Take(r.Coordinates.Length - 1).Select(c => new[] { c.X, c.Y })]))
            .Where(r => Math.Abs(Shoelace(r)) >= MinRingSqft).ToList();
    }

    public static List<double[]> CleanRing(List<double[]> pts)
    {
        var ring = new List<double[]>();
        foreach (var p in pts)
            if (ring.Count == 0 || Dist(ring[^1], p) > WeldFt) ring.Add(p);
        for (bool changed = true; changed && ring.Count >= 3;)
        {
            changed = false;
            for (int i = 0; i < ring.Count && ring.Count >= 3; i++)
            {
                var a = ring[(i + ring.Count - 1) % ring.Count];
                var b = ring[i];
                var c = ring[(i + 1) % ring.Count];
                var chord = Dist(a, c);
                var off = chord <= WeldFt ? 0 : Math.Abs(((c[0] - a[0]) * (b[1] - a[1])) - ((c[1] - a[1]) * (b[0] - a[0]))) / chord;
                if (Dist(a, b) > WeldFt && off > SpikeFt) continue;
                ring.RemoveAt(i);
                changed = true;
                i--;
            }
        }
        return ring.Count >= 3 ? ring : [];
    }

    private static double Dist(double[] a, double[] b) => Math.Sqrt(((a[0] - b[0]) * (a[0] - b[0])) + ((a[1] - b[1]) * (a[1] - b[1])));
}
