namespace Pe.Revit.Space;

internal sealed partial class Partition {
    /// <summary>
    ///     The one context query of this source instance, split in two so planning precedes acquisition:
    ///     <see cref="Plan" /> finds the ids whose bounds meet any reach box and counts them without loading anything,
    ///     then queries the exclusion classes over those ids alone (id-seeded collectors, no reach term);
    ///     <see cref="Load" /> iterates what survives, and iterating loads (≈14 KB per element in the Chadds IFC link).
    ///     The reach query is the time cost: it scales with outlines × elements tested (501 outlines over Chadds' host took
    ///     19.5 s), so outlines merge and their extent filters first. One reach query per source.
    /// </summary>
    /// <param name="reach">Host-frame boxes, each as its 8 corners; mapped into this instance's frame here.</param>
    /// <param name="bound">Host-frame box every reach box is clamped to, as 8 corners: nothing within reach lies outside it.</param>
    /// <param name="obstacles">A verb's read: skip only the classes Ingest draws no triangle for, and keep
    ///     insulation, CAD, planting and site, which a sweep or probe can hit.</param>
    internal ReachPlan Plan(IReadOnlyList<XYZ[]> reach, XYZ[] bound, bool obstacles = false) {
        var clock = System.Diagnostics.Stopwatch.StartNew();
        if (reach.Count == 0) return ReachPlan.Empty(this);
        using var inverse = this.Transform.Inverse;
        var limit = Bounds(bound, inverse);
        var maxSubBoxes = reach.Count <= 1 ? 8 : reach.Count <= 4 ? 4 : reach.Count <= 8 ? 2 : 1;
        var rawLocal = new List<Aabb>(reach.Count);
        var rotated = maxSubBoxes > 1 && !IsAxisAligned(inverse);
        foreach (var corners in reach) {
            if (rotated && corners.Length == 8) {
                var mapped = new (double X, double Y, double Z)[8];
                for (var i = 0; i < 8; i++) {
                    var p = inverse.OfPoint(corners[i]);
                    mapped[i] = (p.X, p.Y, p.Z);
                }
                foreach (var sub in TightenRotatedParallelepiped(mapped, maxSubBoxes)) AddClamped(sub);
            } else AddClamped(Bounds(corners, inverse));
        }

        void AddClamped(Aabb box) {
            if (!box.Overlaps(limit)) return;
            rawLocal.Add(new Aabb(Math.Max(box.MinX, limit.MinX), Math.Max(box.MinY, limit.MinY), Math.Max(box.MinZ, limit.MinZ),
                Math.Min(box.MaxX, limit.MaxX), Math.Min(box.MaxY, limit.MaxY), Math.Min(box.MaxZ, limit.MaxZ)));
        }

        var local = Merge(rawLocal);
        if (local.Count == 0) return ReachPlan.Empty(this);
        var boxes = new List<ElementFilter>(local.Count);
        ElementFilter? near = null;
        HashSet<ElementId> inside;
        double queried;
        try {
            foreach (var box in local) boxes.Add(Intersecting(box));
            // The extent of every reach box goes first, so the OR tests only elements already inside it.
            using var extent = Intersecting(local.Aggregate(AabbRevit.Union));
            near = boxes.Count == 1 ? boxes[0] : new LogicalOrFilter(boxes);
            using (var collector = new FilteredElementCollector(this.Doc).WhereElementIsNotElementType().WherePasses(extent).WherePasses(near))
                inside = [.. collector.ToElementIds()];
            queried = clock.Elapsed.TotalMilliseconds;
        } finally {
            if (boxes.Count > 1) near?.Dispose();
            foreach (var box in boxes) box.Dispose();
        }
        var excluded = new Dictionary<string, int>(StringComparer.Ordinal);
        var keep = new HashSet<ElementId>(inside);
        // Exclusions are queried over the reach ids only (id-seeded collectors), never the whole document: one pass
        // with every class, then each class counted over just what that pass excluded (3 of 32,715 in Chadds' IFC link).
        if (inside.Count > 0) {
            ICollection<ElementId> any;
            using (var collector = new FilteredElementCollector(this.Doc, inside).WherePasses(obstacles ? AnyTriangleless : AnyExclusion))
                any = collector.ToElementIds();
            keep.ExceptWith(any);
            foreach (var (name, match) in any.Count == 0 ? [] : obstacles ? Triangleless : Exclusions) {
                using var collector = new FilteredElementCollector(this.Doc, any).WherePasses(match);
                var hits = collector.GetElementCount();
                if (hits > 0) excluded[name] = hits;
            }
            if (keep.Count > 0) ExcludeSecondaryDesignOptions(this.Doc, keep, excluded);
        }
        var classified = clock.Elapsed.TotalMilliseconds;
        return new ReachPlan(this, inside.Count, keep, excluded, queried, classified - queried);
    }

    private static void ExcludeSecondaryDesignOptions(Document doc, HashSet<ElementId> keep, Dictionary<string, int> excluded) {
        List<ElementId> secondary;
        using (var optCollector = new FilteredElementCollector(doc)) {
            secondary = optCollector.OfClass(typeof(DesignOption)).Cast<DesignOption>()
                .Where(opt => !opt.IsPrimary).Select(opt => opt.Id).ToList();
        }
        if (secondary.Count == 0) return;
        var filters = new List<ElementFilter>(secondary.Count);
        ElementFilter? filter = null;
        try {
            foreach (var id in secondary) filters.Add(new ElementDesignOptionFilter(id));
            filter = filters.Count == 1 ? filters[0] : new LogicalOrFilter(filters);
            using var collector = new FilteredElementCollector(doc, keep).WherePasses(filter);
            var dropped = collector.ToElementIds();
            if (dropped.Count > 0) {
                keep.ExceptWith(dropped);
                excluded["secondary-design-option"] = dropped.Count;
            }
        } finally {
            if (filters.Count > 1) filter?.Dispose();
            foreach (var item in filters) item.Dispose();
        }
    }

    private static bool IsAxisAligned(Transform transform) {
        static bool Aligned(XYZ v) => Math.Max(Math.Abs(v.X), Math.Max(Math.Abs(v.Y), Math.Abs(v.Z))) >= 1.0 - 1e-6;
        return transform.IsIdentity || (Aligned(transform.BasisX) && Aligned(transform.BasisY) && Aligned(transform.BasisZ));
    }

    /// <summary>
    ///     Conservatively subdivides a rotated parallelepiped (given by its 8 lex-ordered corners in the link frame)
    ///     into tighter link-frame AABBs when its single AABB inflates volume by more than 35% (e.g., 45°-rotated links).
    ///     Every point of the original parallelepiped is guaranteed to lie inside at least one returned box.
    /// </summary>
    internal static List<Aabb> TightenRotatedParallelepiped((double X, double Y, double Z)[] corners, int maxBoxes) {
        var full = BoxOf(corners);
        if (maxBoxes <= 1 || corners.Length != 8) return [full];

        var c0 = corners[0];
        var e1 = Sub(corners[1], c0);
        var e2 = Sub(corners[2], c0);
        var e3 = Sub(corners[4], c0);
        // Confirm the 8 corners form the expected 3-bit parallelepiped grid before subdividing.
        var scale = Math.Max(1.0, Math.Max(Math.Abs(full.MaxX - full.MinX), Math.Max(Math.Abs(full.MaxY - full.MinY), Math.Abs(full.MaxZ - full.MinZ))));
        var tol = scale * 1e-5;
        for (var i = 0; i < 8; i++) {
            var u = (i & 1) != 0 ? 1.0 : 0.0;
            var v = (i & 2) != 0 ? 1.0 : 0.0;
            var w = (i & 4) != 0 ? 1.0 : 0.0;
            var px = c0.X + (u * e1.X) + (v * e2.X) + (w * e3.X);
            var py = c0.Y + (u * e1.Y) + (v * e2.Y) + (w * e3.Y);
            var pz = c0.Z + (u * e1.Z) + (v * e2.Z) + (w * e3.Z);
            if (Math.Abs(px - corners[i].X) > tol || Math.Abs(py - corners[i].Y) > tol || Math.Abs(pz - corners[i].Z) > tol)
                return [full];
        }

        var aabbVol = (full.MaxX - full.MinX) * (full.MaxY - full.MinY) * (full.MaxZ - full.MinZ);
        var obbVol = Math.Abs(Dot(e1, Cross(e2, e3)));
        if (obbVol <= 1e-9 || aabbVol <= obbVol * 1.35) return [full];

        static double OffAxisExcess((double X, double Y, double Z) e) {
            double ax = Math.Abs(e.X), ay = Math.Abs(e.Y), az = Math.Abs(e.Z);
            return (ax + ay + az) - Math.Max(ax, Math.Max(ay, az));
        }

        int n1 = 1, n2 = 1, n3 = 1;
        while (n1 * n2 * n3 * 2 <= maxBoxes) {
            var x1 = OffAxisExcess(e1) / n1;
            var x2 = OffAxisExcess(e2) / n2;
            var x3 = OffAxisExcess(e3) / n3;
            var best = Math.Max(x1, Math.Max(x2, x3));
            if (best <= 1e-6) break;
            if (x1 >= x2 && x1 >= x3) n1 *= 2;
            else if (x2 >= x3) n2 *= 2;
            else n3 *= 2;
        }
        if (n1 * n2 * n3 == 1) return [full];

        var s1 = Scale(e1, 1.0 / n1);
        var s2 = Scale(e2, 1.0 / n2);
        var s3 = Scale(e3, 1.0 / n3);
        var result = new List<Aabb>(n1 * n2 * n3);
        // Half-extents of one cell's AABB depend only on s1, s2, s3.
        var ex = (Math.Abs(s1.X) + Math.Abs(s2.X) + Math.Abs(s3.X)) * 0.5;
        var ey = (Math.Abs(s1.Y) + Math.Abs(s2.Y) + Math.Abs(s3.Y)) * 0.5;
        var ez = (Math.Abs(s1.Z) + Math.Abs(s2.Z) + Math.Abs(s3.Z)) * 0.5;
        for (var i1 = 0; i1 < n1; i1++) {
            var f1 = i1 + 0.5;
            for (var i2 = 0; i2 < n2; i2++) {
                var f2 = i2 + 0.5;
                for (var i3 = 0; i3 < n3; i3++) {
                    var f3 = i3 + 0.5;
                    var cx = c0.X + (f1 * s1.X) + (f2 * s2.X) + (f3 * s3.X);
                    var cy = c0.Y + (f1 * s1.Y) + (f2 * s2.Y) + (f3 * s3.Y);
                    var cz = c0.Z + (f1 * s1.Z) + (f2 * s2.Z) + (f3 * s3.Z);
                    result.Add(new Aabb(cx - ex, cy - ey, cz - ez, cx + ex, cy + ey, cz + ez));
                }
            }
        }
        return result;

        static Aabb BoxOf((double X, double Y, double Z)[] pts) {
            double minX = double.MaxValue, minY = double.MaxValue, minZ = double.MaxValue;
            double maxX = double.MinValue, maxY = double.MinValue, maxZ = double.MinValue;
            foreach (var p in pts) {
                if (p.X < minX) minX = p.X; if (p.X > maxX) maxX = p.X;
                if (p.Y < minY) minY = p.Y; if (p.Y > maxY) maxY = p.Y;
                if (p.Z < minZ) minZ = p.Z; if (p.Z > maxZ) maxZ = p.Z;
            }
            return new Aabb(minX, minY, minZ, maxX, maxY, maxZ);
        }
        static (double X, double Y, double Z) Sub((double X, double Y, double Z) a, (double X, double Y, double Z) b) => (a.X - b.X, a.Y - b.Y, a.Z - b.Z);
        static (double X, double Y, double Z) Scale((double X, double Y, double Z) a, double s) => (a.X * s, a.Y * s, a.Z * s);
        static (double X, double Y, double Z) Cross((double X, double Y, double Z) a, (double X, double Y, double Z) b) =>
            ((a.Y * b.Z) - (a.Z * b.Y), (a.Z * b.X) - (a.X * b.Z), (a.X * b.Y) - (a.Y * b.X));
        static double Dot((double X, double Y, double Z) a, (double X, double Y, double Z) b) => (a.X * b.X) + (a.Y * b.Y) + (a.Z * b.Z);
    }

    internal ReachPlan WithImports(ReachPlan plan, Aabb scope) {
        using var imports = new FilteredElementCollector(this.Doc).OfClass(typeof(ImportInstance));
        var keep = new HashSet<ElementId>(plan.Keep);
        foreach (var element in imports)
            if (Ingest.Allowed(element) && this.SceneBounds(element) is { Host: var b } && b.MinZ <= scope.MaxZ
                && b.MinX <= scope.MaxX && b.MaxX >= scope.MinX && b.MinY <= scope.MaxY && b.MaxY >= scope.MinY)
                keep.Add(element.Id);
        return plan with { Keep = keep, Counted = Math.Max(plan.Counted, keep.Count) };
    }

    /// <summary>
    ///     Classes that pass `CategoryType.Model` but are not context, excluded before iteration in every
    ///     source, each counted per read so every model proves what it matched (READING-REVIT, what passes as
    ///     geometry but is not): MEP centre-line helpers
    ///     (class Element), view-owned elements, CAD (model-level CAD is
    ///     disclosed, not drawn, until kaitpw rules), and the link classes Cleremont found.
    /// </summary>
    private static readonly (string Name, ElementFilter Match)[] Exclusions = [
        OfCategories("centre-line", Enum.GetValues(typeof(BuiltInCategory)).Cast<BuiltInCategory>()
            .Where(c => c.ToString().EndsWith("CenterLine", StringComparison.Ordinal)).ToArray()),
        ("view-specific", new ElementOwnerViewFilter(ElementId.InvalidElementId, true)),
        OfClasses("cad", typeof(ImportInstance)),
        OfCategories("sketch", BuiltInCategory.OST_SketchLines, BuiltInCategory.OST_Lines,
            BuiltInCategory.OST_RailingRailPathExtensionLines, BuiltInCategory.OST_RailingRailPathLines),
        OfCategories("curtain-grid", BuiltInCategory.OST_CurtainGrids, BuiltInCategory.OST_CurtainGridsWall,
            BuiltInCategory.OST_CurtainGridsRoof, BuiltInCategory.OST_CurtainGridsSystem, BuiltInCategory.OST_CurtainGridsCurtaSystem),
        OfCategories("separation", BuiltInCategory.OST_RoomSeparationLines, BuiltInCategory.OST_MEPSpaceSeparationLines),
        OfClasses("origin", typeof(BasePoint), typeof(InternalOrigin)),
        OfCategories("beam-system", BuiltInCategory.OST_StructuralFramingSystem),
        OfCategories("planting", BuiltInCategory.OST_Planting, BuiltInCategory.OST_Entourage),
        OfCategories("site", BuiltInCategory.OST_Topography, BuiltInCategory.OST_Toposolid, BuiltInCategory.OST_Mass),
        // Ingest.Allowed refuses these after loading; refusing them here first spends no load (326 in one SA 19 link read).
        OfCategories("non-geometry", BuiltInCategory.OST_Cameras, BuiltInCategory.OST_Levels, BuiltInCategory.OST_Grids,
            BuiltInCategory.OST_CLines, BuiltInCategory.OST_ReferenceLines, BuiltInCategory.OST_VolumeOfInterest,
            BuiltInCategory.OST_SectionBox, BuiltInCategory.OST_Matchline, BuiltInCategory.OST_Rooms, BuiltInCategory.OST_MEPSpaces,
            BuiltInCategory.OST_Areas, BuiltInCategory.OST_Views, BuiltInCategory.OST_Schedules, BuiltInCategory.OST_Sheets,
            BuiltInCategory.OST_DuctSystem, BuiltInCategory.OST_PipingSystem, BuiltInCategory.OST_ElectricalCircuit,
            BuiltInCategory.OST_SwitchSystem),
    ];

    private static readonly ElementFilter AnyExclusion = new LogicalOrFilter(Exclusions.Select(e => e.Match).ToList());

    /// <summary>
    ///     The context classes that yield no triangle (lines, datums, views, rooms; `Ingest.Allowed` refuses
    ///     view-owned elements other than imports), so a verb's answer is the same without loading them.
    /// </summary>
    private static readonly (string Name, ElementFilter Match)[] Triangleless = [
        .. Exclusions.Where(e => e.Name is "centre-line" or "sketch" or "curtain-grid" or "separation" or "origin" or "non-geometry"),
        ("view-specific", new LogicalAndFilter(new ElementOwnerViewFilter(ElementId.InvalidElementId, true),
            new ElementClassFilter(typeof(ImportInstance), true))),
    ];

    private static readonly ElementFilter AnyTriangleless = new LogicalOrFilter(Triangleless.Select(e => e.Match).ToList());

    private static (string, ElementFilter) OfCategories(string name, params BuiltInCategory[] categories) =>
        (name, new ElementMulticategoryFilter(categories.Distinct().ToList()));

    private static (string, ElementFilter) OfClasses(string name, params Type[] types) => (name, types.Length == 1
        ? new ElementClassFilter(types[0]) : new LogicalOrFilter(types.Select(t => (ElementFilter)new ElementClassFilter(t)).ToList()));

    private static Aabb Bounds(XYZ[] corners, Transform inverse) {
        var box = Aabb.Empty;
        var identity = inverse.IsIdentity;
        foreach (var corner in corners) {
            var p = identity ? corner : inverse.OfPoint(corner);
            double x = p.X, y = p.Y, z = p.Z;
            box = new Aabb(Math.Min(box.MinX, x), Math.Min(box.MinY, y), Math.Min(box.MinZ, z),
                Math.Max(box.MaxX, x), Math.Max(box.MaxY, y), Math.Max(box.MaxZ, z));
        }
        return box;
    }

    private static double Volume(Aabb b) => (b.MaxX - b.MinX) * (b.MaxY - b.MinY) * (b.MaxZ - b.MinZ);

    /// <summary>
    ///     Fewer outlines for the one reach query: two boxes merge when their union covers no more volume than the two
    ///     together. A merge only ever grows coverage, so nothing reach admitted is lost; the query's cost follows the
    ///     outline count (501 outlines over Chadds' host took 19.5 s). Neighbouring members' reach boxes overlap, so a
    ///     system collapses to a few boxes per straight stretch.
    ///     ponytail: O(n²) passes until stable; n is one system's members.
    /// </summary>
    internal static List<Aabb> Merge(List<Aabb> boxes) {
        for (var merged = true; merged;) {
            merged = false;
            for (var i = 0; i < boxes.Count; i++)
            for (var j = boxes.Count - 1; j > i; j--) {
                var union = boxes[i].Union(boxes[j]);
                if (Volume(union) > Volume(boxes[i]) + Volume(boxes[j])) continue;
                boxes[i] = union; boxes.RemoveAt(j); merged = true;
            }
        }
        return boxes;
    }

    private static BoundingBoxIntersectsFilter Intersecting(Aabb box) {
        using var outline = new Outline(new XYZ(box.MinX, box.MinY, box.MinZ), new XYZ(box.MaxX, box.MaxY, box.MaxZ));
        // One float ulp covers ingest rounding at the boundary; it only broadens the candidate gate.
        var magnitude = Math.Max(Math.Max(Math.Abs(box.MinX), Math.Abs(box.MaxX)),
            Math.Max(Math.Max(Math.Abs(box.MinY), Math.Abs(box.MaxY)),
                Math.Max(Math.Abs(box.MinZ), Math.Abs(box.MaxZ))));
        return new BoundingBoxIntersectsFilter(outline, Math.Max(1, magnitude) * Math.Pow(2, -23));
    }
}

/// <summary>What one source's reach query found, before anything is loaded: the ids a read would walk.</summary>
/// <param name="Counted">Ids inside reach before any exclusion.</param>
/// <param name="Keep">Ids that survive every exclusion class: the elements a read would load.</param>
internal sealed record ReachPlan(Partition Source, int Counted, IReadOnlyCollection<ElementId> Keep, IReadOnlyDictionary<string, int> Excluded,
    double QueryMilliseconds, double ExcludeMilliseconds) {
    public static ReachPlan Empty(Partition source) => new(source, 0, [], new Dictionary<string, int>(), 0, 0);
}
