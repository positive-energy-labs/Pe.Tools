using NetTopologySuite.Algorithm;
using NetTopologySuite.Geometries;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;

namespace Pe.Revit.Partition;

public static partial class Rails {
    public const string Framing = "framing";

    private static readonly string[] FramingCategories = ["Structural Framing"];

    private const double StudMaxFt = 0.7, StudMinFt = 0.02;

    private const double StudRowFt = 0.1, StudRad = 1.0 * Math.PI / 180;

    private const double StudGapFt = 2.1;

    private const int RowMinStuds = 3;

    private const double CoincideRad = 3.0 * Math.PI / 180, CoincideShare = 0.5;

    public sealed record Stud(double Theta, double X, double Y, double Depth, double Width, Handle Handle);

    public static List<Stud> Studs(PartitionInput input) {
        var studs = new List<Stud>();
        foreach (var e in input.Knee.Elements) {
            if (e.Handle.Kind == PrimKind.Curve2D || !FramingCategories.Contains(e.Handle.Category, StringComparer.OrdinalIgnoreCase)) continue;
            var pts = e.Pieces.SelectMany(p => Enumerable.Range(0, p.Length / 2).Select(k => new Coordinate(p[2 * k], p[(2 * k) + 1]))).ToArray();
            if (pts.Length < 3 || MinimumDiameter.GetMinimumRectangle(Gf.CreateMultiPointFromCoords(pts)) is not Polygon poly) continue;
            var c = poly.ExteriorRing.Coordinates;
            var (e0, e1) = (c[0].Distance(c[1]), c[1].Distance(c[2]));
            if (Math.Max(e0, e1) > StudMaxFt || Math.Min(e0, e1) < StudMinFt) continue;
            var (a, b) = e0 < e1 ? (c[0], c[1]) : (c[1], c[2]);
            var th = Math.Atan2(b.Y - a.Y, b.X - a.X);
            if (th < 0) th += Math.PI;
            if (th >= Math.PI - StudRad) th -= Math.PI;
            var ctr = poly.Centroid.Coordinate;
            studs.Add(new Stud(th, ctr.X, ctr.Y, Math.Max(e0, e1), Math.Min(e0, e1), e.Handle));
        }
        return studs;
    }

    public static List<Rail> StudRows(IReadOnlyList<Stud> studs) {
        var rails = new List<Rail>();
        var byAngle = studs.OrderBy(s => s.Theta).ToList();
        for (int i = 0, j; i < byAngle.Count; i = j) {
            for (j = i + 1; j < byAngle.Count && byAngle[j].Theta - byAngle[j - 1].Theta <= StudRad; j++) { }
            var dir = byAngle.GetRange(i, j - i);
            var th = dir.Average(s => s.Theta);
            var (cs, sn) = (Math.Cos(th), Math.Sin(th));
            var placed = dir.Select(s => (Rho: (-s.X * sn) + (s.Y * cs), S: (s.X * cs) + (s.Y * sn), Stud: s)).OrderBy(s => s.Rho).ToList();
            for (int r = 0, q; r < placed.Count; r = q) {
                for (q = r + 1; q < placed.Count && placed[q].Rho - placed[q - 1].Rho <= StudRowFt; q++) { }
                var row = placed.GetRange(r, q - r).OrderBy(s => s.S).ToList();
                for (int k = 0, m; k < row.Count; k = m) {
                    for (m = k + 1; m < row.Count && row[m].S - row[m - 1].S <= StudGapFt; m++) { }
                    var run = row.GetRange(k, m - k);
                    var (s0, s1) = (run[0].S - (run[0].Stud.Width / 2), run[^1].S + (run[^1].Stud.Width / 2));
                    if (run.Count < RowMinStuds) continue;
                    var rho = run.Average(s => s.Rho);
                    rails.Add(new Rail([(s0 * cs) - (rho * sn), (s0 * sn) + (rho * cs)], [(s1 * cs) - (rho * sn), (s1 * sn) + (rho * cs)],
                        run.Select(s => s.Stud.Depth).OrderBy(d => d).ElementAt(run.Count / 2), Framing, run[0].Stud.Handle));
                }
            }
        }
        return rails;
    }

    public static IEnumerable<Rail> FramingRails(PartitionInput input, IReadOnlyList<Rail> walls) =>
        StudRows(Studs(input)).Where(f => !walls.Any(w => Coincide(f, w)));

    private static bool Coincide(Rail f, Rail w) {
        var (lf, lw) = (Len(f.A, f.B), Len(w.A, w.B));
        var (ux, uy) = ((w.B[0] - w.A[0]) / lw, (w.B[1] - w.A[1]) / lw);
        if (Math.Abs(((f.B[0] - f.A[0]) * uy) - ((f.B[1] - f.A[1]) * ux)) / lf > Math.Sin(CoincideRad)) return false;
        double T(double[] p) => ((p[0] - w.A[0]) * ux) + ((p[1] - w.A[1]) * uy);
        double C(double[] p) => (-(p[0] - w.A[0]) * uy) + ((p[1] - w.A[1]) * ux);
        if (Math.Abs((C(f.A) + C(f.B)) / 2) > (Math.Max(f.ThicknessFt, w.ThicknessFt) / 2) + 0.1) return false;
        var (t0, t1) = (Math.Min(T(f.A), T(f.B)), Math.Max(T(f.A), T(f.B)));
        return Math.Min(t1, lw) - Math.Max(t0, 0) >= CoincideShare * lf;
    }
}
