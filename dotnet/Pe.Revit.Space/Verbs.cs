using Pe.Shared.RevitData;
using static Pe.Space.HorizontalSlice;

namespace Pe.Revit.Space;

/// <summary>
///     Original CAD curves whose existing ribbon band overlaps the requested slab. Completion means
///     the selected imports were visited; it does not mean physical openings were inventoried.
/// </summary>
public sealed record OriginalCurvesAnswer(
    SpatialEvidence Evidence,
    Searched Searched,
    IReadOnlyList<OriginalCurve> Curves,
    IReadOnlyList<CurveCaptureFailure> Failures,
    string Scope,
    double Ms
) : IEvidenced<SpatialEvidence>;

/// <summary>
///     Queries over operation-owned geometry. A Document entry reads only its own question's scope; pass one World,
///     prepared for a scope covering every related question, to share capture across them.
/// </summary>
public static class Verbs {
    /// <summary>The scope of a probe from height z anywhere over this plan box: its xy, maxDistanceFt down and up.</summary>
    public static Aabb ProbeScope(Aabb plan, double z, double maxDistanceFt = 200.0) =>
        VerticalProbe.ProbeScope(plan, z, maxDistanceFt);

    internal static bool Curves(Filter? filter) => filter?.Kinds?.Contains(PrimKind.Curve2D) == true;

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
                Ingest.ReadCurves(import, curves, importFailures, partition.Ledger);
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
        var bounds = Aabb.Empty;
        foreach (var point in points) {
            Include(point);
            Include(new XYZ(point.X, point.Y, band.TopZ));
        }
        return bounds.Overlaps(Slab(z0, z1, clip));

        void Include(XYZ point) {
            var host = transform.IsIdentity ? point : transform.OfPoint(point);
            bounds = bounds.Include(host.AsVector());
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

    /// <summary>Observe triangle surfaces near the profile. No surface witness means UNKNOWN, even inside a closed solid.</summary>
    public static SweepAnswer Sweep(Document document, IReadOnlyList<XYZ> polyline, double widthFt, double heightFt, double clearanceFt, Filter? filter = null) {
        var path = new SweepPath(polyline.Select(p => p.AsVector()).ToArray(), widthFt, heightFt, clearanceFt);
        var reach = path.Reach.Select(corners => corners.Select(p => p.AsXyz()).ToArray()).ToList();
        return Sweep(SpaceWorld.Prepare(document, path.Scope, reach, Curves(filter)), path, filter);
    }

    public static SweepAnswer Sweep(
        World world,
        IReadOnlyList<XYZ> polyline,
        double widthFt,
        double heightFt,
        double clearanceFt,
        Filter? filter = null
    ) => Sweep(world, new SweepPath(polyline.Select(p => p.AsVector()).ToArray(), widthFt, heightFt, clearanceFt), filter);

    // Keep the first witness on ties. Live sweeps and retained inputs visit partitions in the same order.
    internal struct SweepWitness {
        private SurfaceHit? _best;

        internal int? Consider(SurfaceHit? hit) {
            if (hit is not { } surface || this._best is { } previous && surface.Gap >= previous.Gap) return null;
            this._best = surface;
            return surface.Prim;
        }

        internal readonly SweepSegment Segment(int i, Handle? handle) => new(
            i, this._best?.Verdict ?? "UNKNOWN", this._best is { } witness ? Math.Round(witness.Gap, 6) : null,
            handle, this._best?.Point.ToArray(),
            handle is null ? "none-observed" : "observed", "containment-unsupported");
    }

    private static SweepAnswer Sweep(World world, SweepPath path, Filter? filter) {
        filter ??= Filter.Default;
        world.Require(path.Scope, filter);
        var sw = System.Diagnostics.Stopwatch.StartNew();

        var touched = world.Partitions.Where(p => filter.Wants(p.Kind)).ToList();
        var cats = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var segments = new List<SweepSegment>();
        int candidates = 0, examined = 0, skipped = 0;

        for (var i = 0; i < path.Segments.Count; i++) {
            var best = new SweepWitness();
            Handle? bestHandle = null;
            foreach (var p in touched) {
                candidates += p.Prims.Length;
                var hit = path.Nearest(i, p.Bvh, pi => p.Wants(filter, p.Prims[pi]), out var ex);
                examined += ex;
                if (best.Consider(hit) is not { } prim) continue;
                var row = p.Prims[prim];
                bestHandle = p.HandleFor(row);
                _ = cats.Add(row.Category);
            }

            segments.Add(best.Segment(i, bestHandle));
        }

        sw.Stop();
        return new SweepAnswer(
            world.EvidenceFor(touched, filter),
            new Searched(touched.Count, cats.Count, candidates, examined, skipped),
            segments,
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
                if (!p.Wants(filter, row) || Pieces(tris, starts[i], starts[i + 1], row.Box, z0, z1, xyClip) is not { } mine) {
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

    /// <summary>
    ///     Straight down and straight up from one point: the first thing under it and the first thing
    ///     over it. This is what a headroom gate reads — floor to ceiling at a spot — and it answers
    ///     null rather than guessing when the ray leaves the model without hitting anything.
    /// </summary>
    public static ProbeAnswer Probe(Document document, XYZ at, Filter? filter = null, double maxDistanceFt = 200.0, ProbePurpose purpose = ProbePurpose.Obstructions) =>
        Probe(SpaceWorld.Prepare(document, Column(at, maxDistanceFt), curves: Curves(filter)), at, filter, maxDistanceFt, purpose);

    private static Aabb Column(XYZ at, double maxDistanceFt) => ProbeScope(new Aabb(at.X, at.Y, 0, at.X, at.Y, 0), at.Z, maxDistanceFt);

    public static ProbeAnswer Probe(
        World world,
        XYZ at,
        Filter? filter = null,
        double maxDistanceFt = 200.0,
        ProbePurpose purpose = ProbePurpose.Obstructions
    ) {
        filter ??= Filter.Default;
        world.Require(Column(at, maxDistanceFt), filter);
        var sw = System.Diagnostics.Stopwatch.StartNew();

        var touched = world.Partitions.Where(p => filter.Wants(p.Kind)).ToList();
        var cats = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var candidates = 0;
        ProbeHit? down = null, up = null;
        var levelZs = new FilteredElementCollector(world.HostDocument).OfClass(typeof(Level)).Cast<Level>()
            .Select(l => l.ProjectElevation).ToList();

        foreach (var p in touched) {
            candidates += p.Prims.Length;
            var prims = p.Prims;
            bool Wants(int pi) => p.Wants(filter, prims[pi]);

            var (below, above) = p.Bvh.Probe(at.AsVector(), maxDistanceFt, Wants, purpose, pi => prims[pi].HeightRole, levelZs);
            if (below is { } floor && (down is null || floor.DistanceFt < down.DistanceFt)) down = Report(floor);
            if (above is { } ceiling && (up is null || ceiling.DistanceFt < up.DistanceFt)) up = Report(ceiling);

            ProbeHit Report(RayHit hit) {
                var row = prims[hit.Prim];
                _ = cats.Add(row.Category);
                return new ProbeHit(p.HandleFor(row), Math.Round(hit.DistanceFt, 6), Math.Round(hit.Z, 6));
            }
        }

        sw.Stop();
        // Examined counts the two answers, not the traversal: a ray reports what it found, and the
        // tree visit count is not carried out of Bvh for this verb.
        return new ProbeAnswer(
            world.EvidenceFor(touched, filter),
            new Searched(touched.Count, cats.Count, candidates, (down is null ? 0 : 1) + (up is null ? 0 : 1), 0),
            down,
            up,
            maxDistanceFt,
            Math.Round(sw.Elapsed.TotalMilliseconds, 3), purpose);
    }
}
