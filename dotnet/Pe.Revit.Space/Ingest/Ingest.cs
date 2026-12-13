using Pe.Revit.Loader.Documents;
namespace Pe.Revit.Space;

/// <summary>
///     One geometry walk. Medium detail (Fine when Medium misses the body), references off, over one
///     document with one transform.
///     Transforms are applied here and nowhere else: everything downstream is host internal feet.
/// </summary>
internal static partial class Ingest {
    /// <summary>Managed symbol triangles for one read, keyed by native geometry identity, not family type.</summary>
    internal sealed class SymbolMeshes {
        internal readonly Dictionary<(string, string, ViewDetailLevel), (Tri[] Triangles, bool Solid)> Entries = new();
        internal int TriangleCount { get; set; }
    }

    /// <summary>Model categories that carry no obstacle geometry but poison the world AABB.
    /// Proven on projectA: four 3D view crop boxes stretch host X across 13,860 ft.</summary>
    private static readonly HashSet<long> Denied = [
        (long)BuiltInCategory.OST_DuctSystem,
        (long)BuiltInCategory.OST_PipingSystem,
        (long)BuiltInCategory.OST_ElectricalCircuit,
        (long)BuiltInCategory.OST_SwitchSystem,
        (long)BuiltInCategory.OST_Cameras,
        (long)BuiltInCategory.OST_Schedules,
        (long)BuiltInCategory.OST_Sheets,
    ];

    private static readonly Options Opts = new() {
        DetailLevel = ViewDetailLevel.Medium,
        ComputeReferences = false,
        IncludeNonVisibleObjects = false,
    };

    /// <summary>The retry for missing or incomplete bodies. Proven on Chadds 2026-09-26: all
    /// 4,707 pipe fittings, 72 plumbing fixtures and 50 conduit fittings have a Solid only at Fine.</summary>
    private static readonly Options FineOpts = new() {
        DetailLevel = ViewDetailLevel.Fine,
        ComputeReferences = false,
        IncludeNonVisibleObjects = false,
    };

    /// <summary>The category gate. Excludes secondary design options and non-model/denied categories.</summary>
    public static bool Allowed(Element e) {
        var c = e.Category;
        return (!e.ViewSpecific || e is ImportInstance) && e is not SpatialElement
            && e.DesignOption is not { IsPrimary: false }
            && c is not null && c.CategoryType == CategoryType.Model && !Denied.Contains(c.Id.Value());
    }

    /// <summary>
    ///     Appends every row and triangle this element produces.
    ///     A solid or mesh element produces one row, or none when it has no
    ///     geometry. A DWG import produces one row for its 3D content and one Curve2D ribbon row per
    ///     layer, so a filter can name a layer and a Handle can report one. Returns the row count.
    /// </summary>
    public static int Element(Element e, int source, int firstPrim, List<Tri> sink, Transform xf, List<PrimRow> rows, GeometryRead read,
        bool includeCurves = true, Aabb? region = null, SceneBudget? budget = null, SymbolMeshes? symbols = null, Aabb? knownBounds = null) {
        var added = 0;
        var solid = Faces(e, source, firstPrim, sink, xf, region, budget, symbols, read, knownBounds);
        if (solid is not null) {
            rows.Add(solid);
            added++;
        }

        if (includeCurves && e is ImportInstance ii) added += Ribbons(ii, source, firstPrim + added, sink, xf, rows, read);
        return added;
    }

    /// <summary>The solid and mesh half: one row, or null when the element tessellates to nothing.</summary>
    private static PrimRow? Faces(Element e, int source, int prim, List<Tri> sink, Transform xf, Aabb? region, SceneBudget? budget, SymbolMeshes? symbols, GeometryRead miss, Aabb? knownBounds) {
        // View-specific imports sit in drafting/view coordinates, never the 3D model frame.
        if (e.ViewSpecific) return null;
        var start = sink.Count;
        var sawSolid = false;
        Read(e, Opts, xf, prim, sink, ref sawSolid, region, budget, symbols, miss);
        var box = TriangleBounds(sink, start);
        var body = sink.Count > start ? (knownBounds ?? ElementBounds(e, xf))?.AtMeshPrecision() : null;
        // A cuff is a solid too. Retry when it spans less than half the body's longest axis;
        // a region-rejected solid still avoids the second walk. Keep Medium if Fine is worse or absent.
        if (sink.Count == start ? !sawSolid : body is { } b && b.CoverageBy(box) < 0.5) {
            var fine = new List<Tri>();
            var fineSolid = false;
            Read(e, FineOpts, xf, prim, fine, ref fineSolid, region, budget, symbols, miss);
            var fineBox = TriangleBounds(fine, 0);
            if (fine.Count > 0 && (sink.Count == start || body is { } full && full.CoverageBy(fineBox) > full.CoverageBy(box))) {
                sink.RemoveRange(start, sink.Count - start);
                sink.AddRange(fine);
                sawSolid = fineSolid;
                box = fineBox;
            }
        }
        var count = sink.Count - start;
        if (count == 0) return null;

        return new PrimRow(
            source,
            e.Id.Value(),
            e.UniqueId,
            e.Category?.Name ?? "<none>",
            sawSolid ? PrimKind.Solid : PrimKind.Mesh,
            box,
            count,
            HeightRole: HeightRoles.Of(e.Category?.Id.Value(), e is ImportInstance));
    }

    private static void Read(Element e, Options o, Transform xf, int prim, List<Tri> sink, ref bool sawSolid, Aabb? region, SceneBudget? budget, SymbolMeshes? symbols, GeometryRead miss) {
        GeometryElement? ge;
        budget?.Geometry();
        try {
            ge = e.get_Geometry(o);
        } catch {
            miss.Failed = true; miss.Reason = AcquisitionReason.GeometryRead;
            return;
        }

        var before = sink.Count;
        var nativeBefore = budget?.NativeTriangles ?? 0;
        try { using (ge) {
            budget?.AfterNative();
            // Flip winding whenever the caller's transform reflects space, matching LinkedGeometryStore.Place.
            if (ge is not null) Walk(ge, xf, prim, sink, ref sawSolid, region, xf.HasReflection, budget, symbols,
                symbols is null ? "" : PeDocumentIdentity.KeyOf(e.Document).Value, o.DetailLevel, miss);
        } } catch (SceneLimitException) { throw; }
        catch (OperationCanceledException) { throw; }
        catch {
            miss.Failed = true;
            miss.Reason = AcquisitionReason.GeometryRead;
        } finally {
            if (sink.Count > before || (budget?.NativeTriangles ?? 0) > nativeBefore) GeometryLedger.Touch(e);
        }
    }

    // Borrow symbol geometry and apply its instance transform once, without a native deep copy.
    // Joined instance-specific bodies arrive as direct Solids and keep the same path.
    // ponytail: loose curves outside a DWG import, and points, are still dropped. Only an
    // ImportInstance raises its curves into ribbons, because only there does a layer name exist.
    private static void Walk(GeometryElement ge, Transform xf, int prim, List<Tri> outp, ref bool sawSolid, Aabb? region, bool reverseWinding, SceneBudget? budget,
        SymbolMeshes? symbols, string document, ViewDetailLevel detail, GeometryRead miss) {
        // Native symbol hierarchies are acyclic; unlike copied geometry, nested symbols are not flattened.
        foreach (var go in ge) {
            using (go) switch (go) {
                case Solid s:
                    budget?.Native();
                    using (var faces = s.Faces) {
                        budget?.AfterNative();
                        if (faces.Size == 0) break;
                        sawSolid = true;
                        if (region is { } bounds && !Overlaps(s, xf, bounds)) { miss.Outside = true; break; }
                        foreach (Face f in faces) {
                            using (f) {
                                Mesh? m;
                                budget?.Native();
                                try {
                                    m = f.Triangulate();
                                } catch {
                                    miss.Failed = true; miss.Reason = AcquisitionReason.Triangulate;
                                    continue;
                                }

                                using (m) {
                                    budget?.AfterNative();
                                    if (m is not null) Emit(m, xf, prim, outp, reverseWinding, budget);
                                }
                            }
                        }
                    }
                    break;
                case Mesh mm:
                    Emit(mm, xf, prim, outp, reverseWinding, budget);
                    break;
                case GeometryInstance gi: {
                    using var local = gi.Transform;
                    using var toHost = xf.Multiply(local);
                    var key = (document, "", detail);
                    if (symbols is not null) {
                        using var id = gi.GetSymbolGeometryId();
                        key = (document, id.AsUniqueIdentifier(), detail);
                    }
                    if (symbols is not null && symbols.Entries.TryGetValue(key, out var cached)) {
                        Place(cached.Triangles, toHost, prim, outp, reverseWinding ^ local.HasReflection);
                        sawSolid |= cached.Solid;
                        break;
                    }
                    GeometryElement? inner;
                    budget?.Native();
                    try {
                        inner = gi.GetSymbolGeometry();
                    } catch {
                        miss.Failed = true; miss.Reason = AcquisitionReason.GeometryRead;
                        continue;
                    }

                    using (inner) {
                        budget?.AfterNative();
                        if (inner is not null) {
                            if (symbols is null)
                                Walk(inner, toHost, prim, outp, ref sawSolid, region, reverseWinding ^ local.HasReflection, budget, null, document, detail, miss);
                            else {
                                var triangles = new List<Tri>();
                                var solid = false;
                                var symbolMiss = new GeometryRead();
                                using var identity = Transform.Identity;
                                Walk(inner, identity, 0, triangles, ref solid, null, false, budget, symbols, document, detail, symbolMiss);
                                miss.Failed |= symbolMiss.Failed;
                                if (symbolMiss.Failed) miss.Reason = symbolMiss.Reason;
                                var value = triangles.ToArray();
                                // A failed symbol read is not cached: the next instance of it must report the failure too.
                                if (!symbolMiss.Failed && symbols.Entries.TryAdd(key, (value, solid)))
                                    symbols.TriangleCount += value.Length;
                                Place(value, toHost, prim, outp, reverseWinding ^ local.HasReflection);
                                sawSolid |= solid;
                            }
                        }
                    }
                    break;
                }
            }
        }
    }

    private static void Place(Tri[] triangles, Transform transform, int prim, List<Tri> sink, bool reverse) {
        if (transform.IsIdentity) {
            foreach (var t in triangles) sink.Add(new Tri {
                A = t.A, B = reverse ? t.C : t.B, C = reverse ? t.B : t.C, Prim = prim
            });
            return;
        }
        var o = transform.Origin;
        var bx = transform.BasisX;
        var by = transform.BasisY;
        var bz = transform.BasisZ;
        double ox = o.X, oy = o.Y, oz = o.Z;
        double xx = bx.X, xy = bx.Y, xz = bx.Z;
        double yx = by.X, yy = by.Y, yz = by.Z;
        double zx = bz.X, zy = bz.Y, zz = bz.Z;
        foreach (var t in triangles) {
            var a = TransformPoint(t.A);
            var b = TransformPoint(reverse ? t.C : t.B);
            var c = TransformPoint(reverse ? t.B : t.C);
            sink.Add(new Tri { A = a, B = b, C = c, Prim = prim });
        }

        Vector3 TransformPoint(Vector3 p) => new(
            (float)(ox + (p.X * xx) + (p.Y * yx) + (p.Z * zx)),
            (float)(oy + (p.X * xy) + (p.Y * yy) + (p.Z * zy)),
            (float)(oz + (p.X * xz) + (p.Y * yz) + (p.Z * zz)));
    }

    private static Aabb? ElementBounds(Element element, Transform xf) {
        try {
            using var bounds = element.get_BoundingBox(null);
            return bounds?.ToHostAabb(xf);
        } catch { return null; }
    }

    private static Aabb TriangleBounds(List<Tri> triangles, int start) {
        var box = Aabb.Empty;
        for (var i = start; i < triangles.Count; i++)
            box = box.Include(triangles[i].A).Include(triangles[i].B).Include(triangles[i].C);
        return box;
    }

    private static bool Overlaps(Solid solid, Transform transform, Aabb region) {
        try {
            using var bounds = solid.GetBoundingBox();
            return bounds.ToHostAabb(transform).AtMeshPrecision().Overlaps(region);
        } catch {
            // Missing native bounds must retain the geometry, never erase context.
            return true;
        }
    }

    private static void Emit(Mesh m, Transform xf, int prim, List<Tri> outp, bool reverseWinding, SceneBudget? budget) {
        // Revit vertices are shared by triangles. Cross the native XYZ boundary once per vertex.
        var numTriangles = m.NumTriangles;
        budget?.Mesh(numTriangles, outp.Count);
        budget?.Native();
        var rawVertices = m.Vertices;
        var vertices = new Vector3[rawVertices.Count];
        for (var i = 0; i < vertices.Length; i++) vertices[i] = P(xf, rawVertices[i]);
        budget?.AfterNative();
        var i1 = reverseWinding ? 2 : 1;
        var i2 = reverseWinding ? 1 : 2;
        for (var i = 0; i < numTriangles; i++) {
            var t = m.get_Triangle(i);
            var tri = new Tri {
                A = vertices[t.get_Index(0)],
                B = vertices[t.get_Index(i1)],
                C = vertices[t.get_Index(i2)],
                Prim = prim,
            };
            if (!tri.IsDegenerate) outp.Add(tri);
        }
    }

    private static Vector3 P(Transform xf, XYZ v) {
        var p = xf.IsIdentity ? v : xf.OfPoint(v);
        return new Vector3((float)p.X, (float)p.Y, (float)p.Z);
    }
}
