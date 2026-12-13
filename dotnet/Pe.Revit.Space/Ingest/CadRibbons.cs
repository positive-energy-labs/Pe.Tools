namespace Pe.Revit.Space;

internal static partial class Ingest {
    /// <summary>
    ///     Raises a DWG import's 2D curves into vertical ribbons, one row per layer. Each curve is
    ///     tessellated to a polyline and every edge becomes a quad from the curve up to the storey
    ///     top, which is two triangles. The height is an assumption and travels with the row.
    ///     <para>
    ///         View-specific imports are skipped outright: those are the boneyard drafting sheets,
    ///         which sit in a view's own coordinate space and mean nothing in the model.
    ///     </para>
    /// </summary>
    private static int Ribbons(
        ImportInstance ii,
        int source,
        int firstPrim,
        List<Tri> sink,
        Transform xf,
        List<PrimRow> rows,
        GeometryRead read
    ) {
        if (ii.ViewSpecific) return 0;

        // Collected in the owning document's frame: GetInstanceGeometry already applies the import's
        // own transform, and the link transform is applied once on emit. Multiplying here is the
        // double-transform bug probe 1 hit.
        var captured = new List<CapturedCurve>();
        var failures = new List<CurveCaptureFailure>();
        var doc = ii.Document;
        try {
            ReadCurves(ii, captured, failures);
            if (failures.Count > 0) { read.Failed = true; read.Reason = AcquisitionReason.GeometryRead; }
            var byLayer = captured.GroupBy(c => c.Layer, StringComparer.OrdinalIgnoreCase)
                .ToDictionary(g => g.Key, g => g.Select(c => c.Points).ToList(), StringComparer.OrdinalIgnoreCase);
            if (byLayer.Count == 0) return 0;

            List<(double ProjectElevation, string Name)> levels;
            using (var levelCollector = new FilteredElementCollector(doc))
                levels = levelCollector.OfClass(typeof(Level)).Cast<Level>()
                    .Select(l => (l.ProjectElevation, l.Name)).ToList();
            var added = 0;
            foreach (var pair in byLayer.OrderBy(kv => kv.Key, StringComparer.OrdinalIgnoreCase)) {
                var prim = firstPrim + added;
                var start = sink.Count;
                var reasons = new List<string>();
                var tallest = 0.0;
                void Note(string r) { if (!reasons.Contains(r)) reasons.Add(r); }

                foreach (var poly in pair.Value) {
                    var band = Band(levels, poly);
                    Note(band.Reason);
                    if (band.Span > 1.0) Note($"non-flat polyline, z span {band.Span:F2} ft");
                    if (band.Height > tallest) tallest = band.Height;
                    for (var i = 0; i + 1 < poly.Count; i++) {
                        var a = poly[i];
                        var b = poly[i + 1];
                        if (Math.Abs(a.X - b.X) < 1e-7 && Math.Abs(a.Y - b.Y) < 1e-7) continue;
                        var pa = P(xf, a);
                        var pb = P(xf, b);
                        var qa = P(xf, new XYZ(a.X, a.Y, band.TopZ));
                        var qb = P(xf, new XYZ(b.X, b.Y, band.TopZ));
                        var t1 = new Tri { A = pa, B = pb, C = qb, Prim = prim };
                        var t2 = new Tri { A = pa, B = qb, C = qa, Prim = prim };
                        if (!t1.IsDegenerate) sink.Add(t1);
                        if (!t2.IsDegenerate) sink.Add(t2);
                    }
                }

                var count = sink.Count - start;
                if (count == 0) continue;

                rows.Add(new PrimRow(
                    source, ii.Id.Value(), ii.UniqueId, ii.Category?.Name ?? "<none>",
                    PrimKind.Curve2D, TriangleBounds(sink, start), count, pair.Key, new(tallest, reasons)));
                added++;
            }

            return added;
        } finally {
            foreach (var curve in captured) curve.Native?.Dispose();
        }
    }

    /// <summary>
    ///     The storey band one polyline sits in: its own lowest point up to the first level strictly
    ///     above, or ten feet when it is above the top one. Per polyline, not per import: a site plan
    ///     holds contours at a hundred elevations and one base z for all of them ribbons most from
    ///     the wrong floor. Takes elevations, not Levels, so the arithmetic checks without a document.
    /// </summary>
    public static (double TopZ, double Height, double Span, string Reason) Band(
        IReadOnlyList<(double Z, string Name)> levels, IList<XYZ> poly) {
        const double Tol = 0.01;
        double lo = double.MaxValue, hi = double.MinValue;
        foreach (var p in poly) {
            lo = Math.Min(lo, p.Z);
            hi = Math.Max(hi, p.Z);
        }

        // A polyline sits on its level, so a level at the plane is "below" and must not be the top.
        (double Z, string Name)? below = null, above = null;
        foreach (var l in levels) {
            if (l.Z <= lo + Tol) {
                if (below is null || l.Z > below.Value.Z) below = l;
            } else if (above is null || l.Z < above.Value.Z) {
                above = l;
            }
        }

        var span = hi - lo;
        if (above is null || above.Value.Z - lo < 0.1)
            return (lo + 10.0, 10.0, span, "no level above; 10 ft assumed");
        return (above.Value.Z, above.Value.Z - lo, span,
            $"storey band assumed: {below?.Name ?? "DWG plane"} to {above.Value.Name}");
    }

    /// <summary>
    ///     Every Line, Arc, PolyLine, Ellipse and NurbSpline under the import, tessellated and
    ///     grouped by the GraphicsStyle category name, which is the DWG layer.
    ///     ponytail: a closed polyline is taken exactly as Revit hands it over. No closing edge is
    ///     synthesised, so a shape Revit does not close stays open and its ribbon has a seam.
    /// </summary>
    internal sealed record CapturedCurve(
        IReadOnlyList<int> Path,
        string Layer,
        string Kind,
        Curve? Native,
        IList<XYZ> Points
    );

    internal static void ReadCurves(
        ImportInstance import,
        List<CapturedCurve> curves,
        List<CurveCaptureFailure> failures
    ) {
        GeometryElement? geometry;
        try {
            geometry = import.get_Geometry(Opts);
        } catch (Exception ex) {
            failures.Add(new CurveCaptureFailure([], "traversal", ex.Message));
            return;
        }
        if (geometry is null) {
            failures.Add(new CurveCaptureFailure([], "traversal", "import geometry was null"));
            return;
        }
        using (geometry) Curves(import.Document, geometry, curves, failures, [], 0);
        if (curves.Count > 0) GeometryLedger.Touch(import);
    }

    internal static void Curves(
        Document doc,
        GeometryElement ge,
        List<CapturedCurve> curves,
        List<CurveCaptureFailure> failures,
        IReadOnlyList<int> path,
        int depth
    ) {
        if (depth > 4) {
            failures.Add(new CurveCaptureFailure(path, "traversal", "maximum geometry depth exceeded"));
            return;
        }
        var ordinal = 0;
        foreach (var go in ge) {
            var here = path.Append(ordinal++).ToArray();
            switch (go) {
                case GeometryInstance gi:
                    using (gi) {
                        GeometryElement? inner;
                        try {
                            inner = gi.GetInstanceGeometry();
                        } catch (Exception ex) {
                            failures.Add(new CurveCaptureFailure(here, "traversal", ex.Message));
                            continue;
                        }

                        if (inner is null) failures.Add(new CurveCaptureFailure(here, "traversal", "instance geometry was null"));
                        else using (inner) Curves(doc, inner, curves, failures, here, depth + 1);
                    }
                    break;
                case Curve c: {
                    IList<XYZ> pts;
                    try {
                        pts = c.Tessellate();
                    } catch (Exception ex) {
                        c.Dispose();
                        failures.Add(new CurveCaptureFailure(here, "tessellation", ex.Message));
                        continue;
                    }

                    // Keep c alive when captured (Verbs.OriginalCurves reads Arc pose); dispose otherwise.
                    if (!Add(go, c.GetType().Name, c, pts, here)) c.Dispose();
                    break;
                }
                case PolyLine pl:
                    using (pl) {
                        try {
                            Add(go, nameof(PolyLine), null, pl.GetCoordinates(), here);
                        } catch (Exception ex) {
                            failures.Add(new CurveCaptureFailure(here, "tessellation", ex.Message));
                        }
                    }
                    break;
                default:
                    go.Dispose();
                    break;
            }
        }

        bool Add(GeometryObject go, string kind, Curve? native, IList<XYZ> pts, IReadOnlyList<int> at) {
            if (pts.Count < 2) {
                failures.Add(new CurveCaptureFailure(at, "tessellation", "fewer than two points"));
                return false;
            }
            var layer = Layer(doc, go, out var layerFailure);
            if (layerFailure is not null) failures.Add(new CurveCaptureFailure(at, "layer", layerFailure));
            curves.Add(new CapturedCurve(at, layer, kind, native, pts));
            return true;
        }
    }

    private static string Layer(Document doc, GeometryObject go, out string? failure) {
        try {
            var layer = (doc.GetElement(go.GraphicsStyleId) as GraphicsStyle)?.GraphicsStyleCategory?.Name;
            failure = layer is null ? $"graphics style {go.GraphicsStyleId} resolved no layer" : null;
            return layer ?? "<none>";
        } catch (Exception ex) {
            failure = ex.Message;
            return "<none>";
        }
    }
}
