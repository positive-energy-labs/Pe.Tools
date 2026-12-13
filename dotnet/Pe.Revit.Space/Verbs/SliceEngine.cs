namespace Pe.Revit.Space;

public static partial class Verbs {
    // ponytail: an unclipped slice reads its whole band; Revit keeps elements within 20 miles (105,600 ft) of the origin.
    private const double Far = 1e6;

    private static Aabb Slab(double z0, double z1, Aabb? xyClip) => xyClip is { } c
        ? new Aabb(c.MinX, c.MinY, Math.Min(z0, z1), c.MaxX, c.MaxY, Math.Max(z0, z1))
        : new Aabb(-Far, -Far, Math.Min(z0, z1), Far, Far, Math.Max(z0, z1));

    /// <summary>
    ///     Rereads selected host or linked CAD imports. XY rejects curves outside the box; z0..z1
    ///     selects curves through the same per-curve storey-band assumption used by ribbons.
    /// </summary>
    public static OriginalCurvesAnswer OriginalCurves(Document document, double z0, double z1, Aabb xyClip, Filter filter) =>
        OriginalCurves(SpaceWorld.Prepare(document, Slab(z0, z1, xyClip), curves: true), z0, z1, xyClip, filter);

    public static OriginalCurvesAnswer OriginalCurves(
        World world,
        double z0,
        double z1,
        Aabb xyClip,
        Filter filter
    ) {
        if (z1 < z0) (z0, z1) = (z1, z0);
        world.Require(Slab(z0, z1, xyClip), new Filter(Kinds: [PrimKind.Curve2D]));
        var sw = System.Diagnostics.Stopwatch.StartNew();

        var touched = world.Partitions.Where(p => filter.Wants(p.Kind)).ToList();
        var result = new List<OriginalCurve>();
        var failures = new List<CurveCaptureFailure>();
        var categories = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        int candidates = 0, examined = 0, skipped = 0;

        foreach (var partition in touched) {
            var imports = partition.Prims.Where(r => r.Kind == PrimKind.Curve2D)
                .GroupBy(r => r.ElementId).OrderBy(g => g.Key);
            var levels = new FilteredElementCollector(partition.Doc).OfClass(typeof(Level)).Cast<Level>()
                .Select(l => (l.ProjectElevation, l.Name)).ToList();
            foreach (var rows in imports) {
                var eligible = rows.Where(row => partition.Wants(filter, row)).ToList();
                if (eligible.Count == 0 || !eligible.Any(r => OverlapsXy(r.Box, xyClip))) {
                    continue;
                }
                if (partition.Doc.GetElement(rows.Key.ToElementId()) is not ImportInstance import) {
                    failures.Add(new CurveCaptureFailure([], "traversal", $"import {rows.Key} was unavailable"));
                    continue;
                }

                var curves = new List<Ingest.CapturedCurve>();
                var importFailures = new List<CurveCaptureFailure>();
                Ingest.ReadCurves(import, curves, importFailures);
                var importHandle = partition.HandleFor(eligible[0]);
                failures.AddRange(importFailures.Select(f => f with { Handle = importHandle }));
                candidates += curves.Count;
                foreach (var curve in curves) {
                    var row = eligible.FirstOrDefault(r => string.Equals(r.Layer, curve.Layer, StringComparison.OrdinalIgnoreCase));
                    if (row is null || !CurveOverlaps(curve.Points, levels, partition.Transform, z0, z1, xyClip)) {
                        skipped++;
                        continue;
                    }
                    examined++;
                    _ = categories.Add(row.Category);
                    try {
                        result.Add(ToOriginal(partition.HandleFor(row), curve, partition.Transform));
                    } catch (Exception ex) {
                        failures.Add(new CurveCaptureFailure(curve.Path, "curve-pose", ex.Message,
                            partition.HandleFor(row)));
                    }
                }
            }
        }

        sw.Stop();
        return new OriginalCurvesAnswer(
            world.EvidenceFor(touched, filter),
            new Searched(touched.Count, categories.Count, candidates, examined, skipped),
            result, failures,
            "selected-import-curves-by-ribbon-band; not-a-physical-opening-inventory",
            Math.Round(sw.Elapsed.TotalMilliseconds, 3));
    }

    private static bool CurveOverlaps(
        IList<XYZ> points,
        IReadOnlyList<(double Z, string Name)> levels,
        Transform transform,
        double z0,
        double z1,
        Aabb clip
    ) {
        var band = Ingest.Band(levels, points);
        double minX = double.MaxValue, minY = double.MaxValue, minZ = double.MaxValue;
        double maxX = double.MinValue, maxY = double.MinValue, maxZ = double.MinValue;
        foreach (var point in points) {
            Include(point);
            Include(new XYZ(point.X, point.Y, band.TopZ));
        }
        return minX <= clip.MaxX && maxX >= clip.MinX
            && minY <= clip.MaxY && maxY >= clip.MinY
            && minZ <= z1 && maxZ >= z0;

        void Include(XYZ point) {
            var host = transform.IsIdentity ? point : transform.OfPoint(point);
            minX = Math.Min(minX, host.X); maxX = Math.Max(maxX, host.X);
            minY = Math.Min(minY, host.Y); maxY = Math.Max(maxY, host.Y);
            minZ = Math.Min(minZ, host.Z); maxZ = Math.Max(maxZ, host.Z);
        }
    }

    private static OriginalCurve ToOriginal(Handle handle, Ingest.CapturedCurve curve, Transform transform) {
        double[] Point(XYZ p) {
            var q = transform.IsIdentity ? p : transform.OfPoint(p);
            return [q.X, q.Y, q.Z];
        }
        double[] Vector(XYZ p) {
            var q = transform.IsIdentity ? p : transform.OfVector(p);
            return [q.X, q.Y, q.Z];
        }
        OriginalArc? arc = null;
        if (curve.Native is Arc a) {
            var radiusVector = transform.IsIdentity ? a.XDirection * a.Radius : transform.OfVector(a.XDirection * a.Radius);
            arc = new OriginalArc(Point(a.Center), radiusVector.GetLength(), a.IsBound,
                a.IsBound ? Point(a.GetEndPoint(0)) : null,
                a.IsBound ? Point(a.GetEndPoint(1)) : null,
                Vector(a.XDirection), Vector(a.YDirection), Vector(a.Normal),
                a.IsBound ? a.GetEndParameter(0) : null,
                a.IsBound ? a.GetEndParameter(1) : null);
        }
        return new OriginalCurve(handle, curve.Path, curve.Layer, curve.Kind,
            curve.Points.Select(Point).ToList(), arc);
    }

    /// <summary>
    ///     What is in this box, by source, category, and kind, plus the ten fattest elements. An element is admitted when its
    ///     own-frame box meets the box: the whole-model read also counted rotated elements whose axis-aligned host box
    ///     reached in while no piece of their geometry did (ADR 0025; ruled 2026-10-28, spatial ledger).
    /// </summary>
    public static CensusAnswer Census(Document document, Aabb box, Filter? filter = null) =>
        Census(SpaceWorld.Prepare(document, box, curves: Curves(filter)), box, filter);

    public static CensusAnswer Census(World world, Aabb box, Filter? filter = null) {
        filter ??= Filter.Default;
        world.Require(box, filter);
        var sw = System.Diagnostics.Stopwatch.StartNew();


        var touched = world.Partitions.Where(p => filter.Wants(p.Kind)).ToList();
        var buckets = new Dictionary<(SourceKind, string, PrimKind, string?), (int Elements, int Triangles)>();
        var top = new List<CensusTop>();
        var cats = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        int candidates = 0, examined = 0, skipped = 0;

        foreach (var p in touched) {
            foreach (var row in p.Prims) {
                candidates++;
                if (!p.Wants(filter, row)) {
                    skipped++;
                    continue;
                }

                if (!row.Box.Overlaps(box)) {
                    skipped++;
                    continue;
                }

                examined++;
                _ = cats.Add(row.Category);
                var key = (p.Kind, row.Category, row.Kind, row.Layer);
                var cur = buckets.TryGetValue(key, out var v) ? v : (0, 0);
                buckets[key] = (cur.Item1 + 1, cur.Item2 + row.Triangles);
                top.Add(new CensusTop(p.HandleFor(row), row.Triangles));
            }
        }

        sw.Stop();
        return new CensusAnswer(
            world.EvidenceFor(touched, filter),
            new Searched(touched.Count, cats.Count, candidates, examined, skipped),
            buckets.Select(kv => new CensusBucket(kv.Key.Item1, kv.Key.Item2, kv.Key.Item3, kv.Value.Elements,
                    kv.Value.Triangles, kv.Key.Item4))
                .OrderByDescending(b => b.Triangles).ToList(),
            top.OrderByDescending(t => t.Triangles).Take(10).ToList(),
            Math.Round(sw.Elapsed.TotalMilliseconds, 3));
    }

    /// <summary>
    ///     Every triangle overlapping the horizontal slab z0..z1, clipped to it and flattened: the
    ///     exact 2D footprint of the model at that height, per element. Sutherland-Hodgman against
    ///     the two planes, then z is dropped. A piece is convex and has 3 to 5 points because it is
    ///     one triangle cut by two parallel planes.
    ///     <para>
    ///         <paramref name="xyClip" /> rejects, it does not cut: an element whose bounds miss the
    ///         rectangle is skipped, but a surviving piece is still the whole triangle clipping and
    ///         may reach outside. Cutting in xy would emit pieces that are no longer triangle
    ///         clippings, and every consumer of this shape assumes they are. The Document entry reads only the band
    ///         within the clip, so an element is admitted when its own-frame box meets that region; a rotated element
    ///         whose axis-aligned box alone reaches the clip is not (ADR 0025; ruled 2026-10-28, spatial ledger).
    ///     </para>
    /// </summary>
    public static SliceAnswer Slice(Document document, double z0, double z1, Filter? filter = null, Aabb? xyClip = null) =>
        Slice(SpaceWorld.Prepare(document, Slab(z0, z1, xyClip), curves: Curves(filter)), z0, z1, filter, xyClip);

    public static SliceAnswer Slice(
        World world,
        double z0,
        double z1,
        Filter? filter = null,
        Aabb? xyClip = null
    ) {
        filter ??= Filter.Default;
        if (z1 < z0) (z0, z1) = (z1, z0);
        world.Require(Slab(z0, z1, xyClip), filter);
        var sw = System.Diagnostics.Stopwatch.StartNew();


        var touched = world.Partitions.Where(p => filter.Wants(p.Kind)).ToList();
        var cats = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var elements = new List<SliceElement>();
        int candidates = 0, examined = 0, skipped = 0, pieces = 0;

        foreach (var p in touched) {
            var prims = p.Prims;
            var tris = p.Tris;
            var starts = p.Starts;
            for (var i = 0; i < prims.Length; i++) {
                candidates++;
                var row = prims[i];
                if (!p.Wants(filter, row) || row.Box.MaxZ < z0 || row.Box.MinZ > z1
                    || (xyClip is { } clip && !OverlapsXy(row.Box, clip))) {
                    skipped++;
                    continue;
                }

                List<double[]>? mine = null;
                for (var k = starts[i]; k < starts[i + 1]; k++) {
                    var t = tris[k];
                    var lo = Math.Min(t.A.Z, Math.Min(t.B.Z, t.C.Z));
                    var hi = Math.Max(t.A.Z, Math.Max(t.B.Z, t.C.Z));
                    if (hi < z0 || lo > z1) continue;
                    var ring = ClipToSlab(t, z0, z1);
                    if (ring is null) continue;
                    (mine ??= []).Add(ring);
                }

                if (mine is null) {
                    skipped++;
                    continue;
                }

                examined++;
                pieces += mine.Count;
                _ = cats.Add(row.Category);
                elements.Add(new SliceElement(p.HandleFor(row), mine));
            }
        }

        sw.Stop();
        return new SliceAnswer(
            world.EvidenceFor(touched, filter),
            new Searched(touched.Count, cats.Count, candidates, examined, skipped),
            elements,
            pieces,
            Math.Round(sw.Elapsed.TotalMilliseconds, 3));
    }

    private static bool OverlapsXy(Aabb box, Aabb clip) =>
        box.MinX <= clip.MaxX && box.MaxX >= clip.MinX && box.MinY <= clip.MaxY && box.MaxY >= clip.MinY;

    /// <summary>Clips one triangle to z0..z1 and drops z. Null when nothing survives or the piece has
    /// no area, which is the same 2e-8 gate the slice export used.</summary>
    private static double[]? ClipToSlab(Tri t, double z0, double z1) {
        Span<Vector3> buf = stackalloc Vector3[8];
        buf[0] = t.A;
        buf[1] = t.B;
        buf[2] = t.C;
        var n = ClipPlane(buf, 3, (float)z0, true);
        if (n < 3) return null;
        n = ClipPlane(buf, n, (float)z1, false);
        if (n < 3) return null;

        var first = buf[0];
        var hasLength = false;
        for (var i = 1; i < n; i++)
            if (buf[i].X != first.X || buf[i].Y != first.Y) { hasLength = true; break; }
        if (!hasLength) return null;

        var ring = new double[n * 2];
        for (var i = 0; i < n; i++) {
            ring[i * 2] = buf[i].X;
            ring[(i * 2) + 1] = buf[i].Y;
        }

        return ring;
    }

    /// <summary>Sutherland-Hodgman against one horizontal plane, in place. Returns the new count;
    /// a triangle cut by two planes never exceeds five points, and the buffer holds eight.</summary>
    private static int ClipPlane(Span<Vector3> poly, int count, float z, bool keepAbove) {
        Span<Vector3> outp = stackalloc Vector3[8];
        var n = 0;
        for (var i = 0; i < count; i++) {
            var cur = poly[i];
            var prev = poly[(i + count - 1) % count];
            var cIn = keepAbove ? cur.Z >= z : cur.Z <= z;
            var pIn = keepAbove ? prev.Z >= z : prev.Z <= z;
            if (cIn) {
                if (!pIn) outp[n++] = Lerp(prev, cur, z);
                outp[n++] = cur;
            } else if (pIn) {
                outp[n++] = Lerp(prev, cur, z);
            }
        }

        for (var i = 0; i < n; i++) poly[i] = outp[i];
        return n;
    }

    private static Vector3 Lerp(Vector3 a, Vector3 b, float z) {
        var t = (z - a.Z) / (b.Z - a.Z);
        return new Vector3(a.X + ((b.X - a.X) * t), a.Y + ((b.Y - a.Y) * t), z);
    }
}
