using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;
using SpacePlacement = Pe.Shared.RevitData.Space.Placement;

namespace Pe.Revit.Placement;

// Unified obstacle index backed by Pe.Revit.Space (World + lazy BVH + exact triangle Slice/Sweep).
// Sees host elements and EVERY loaded RevitLink and IfcLink (ceilings, floors, roofs, rotated framing,
// IFC proxies, MEP) with zero link-name substring heuristics.
internal sealed class ObstacleBox
{
    public double X0, Y0, Z0, X1, Y1, Z1;
    public string Group = "";   // mep | walls | structure | equipment | terminals | keepout | trunk
    public string Label = "";
    public long Id;

    public bool OverlapsZ(double z0, double z1, double pad) => Z0 - pad < z1 && Z1 + pad > z0;
    public bool ContainsXY(double x, double y, double pad) => x > X0 - pad && x < X1 + pad && y > Y0 - pad && y < Y1 + pad;

    public double DistXY(double x0, double y0, double x1, double y1)
    {
        double dx = Math.Max(Math.Max(X0 - x1, x0 - X1), 0);
        double dy = Math.Max(Math.Max(Y0 - y1, y0 - Y1), 0);
        return Math.Sqrt(dx * dx + dy * dy);
    }
}

internal sealed class ObstacleIndex
{
    public List<ObstacleBox> Boxes = new List<ObstacleBox>();
    public string Summary = "";

    private readonly World? _world;
    private readonly Filter? _baseFilter;
    private readonly Aabb _worldScope;
    private readonly Dictionary<(long? LinkInstanceId, long ElementId), ObstacleBox> _rowLookup = new();

    public bool Covers(double x0, double y0, double x1, double y1, double z0, double z1) =>
        _world is not null
        && _worldScope.MinX <= x0 && _worldScope.MaxX >= x1
        && _worldScope.MinY <= y0 && _worldScope.MaxY >= y1
        && _worldScope.MinZ <= z0 && _worldScope.MaxZ >= z1;

    public ObstacleIndex() { }

    private ObstacleIndex(World world, Filter baseFilter, Aabb worldScope)
    {
        _world = world;
        _baseFilter = baseFilter;
        _worldScope = worldScope;
    }

    // Region + z-window clipped build over Pe.Revit.Space. Marker-tagged (mine) elements are always excluded.
    public static ObstacleIndex Build(Document doc, double x0, double y0, double x1, double y1, double zLo, double zHi)
    {
        var minX = Math.Min(x0, x1);
        var maxX = Math.Max(x0, x1);
        var minY = Math.Min(y0, y1);
        var maxY = Math.Max(y0, y1);
        var minZ = Math.Min(zLo, zHi);
        var maxZ = Math.Max(zLo, zHi);

        // Pad the prepared SpaceWorld slightly so 12-in clearance sweeps and cell-inflated occupancy stay in scope.
        const double ScopePadFt = 2.0;
        var queryBox = new Aabb(minX, minY, minZ, maxX, maxY, maxZ);
        var worldScope = queryBox.Expand(ScopePadFt);
        var world = SpaceWorld.Prepare(doc, worldScope);

        var mine = TK.MarkerElements(doc);
        var hostPlacement = new SpacePlacement(world.HostDocumentKey, null);
        IReadOnlyList<SubjectExclusion>? exclusions = mine.Count == 0
            ? null
            : mine.Select(e => new SubjectExclusion(world.HostDocumentKey, hostPlacement, e.UniqueId)).ToArray();
        var baseFilter = new Filter(Exclusions: exclusions);

        var ix = new ObstacleIndex(world, baseFilter, worldScope);
        var rows = SpaceView.Rows(world, baseFilter, queryBox);
        var linkIdsBySource = new Dictionary<int, long?>();
        var sliceNeeded = new HashSet<(long? LinkInstanceId, long ElementId)>();

        for (var i = 0; i < rows.ElementId.Length; i++)
        {
            var src = rows.Source[i];
            if (!linkIdsBySource.TryGetValue(src, out var linkInstanceId))
            {
                linkInstanceId = world.LinkInstanceIdOf(src);
                linkIdsBySource[src] = linkInstanceId;
            }
            var cat = rows.Categories[rows.Category[i]];
            var group = ClassifyCategory(cat);
            var id = rows.ElementId[i];
            var bOff = i * 6;
            double bx0 = rows.Box[bOff], by0 = rows.Box[bOff + 1], bz0 = rows.Box[bOff + 2];
            double bx1 = rows.Box[bOff + 3], by1 = rows.Box[bOff + 4], bz1 = rows.Box[bOff + 5];
            var label = linkInstanceId is null ? cat : $"link:{cat}";

            var box = new ObstacleBox
            {
                X0 = bx0, Y0 = by0, Z0 = bz0,
                X1 = bx1, Y1 = by1, Z1 = bz1,
                Group = group,
                Label = label,
                Id = id,
            };

            // Large diagonal walls/beams/IFC meshes have fat AABBs: decompose via Space.Verbs.Slice for Box-only consumers (e.g. branch copy).
            if ((bx1 - bx0) > 3.0 && (by1 - by0) > 3.0 && (group == "walls" || group == "structure"))
            {
                sliceNeeded.Add((linkInstanceId, id));
            }
            else
            {
                ix.Boxes.Add(box);
            }

            ix._rowLookup[(linkInstanceId, id)] = box;
        }

        if (sliceNeeded.Count > 0)
        {
            var slice = Verbs.Slice(world, minZ, maxZ, baseFilter, queryBox);
            var emitted = new HashSet<(long? LinkId, long ElementId)>();
            foreach (var el in slice.Elements)
            {
                var group = ClassifyCategory(el.Handle.Category);
                if (group != "walls" && group != "structure") continue;
                var isLink = el.Handle.LinkInstanceId.HasValue;
                var label = isLink ? $"link:{el.Handle.Category}" : el.Handle.Category;
                // Keep exact Z-band from the slice element's row bounds if available, else the query band.
                double oz0 = minZ, oz1 = maxZ;
                if (TryLookupRowBox(ix, el.Handle, out var rowBox))
                {
                    oz0 = rowBox.Z0;
                    oz1 = rowBox.Z1;
                }
                else if (el.Pieces.Count == 0) continue;

                // Only decompose elements that had fat AABBs (or were skipped above).
                if (TryLookupRowBox(ix, el.Handle, out var rb) && !((rb.X1 - rb.X0) > 3.0 && (rb.Y1 - rb.Y0) > 3.0))
                    continue;

                emitted.Add((el.Handle.LinkInstanceId, el.Handle.ElementId));
                foreach (var piece in el.Pieces)
                {
                    PieceBounds(piece, out var px0, out var py0, out var px1, out var py1);
                    if (px1 < minX || px0 > maxX || py1 < minY || py0 > maxY) continue;
                    ix.Boxes.Add(new ObstacleBox
                    {
                        X0 = px0, Y0 = py0, Z0 = oz0,
                        X1 = px1, Y1 = py1, Z1 = oz1,
                        Group = group,
                        Label = label,
                        Id = el.Handle.ElementId,
                    });
                }
            }

            // If any large element had no triangle inside the exact z-slice (only barely overlapped), keep its row box.
            foreach (var (key, box) in ix._rowLookup)
            {
                if (!((box.X1 - box.X0) > 3.0 && (box.Y1 - box.Y0) > 3.0)) continue;
                if (box.Group != "walls" && box.Group != "structure") continue;
                if (!emitted.Contains(key))
                    ix.Boxes.Add(box);
            }
        }

        var byGroup = ix.Boxes.GroupBy(b => b.Group).OrderBy(g => g.Key)
            .Select(g => $"{g.Key} {g.Count()}");
        var srcSummary = rows.Evidence.Summary.Sources;
        var unreadNote = (srcSummary.Unloaded + srcSummary.Unavailable) > 0
            ? $" [WARN: {srcSummary.Unloaded} unloaded, {srcSummary.Unavailable} unavailable links]"
            : "";
        ix.Summary = $"{ix.Boxes.Count} space-obstacles across {srcSummary.Loaded} source(s) in band [{minZ:F1},{maxZ:F1}] ({string.Join(", ", byGroup)}){unreadNote}";
        return ix;
    }

    public void AddKeepOut(double x0, double y0, double x1, double y1, double zLo, double zHi, string name)
    {
        Boxes.Add(new ObstacleBox
        {
            X0 = Math.Min(x0, x1), Y0 = Math.Min(y0, y1), Z0 = zLo,
            X1 = Math.Max(x0, x1), Y1 = Math.Max(y0, y1), Z1 = zHi,
            Group = "keepout", Label = name, Id = 0,
        });
    }

    // Occupancy grid for A*: 0 free, 1 near-obstacle (soft cost), 2 blocked.
    // Cell centers at (ox + i*cell, oy + j*cell). Obstacles inflated by halfXY + clearance.
    public byte[,] Occupancy(double ox, double oy, int nx, int ny, double cell,
        double halfXY, double z0, double z1, double clearance, Func<string, bool> avoid)
    {
        var g = new byte[nx, ny];
        var hardPad = halfXY + clearance;
        var softPad = hardPad + cell;

        if (_world is not null)
        {
            // Exact triangle-clipped 2D slice over Pe.Revit.Space (eliminates diagonal-wall and rotated-beam AABB poisoning).
            var sliceZ0 = Math.Max(_worldScope.MinZ, Math.Min(z0, z1) - clearance);
            var sliceZ1 = Math.Min(_worldScope.MaxZ, Math.Max(z0, z1) + clearance);
            var clipX0 = Math.Max(_worldScope.MinX, ox - softPad);
            var clipY0 = Math.Max(_worldScope.MinY, oy - softPad);
            var clipX1 = Math.Min(_worldScope.MaxX, ox + ((nx - 1) * cell) + softPad);
            var clipY1 = Math.Min(_worldScope.MaxY, oy + ((ny - 1) * cell) + softPad);

            if (sliceZ0 <= sliceZ1 && clipX0 <= clipX1 && clipY0 <= clipY1)
            {
                var slice = Verbs.Slice(_world, sliceZ0, sliceZ1, _baseFilter, new Aabb(clipX0, clipY0, sliceZ0, clipX1, clipY1, sliceZ1));
                foreach (var el in slice.Elements)
                {
                    var group = ClassifyCategory(el.Handle.Category);
                    if (!avoid(group)) continue;
                    foreach (var piece in el.Pieces)
                    {
                        MarkConvexPolygon(g, piece, ox, oy, nx, ny, cell, softPad, 1);
                        MarkConvexPolygon(g, piece, ox, oy, nx, ny, cell, hardPad, 2);
                    }
                }
            }

            // Still apply synthetic keepout and trunk boxes that are not Revit elements in SpaceWorld.
            foreach (var b in Boxes)
            {
                if (b.Group != "keepout" && !(b.Group == "trunk" && avoid(b.Group))) continue;
                if (!b.OverlapsZ(z0, z1, clearance)) continue;
                Mark(g, b, ox, oy, nx, ny, cell, softPad, 1);
                Mark(g, b, ox, oy, nx, ny, cell, hardPad, 2);
            }
            return g;
        }

        // Fallback for copied Box-only indices (e.g., Engine branch index): Boxes already carry Space-decomposed geometry.
        foreach (var b in Boxes)
        {
            if (!avoid(b.Group) && b.Group != "keepout") continue;
            if (!b.OverlapsZ(z0, z1, clearance)) continue;
            Mark(g, b, ox, oy, nx, ny, cell, softPad, 1);
        }
        foreach (var b in Boxes)
        {
            if (!avoid(b.Group) && b.Group != "keepout") continue;
            if (!b.OverlapsZ(z0, z1, clearance)) continue;
            Mark(g, b, ox, oy, nx, ny, cell, hardPad, 2);
        }
        return g;
    }

    // Boxes (from avoided groups) covering a point at a z-range — used to NAME blockers.
    public List<ObstacleBox> At(double x, double y, double z0, double z1, double padXY, double clearZ, Func<string, bool> avoid)
    {
        if (_world is not null)
        {
            var hits = SweepBoxes(x - padXY, y - padXY, z0 - clearZ, x + padXY, y + padXY, z1 + clearZ, clearanceFt: 0.0, maxWitnesses: int.MaxValue);
            if (hits is not null)
            {
                var result = hits.Where(b => avoid(b.Group)).ToList();
                result.AddRange(Boxes.Where(b => (b.Group == "keepout" || (b.Group == "trunk" && avoid(b.Group)))
                    && b.OverlapsZ(z0, z1, clearZ) && b.ContainsXY(x, y, padXY)));
                return result;
            }
        }
        return Boxes.Where(b => (avoid(b.Group) || b.Group == "keepout") && b.OverlapsZ(z0, z1, clearZ) && b.ContainsXY(x, y, padXY)).ToList();
    }

    // Hard hits (zero clearance) of an axis-aligned box vs Pe.Revit.Space exact BVH + manual keepouts.
    public List<ObstacleBox> HardHits(double sx0, double sy0, double sz0, double sx1, double sy1, double sz1)
    {
        if (_world is not null)
        {
            var hits = SweepBoxes(sx0, sy0, sz0, sx1, sy1, sz1, clearanceFt: 0.0, maxWitnesses: int.MaxValue);
            if (hits is not null)
            {
                hits.AddRange(Boxes.Where(b => (b.Group == "keepout" || b.Group == "trunk")
                    && b.X0 < sx1 && b.X1 > sx0 && b.Y0 < sy1 && b.Y1 > sy0 && b.Z0 < sz1 && b.Z1 > sz0));
                return hits;
            }
        }
        return Boxes.Where(b => b.X0 < sx1 && b.X1 > sx0 && b.Y0 < sy1 && b.Y1 > sy0 && b.Z0 < sz1 && b.Z1 > sz0).ToList();
    }

    // Min clearance from a segment box to any obstacle, capped at 12 in.
    // Propagates UNKNOWN verdicts from Verbs.Sweep so uncertified clearance is never reported as CLEAR.
    public (double ClearanceIn, string Label, bool Unknown, string? UnknownReason) MinClearIn(
        double sx0, double sy0, double sz0, double sx1, double sy1, double sz1)
    {
        double best = 1.0;
        string label = "";
        bool unknown = false;
        string? unknownReason = null;

        if (_world is not null && TryBuildSegmentSweep(sx0, sy0, sz0, sx1, sy1, sz1, 1.0, out var poly, out var w, out var h))
        {
            var answer = Verbs.Sweep(_world, poly, w, h, 1.0, _baseFilter, maxWitnesses: 4);
            var seg = answer.Segments[0];
            if (seg.Verdict == "HIT")
            {
                best = 0.0;
                label = seg.Nearest is { } nh ? FormatHandle(nh, seg.ClosestPoint) : "hit";
            }
            else if (seg.Verdict == "NEAR")
            {
                if (seg.MinGapFt is { } gap && gap < best)
                {
                    best = Math.Max(0.0, gap);
                    label = seg.Nearest is { } nh ? FormatHandle(nh, seg.ClosestPoint) : "near";
                }
                if (seg.MinClearanceFt is null && seg.ClearanceReason is not null and not "within-clearance")
                {
                    unknown = true;
                    unknownReason = seg.ClearanceReason;
                }
            }
            else if (seg.Verdict == "UNKNOWN")
            {
                unknown = true;
                unknownReason = seg.ClearanceReason ?? "unknown";
            }

            foreach (var b in Boxes)
            {
                if (b.Group != "keepout" && b.Group != "trunk") continue;
                if (!b.OverlapsZ(sz0, sz1, 0)) continue;
                var d = b.DistXY(sx0, sy0, sx1, sy1);
                if (d < best) { best = d; label = $"{b.Group} {b.Label} {b.Id} @({(b.X0 + b.X1) / 2:F1},{(b.Y0 + b.Y1) / 2:F1})"; }
            }
            return (best * 12.0, label, unknown, unknownReason);
        }

        foreach (var b in Boxes)
        {
            if (!b.OverlapsZ(sz0, sz1, 0)) continue;
            var d = b.DistXY(sx0, sy0, sx1, sy1);
            if (d < best) { best = d; label = $"{b.Group} {b.Label} {b.Id} @({(b.X0 + b.X1) / 2:F1},{(b.Y0 + b.Y1) / 2:F1})"; }
        }
        return (best * 12.0, label, false, null);
    }

    private List<ObstacleBox>? SweepBoxes(double sx0, double sy0, double sz0, double sx1, double sy1, double sz1, double clearanceFt, int maxWitnesses)
    {
        if (_world is null || !TryBuildSegmentSweep(sx0, sy0, sz0, sx1, sy1, sz1, clearanceFt, out var poly, out var w, out var h))
            return null;

        var answer = Verbs.Sweep(_world, poly, w, h, clearanceFt, _baseFilter, maxWitnesses);
        var seg = answer.Segments[0];
        var result = new List<ObstacleBox>();
        if (seg.Witnesses is null || seg.Witnesses.Count == 0) return result;

        foreach (var wit in seg.Witnesses)
        {
            if (clearanceFt <= 0 && wit.Relation != "HIT" && wit.Relation != "INSIDE") continue;
            var group = ClassifyCategory(wit.Category);
            var isLink = wit.Handle.LinkInstanceId.HasValue;
            var label = isLink ? $"link:{wit.Category}" : wit.Category;
            double ox0 = wit.ClosestPoint[0] - 0.25, ox1 = wit.ClosestPoint[0] + 0.25;
            double oy0 = wit.ClosestPoint[1] - 0.25, oy1 = wit.ClosestPoint[1] + 0.25;
            if (TryLookupRowBox(this, wit.Handle, out var rowBox))
            {
                ox0 = rowBox.X0; ox1 = rowBox.X1;
                oy0 = rowBox.Y0; oy1 = rowBox.Y1;
            }
            result.Add(new ObstacleBox
            {
                X0 = ox0, Y0 = oy0, Z0 = wit.ZSpanFt[0],
                X1 = ox1, Y1 = oy1, Z1 = wit.ZSpanFt[1],
                Group = group,
                Label = label,
                Id = wit.Handle.ElementId,
            });
        }
        return result;
    }

    private bool TryBuildSegmentSweep(
        double sx0, double sy0, double sz0, double sx1, double sy1, double sz1, double clearanceFt,
        out List<XYZ> polyline, out double widthFt, out double heightFt
    )
    {
        var minX = Math.Min(sx0, sx1); var maxX = Math.Max(sx0, sx1);
        var minY = Math.Min(sy0, sy1); var maxY = Math.Max(sy0, sy1);
        var minZ = Math.Min(sz0, sz1); var maxZ = Math.Max(sz0, sz1);
        var dx = Math.Max(1e-3, maxX - minX);
        var dy = Math.Max(1e-3, maxY - minY);
        var dz = Math.Max(1e-3, maxZ - minZ);
        var cx = (minX + maxX) * 0.5;
        var cy = (minY + maxY) * 0.5;
        var cz = (minZ + maxZ) * 0.5;

        // Sweep along X so Obb.FromSegment produces the exact axis-aligned box [minX..maxX, minY..maxY, minZ..maxZ].
        polyline = [new XYZ(cx - (dx * 0.5), cy, cz), new XYZ(cx + (dx * 0.5), cy, cz)];
        widthFt = dy;
        heightFt = dz;

        var reach = new Aabb(
            cx - (dx * 0.5) - clearanceFt, cy - (dy * 0.5) - clearanceFt, cz - (dz * 0.5) - clearanceFt,
            cx + (dx * 0.5) + clearanceFt, cy + (dy * 0.5) + clearanceFt, cz + (dz * 0.5) + clearanceFt);
        return reach.MinX >= _worldScope.MinX && reach.MaxX <= _worldScope.MaxX
            && reach.MinY >= _worldScope.MinY && reach.MaxY <= _worldScope.MaxY
            && reach.MinZ >= _worldScope.MinZ && reach.MaxZ <= _worldScope.MaxZ;
    }

    private static string FormatHandle(Handle h, double[]? pt)
    {
        var group = ClassifyCategory(h.Category);
        var label = h.LinkInstanceId.HasValue ? $"link:{h.Category}" : h.Category;
        var pos = pt is { Length: >= 2 } ? $"@({pt[0]:F1},{pt[1]:F1})" : "";
        return $"{group} {label} {h.ElementId} {pos}".TrimEnd();
    }

    private static bool TryLookupRowBox(ObstacleIndex ix, Handle handle, out ObstacleBox box) =>
        ix._rowLookup.TryGetValue((handle.LinkInstanceId, handle.ElementId), out box!);

    /// <summary>Classify any Revit or IFC element category into Placement's obstacle groups — never by link filename.</summary>
    internal static string ClassifyCategory(string category) => category switch
    {
        "Walls" or "Curtain Panels" or "Curtain Wall Mullions" or "Doors" or "Windows" => "walls",
        "Mechanical Equipment" or "Electrical Equipment" or "Plumbing Equipment" or "Specialty Equipment" => "equipment",
        "Air Terminals" => "terminals",
        "Ducts" or "Duct Fittings" or "Duct Accessories" or "Flex Ducts" or "Duct Insulations" or "Duct Linings"
            or "Pipes" or "Pipe Fittings" or "Pipe Accessories" or "Flex Pipes" or "Pipe Insulations"
            or "Cable Trays" or "Cable Tray Fittings" or "Conduits" or "Conduit Fittings"
            or "Lighting Fixtures" or "Lighting Devices" or "Electrical Fixtures" or "Plumbing Fixtures"
            or "Sprinklers" or "Fire Alarm Devices" or "Communication Devices" or "Data Devices" or "Security Devices" => "mep",
        // Structural framing/columns/trusses, floors, ceilings, roofs, stairs, and IFC Generic Models all map to "structure".
        _ => "structure",
    };

    private static void PieceBounds(double[] ring, out double minX, out double minY, out double maxX, out double maxY)
    {
        minX = double.MaxValue; minY = double.MaxValue;
        maxX = double.MinValue; maxY = double.MinValue;
        for (var i = 0; i + 1 < ring.Length; i += 2)
        {
            var x = ring[i]; var y = ring[i + 1];
            if (x < minX) minX = x; if (x > maxX) maxX = x;
            if (y < minY) minY = y; if (y > maxY) maxY = y;
        }
    }

    private static void MarkConvexPolygon(byte[,] g, double[] ring, double ox, double oy, int nx, int ny, double cell, double pad, byte v)
    {
        var count = ring.Length / 2;
        if (count < 3) return;
        PieceBounds(ring, out var minX, out var minY, out var maxX, out var maxY);
        var i0 = Math.Max(0, (int)Math.Floor((minX - pad - ox) / cell));
        var i1 = Math.Min(nx - 1, (int)Math.Ceiling((maxX + pad - ox) / cell));
        var j0 = Math.Max(0, (int)Math.Floor((minY - pad - oy) / cell));
        var j1 = Math.Min(ny - 1, (int)Math.Ceiling((maxY + pad - oy) / cell));
        var padSq = pad * pad;

        for (var i = i0; i <= i1; i++)
        {
            var px = ox + (i * cell);
            for (var j = j0; j <= j1; j++)
            {
                if (g[i, j] >= v) continue;
                var py = oy + (j * cell);
                if (PointWithinConvexPolygon(px, py, ring, count, padSq))
                    g[i, j] = v;
            }
        }
    }

    private static bool PointWithinConvexPolygon(double px, double py, double[] ring, int count, double padSq)
    {
        // Fast inside check via consistent winding sign, plus edge-segment distance check within pad.
        var hasPos = false;
        var hasNeg = false;
        var minDistSq = double.MaxValue;
        for (var i = 0; i < count; i++)
        {
            var next = (i + 1) % count;
            var ax = ring[i * 2]; var ay = ring[(i * 2) + 1];
            var bx = ring[next * 2]; var by = ring[(next * 2) + 1];
            var ex = bx - ax; var ey = by - ay;
            var cross = (ex * (py - ay)) - (ey * (px - ax));
            if (cross > 1e-12) hasPos = true;
            else if (cross < -1e-12) hasNeg = true;

            var len2 = (ex * ex) + (ey * ey);
            var t = len2 < 1e-18 ? 0.0 : Math.Max(0.0, Math.Min(1.0, (((px - ax) * ex) + ((py - ay) * ey)) / len2));
            var dx = px - (ax + (t * ex));
            var dy = py - (ay + (t * ey));
            var d2 = (dx * dx) + (dy * dy);
            if (d2 < minDistSq) minDistSq = d2;
            if (d2 <= padSq) return true;
        }
        return !(hasPos && hasNeg) || minDistSq <= padSq;
    }

    static void Mark(byte[,] g, ObstacleBox b, double ox, double oy, int nx, int ny, double cell, double pad, byte v)
    {
        int i0 = Math.Max(0, (int)Math.Floor((b.X0 - pad - ox) / cell));
        int i1 = Math.Min(nx - 1, (int)Math.Ceiling((b.X1 + pad - ox) / cell));
        int j0 = Math.Max(0, (int)Math.Floor((b.Y0 - pad - oy) / cell));
        int j1 = Math.Min(ny - 1, (int)Math.Ceiling((b.Y1 + pad - oy) / cell));
        for (int i = i0; i <= i1; i++)
            for (int j = j0; j <= j1; j++)
                if (g[i, j] < v && b.ContainsXY(ox + i * cell, oy + j * cell, pad))
                    g[i, j] = v;
    }
}
