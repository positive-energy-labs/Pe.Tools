using System.Security.Cryptography;
using System.Text;
using Autodesk.Revit.DB;
using Pe.Revit.Space;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.Product;
using Pe.Shared.RevitData.Space;
using ProjectDocument = Pe.Revit.Operations.ProjectDocument;

namespace Pe.Revit.Global.Services.Host;

/// <summary>Document-owned reads over the operation-owned spatial world. Each operation captures only its own question's scope and projects bounded evidence summaries by default.</summary>
internal static class SpaceOps {
    [Op("revit.detail.space-status", OpSubject.Document, OpTouches.Metadata, Does = "Read the current change epoch and level elevations without capturing geometry. Geometry is operation-owned; status reports no retained world.", Title = "Get Space World Status", Finds = ["space", "world", "status", "stamp", "sources", "levels"], Cost = OpCost.Cheap)]
    private static StatusAnswer Status(NoRequest _, ProjectDocument document) {
        var answer = SpaceView.Status(document.Value);
        return answer with { Evidence = ProjectEvidence(answer.Evidence, includeFull: false) };
    }

    [Op("revit.detail.space-rows", OpSubject.Region, OpTouches.Geometry, Does = "Read element rows intersecting the declared room, space or box region and passing a filter, as parallel arrays with legend lists for category, kind, layer and height role, plus each row's box and triangle count. Evidence is summarized by default; pass includeFullEvidence=true for per-element acquisition logs.", Title = "Get Space Rows", Finds = ["space", "rows", "elements", "boxes", "categories"], Cost = OpCost.Expensive)]
    private static RowsAnswer Rows(RowsRequest request, ProjectDocument document) {
        var answer = SpaceView.Rows(document.Value, (request.Filter ?? new FilterRequest()).ToFilter(), request.Region.Resolve(document.Value));
        return answer with { Evidence = ProjectEvidence(answer.Evidence, request.IncludeFullEvidence == true) };
    }

    [Op("revit.detail.space-tree", OpSubject.Region, OpTouches.Geometry, Does = "Read one source's BVH captured inside a declared room, space or box region down to a depth: each node's box, depth, leaf flag and triangle count, so a viewer can draw how a sweep prunes. Evidence is summarized by default; pass includeFullEvidence=true for per-element acquisition logs.", Title = "Get Space BVH", Finds = ["space", "bvh", "tree", "nodes"], Cost = OpCost.Expensive)]
    private static TreeAnswer Tree(TreeRequest request, ProjectDocument document) {
        var answer = SpaceView.Tree(document.Value, request.Source ?? 0, request.MaxDepth ?? 8, request.Region.Resolve(document.Value));
        return answer with { Evidence = ProjectEvidence(answer.Evidence, request.IncludeFullEvidence == true) };
    }

    [Op("revit.detail.space-census", OpSubject.Region, OpTouches.Geometry, Does = "Count what lies inside a box, by source, category, kind and DWG layer, plus the ten fattest elements by triangle count. Reads only that box: an element is admitted when its own-frame box meets the box. Evidence is summarized by default; pass includeFullEvidence=true for per-element acquisition logs.", Title = "Census Space World", Finds = ["space", "census", "count", "categories", "box"], Cost = OpCost.Expensive)]
    private static CensusAnswer Census(CensusRequest request, ProjectDocument document) {
        var answer = Verbs.Census(document.Value, Box(request.Box, nameof(request.Box)), (request.Filter ?? new FilterRequest()).ToFilter());
        return answer with { Evidence = ProjectEvidence(answer.Evidence, request.IncludeFullEvidence == true) };
    }

    [Op("revit.detail.space-slice", OpSubject.Region, OpTouches.Geometry, Does = "Slice the operation-owned world with a horizontal band z0..z1 inside the declared region. Defaults to mode='footprints' (one merged simplified 2D convex hull + box2D + Z-span per element, ranked by area and capped at maxElements default 16 so responses stay bounded). Pass mode='pieces' for raw triangle slivers capped at maxPieces (default 50000). Evidence is summarized by default.", Title = "Slice Space World", Finds = ["space", "slice", "band", "footprint", "plan"], Cost = OpCost.Expensive)]
    private static SliceCapped Slice(SliceRequest request, ProjectDocument document) {
        Finite(request.Z0, nameof(request.Z0));
        Finite(request.Z1, nameof(request.Z1));
        var region = request.Region.Resolve(document.Value);
        if (request.Z0 < region.MinZ || request.Z1 > region.MaxZ || request.Z1 <= request.Z0)
            throw new ArgumentException("Slice heights must lie inside the region.");
        var filter = (request.Filter ?? new FilterRequest()).ToFilter();
        var mode = string.IsNullOrWhiteSpace(request.Mode) ? "footprints" : request.Mode.Trim().ToLowerInvariant();
        SliceCapped answer = mode switch {
            "footprints" => SpaceView.SliceFootprints(document.Value, request.Z0, request.Z1, filter, region,
                request.MaxElements ?? SpaceView.DefaultMaxFootprintElements),
            "pieces" => SpaceView.Slice(document.Value, request.Z0, request.Z1, filter, region, request.MaxPieces ?? 50_000),
            _ => throw new ArgumentException("Slice mode must be 'footprints' or 'pieces'.", nameof(request.Mode))
        };
        return answer with { Evidence = ProjectEvidence(answer.Evidence, request.IncludeFullEvidence == true) };
    }

    [Op("revit.detail.space-probe", OpSubject.Region, OpTouches.Geometry, Does = "Probe straight down and straight up from one point (at), an explicit batch (points[]), or a uniform 2D grid (grid) in a single SpaceWorld prepare. Returns floor/ceiling hits plus compact per-point headroom samples { floorZ, ceilingSoffitZ, lowestStructureZ, lowestMepZ, clearBandFt }. The region is admission only: every probe point must lie inside it while vertical columns may leave it. Evidence is summarized by default.", Title = "Probe Space World", Finds = ["space", "probe", "floor", "ceiling", "headroom", "plenum", "ray"], Cost = OpCost.Expensive)]
    private static ProbeAnswer Probe(ProbeRequest request, ProjectDocument document) {
        var distance = request.MaxDistanceFt ?? 200;
        Positive(distance, nameof(request.MaxDistanceFt));
        var purpose = request.Purpose ?? ProbePurpose.Obstructions;
        if (!Enum.IsDefined(typeof(ProbePurpose), purpose)) throw new ArgumentOutOfRangeException(nameof(request.Purpose));
        var filter = (request.Filter ?? new FilterRequest()).ToFilter();
        var region = request.Region.Resolve(document.Value);

        var modes = (request.At is not null ? 1 : 0)
            + (request.Points is { Length: > 0 } ? 1 : 0)
            + (request.Grid is not null ? 1 : 0);
        if (modes == 0) throw new ArgumentException("Provide one of at, points, or grid.");
        if (modes > 1) throw new ArgumentException("Provide only one of at, points, or grid per probe call.");

        ProbeAnswer answer;
        if (request.Grid is not null) {
            var expanded = Verbs.ExpandProbeGrid(region, request.Grid);
            var xyzPoints = expanded.Select(p => new XYZ(p.X, p.Y, p.Z)).ToList();
            answer = Verbs.ProbeBatch(document.Value, xyzPoints, filter, distance, purpose);
        } else if (request.Points is { Length: > 0 }) {
            if (request.Points.Length > Verbs.DefaultMaxProbePoints)
                throw new ArgumentOutOfRangeException(nameof(request.Points), $"At most {Verbs.DefaultMaxProbePoints} points per probe call.");
            var xyzPoints = request.Points.Select(p => Point(p, nameof(request.Points))).ToList();
            foreach (var pt in xyzPoints) region.AdmitProbe(pt);
            answer = Verbs.ProbeBatch(document.Value, xyzPoints, filter, distance, purpose);
        } else {
            var at = Point(request.At, nameof(request.At));
            region.AdmitProbe(at);
            answer = Verbs.Probe(document.Value, at, filter, distance, purpose);
        }

        return answer with { Evidence = ProjectEvidence(answer.Evidence, request.IncludeFullEvidence == true) };
    }

    [Op("revit.detail.space-sweep", OpSubject.Region, OpTouches.Geometry, Does = "Sweep a rectangular profile (widthFt across, heightFt up) along a polyline and report up to maxWitnesses (default 8) distinct colliding/near elements per segment with distance, relation (HIT/INSIDE/NEAR), Z-span, category and closest point. Certifies CLEAR with minClearanceFt and nearest-miss witness only when coverage is complete and closed-manifold containment proves the segment is outside every enclosing solid; reports UNKNOWN with incomplete-coverage or non-manifold-enclosure otherwise. The region is admission only. Evidence is summarized by default.", Title = "Sweep Space World", Finds = ["space", "sweep", "clearance", "duct", "collision"], Cost = OpCost.Expensive)]
    private static SweepAnswer Sweep(SweepRequest request, ProjectDocument document) {
        if (request.Polyline is not { Length: >= 2 }) throw new ArgumentException("polyline needs at least two coordinate triples.");
        Positive(request.WidthFt, nameof(request.WidthFt));
        Positive(request.HeightFt, nameof(request.HeightFt));
        Finite(request.ClearanceFt, nameof(request.ClearanceFt));
        if (request.ClearanceFt < 0) throw new ArgumentOutOfRangeException(nameof(request.ClearanceFt));
        var maxWitnesses = request.MaxWitnesses ?? Verbs.DefaultMaxSweepWitnesses;
        if (maxWitnesses is < 1 or > 64)
            throw new ArgumentOutOfRangeException(nameof(request.MaxWitnesses), "maxWitnesses must be between 1 and 64.");
        var polyline = request.Polyline.Select(p => Point(p, nameof(request.Polyline))).ToList();
        request.Region.Resolve(document.Value).AdmitSweep(polyline);
        // The region is admission only: Verbs.Sweep prepares the sweep's own reach and its Curve2D ribbons, never the region box.
        var answer = Verbs.Sweep(document.Value, polyline, request.WidthFt, request.HeightFt, request.ClearanceFt,
            (request.Filter ?? new FilterRequest()).ToFilter(), maxWitnesses);
        return answer with { Evidence = ProjectEvidence(answer.Evidence, request.IncludeFullEvidence == true) };
    }

    [Op("revit.detail.space-route", OpSubject.Region, OpTouches.Geometry, Does = "Search 3D free space inside the declared region and return up to maxOptions (default 4) distinct rectangular or round duct routes from -> to, each certified against exact model triangles via Sweep. Honors waypoints and keep-out boxes; certifies CLEAR only when coverage is complete and reports UNKNOWN honestly otherwise. Evidence is summarized by default.", Title = "Route 3D Corridor", Finds = ["space", "route", "corridor", "duct", "path", "options"], Cost = OpCost.Expensive)]
    private static SpaceRouteAnswer Route(SpaceRouteRequest request, ProjectDocument document) {
        Positive(request.WidthFt, nameof(request.WidthFt));
        Positive(request.HeightFt, nameof(request.HeightFt));
        var clearance = request.ClearanceFt ?? 0.167;
        Finite(clearance, nameof(request.ClearanceFt));
        if (clearance < 0) throw new ArgumentOutOfRangeException(nameof(request.ClearanceFt));
        var voxel = request.VoxelSizeFt ?? 0.25;
        Finite(voxel, nameof(request.VoxelSizeFt));
        if (voxel is < 0.1 or > 2.0) throw new ArgumentOutOfRangeException(nameof(request.VoxelSizeFt), "voxelSizeFt must be between 0.1 and 2.0.");
        var maxOptions = request.MaxOptions ?? 4;
        if (maxOptions is < 1 or > 6) throw new ArgumentOutOfRangeException(nameof(request.MaxOptions), "maxOptions must be between 1 and 6.");

        var resolved = request.Region.Resolve(document.Value);
        var fromOrigin = Point(request.From?.Origin, "from.origin");
        var toOrigin = Point(request.To?.Origin, "to.origin");
        resolved.AdmitProbe(fromOrigin);
        resolved.AdmitProbe(toOrigin);

        var dx = toOrigin.X - fromOrigin.X;
        var dy = toOrigin.Y - fromOrigin.Y;
        var horiz = Math.Sqrt(dx * dx + dy * dy);
        var defaultFromNormal = horiz > 1e-6 ? new XYZ(dx / horiz, dy / horiz, 0) : XYZ.BasisX;
        var defaultToNormal = new XYZ(-defaultFromNormal.X, -defaultFromNormal.Y, 0);

        var fromNormal = UnitNormal(request.From!.Normal, defaultFromNormal, "from.normal");
        var toNormal = UnitNormal(request.To!.Normal, defaultToNormal, "to.normal");
        var fromLead = request.From.LeadFt ?? 1.0;
        var toLead = request.To.LeadFt ?? 1.0;
        Finite(fromLead, "from.leadFt");
        Finite(toLead, "to.leadFt");
        if (fromLead < 0 || toLead < 0) throw new ArgumentOutOfRangeException("leadFt", "leadFt must be non-negative.");

        List<Aabb>? keepOuts = null;
        if (request.KeepOuts is { Length: > 0 }) {
            keepOuts = request.KeepOuts.Select((b, i) => Box(b, $"keepOuts[{i}]")).ToList();
        }
        List<double[]>? waypoints = null;
        if (request.Waypoints is { Length: > 0 }) {
            waypoints = [];
            for (var i = 0; i < request.Waypoints.Length; i++) {
                var wp = Point(request.Waypoints[i], $"waypoints[{i}]");
                resolved.AdmitProbe(wp);
                waypoints.Add([wp.X, wp.Y, wp.Z]);
            }
        }

        var routeRequest = new RouteRequest(
            Corridor: resolved,
            From: new PortPose(fromOrigin.X, fromOrigin.Y, fromOrigin.Z, fromNormal.X, fromNormal.Y, fromNormal.Z, fromLead),
            To: new PortPose(toOrigin.X, toOrigin.Y, toOrigin.Z, toNormal.X, toNormal.Y, toNormal.Z, toLead),
            Profile: new DuctProfile(request.WidthFt, request.HeightFt, request.IsRound == true),
            ClearanceFt: clearance,
            VoxelSizeFt: voxel,
            MaxOptions: maxOptions,
            Allow45: request.Allow45 ?? true,
            KeepOuts: keepOuts,
            Waypoints: waypoints);

        var answer = Verbs.Route(document.Value, routeRequest, (request.Filter ?? new FilterRequest()).ToFilter());
        return answer with { Evidence = ProjectEvidence(answer.Evidence, request.IncludeFullEvidence == true) };
    }

    private static XYZ UnitNormal(double[]? values, XYZ fallback, string name) {
        if (values is null) return fallback;
        var v = Point(values, name);
        var len = Math.Sqrt(v.X * v.X + v.Y * v.Y + v.Z * v.Z);
        if (len < 1e-6) throw new ArgumentException("Normal vector must be non-zero.", name);
        return new XYZ(v.X / len, v.Y / len, v.Z / len);
    }

    private const int MaxCachedEvidenceFiles = 32;

    internal static SpatialEvidence ProjectEvidence(SpatialEvidence evidence, bool includeFull, string? cacheRoot = null) {
        if (includeFull) return evidence;
        string? fullRef = null;
        if (evidence.Acquisition.Count > 0 || evidence.Coverage.Count > SpatialEvidence.DefaultMaxSummaryGaps)
            fullRef = TryCacheFullEvidence(evidence, cacheRoot);
        return evidence.Summarize(SpatialEvidence.DefaultMaxSummaryGaps, fullRef);
    }

    private static string? TryCacheFullEvidence(SpatialEvidence evidence, string? cacheRoot = null) {
        try {
            var root = cacheRoot ?? ProductRuntimeLayout.Current.Cache.ResolveModuleCachePath("space-evidence");
            Directory.CreateDirectory(root);
            // Canonicalize ObservedAt so identical evidence produces the same cache file id across timestamps (net48-safe).
            var canonicalJson = SliceJson.SerializeCompact(evidence with { ObservedAt = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc) });
            string sha;
            using (var hash = SHA256.Create())
                sha = BitConverter.ToString(hash.ComputeHash(Encoding.UTF8.GetBytes(canonicalJson))).Replace("-", "").ToLowerInvariant();
            var id = sha.Substring(0, 16);
            var fileName = id + ".json";
            var path = Path.Combine(root, fileName);
            if (!File.Exists(path)) {
                var bytes = Encoding.UTF8.GetBytes(SliceJson.SerializeCompact(evidence));
                var tmp = Path.Combine(root, id + "." + Guid.NewGuid().ToString("N") + ".tmp");
                File.WriteAllBytes(tmp, bytes);
                try { File.Move(tmp, path); } catch (IOException) when (File.Exists(path)) { try { File.Delete(tmp); } catch { } }
                PruneEvidenceCache(root, MaxCachedEvidenceFiles, fileName);
            } else {
                try { File.SetLastWriteTimeUtc(path, DateTime.UtcNow); } catch { }
            }
            return $"space-evidence/{id}";
        } catch {
            return null;
        }
    }

    private static void PruneEvidenceCache(string root, int maxFiles, string keepFileName) {
        try {
            var files = new DirectoryInfo(root).GetFiles("*.json");
            if (files.Length <= maxFiles) return;
            var others = files
                .Where(f => !string.Equals(f.Name, keepFileName, StringComparison.OrdinalIgnoreCase))
                .OrderByDescending(f => f.LastWriteTimeUtc)
                .ThenByDescending(f => f.Name, StringComparer.Ordinal)
                .ToArray();
            var keepOthers = Math.Max(0, maxFiles - 1);
            for (var i = keepOthers; i < others.Length; i++) {
                try { others[i].Delete(); } catch { }
            }
        } catch { }
    }

    private static Aabb Box(double[]? values, string name) {
        if (values is not { Length: 6 }) throw new ArgumentException("Expected six ordered host-internal-feet bounds.", name);
        foreach (var value in values) Finite(value, name);
        if (values[0] > values[3] || values[1] > values[4] || values[2] > values[5])
            throw new ArgumentException("Bounds must be ordered minX, minY, minZ, maxX, maxY, maxZ.", name);
        return new Aabb(values[0], values[1], values[2], values[3], values[4], values[5]);
    }

    private static XYZ Point(double[]? values, string name) {
        if (values is not { Length: 3 }) throw new ArgumentException("Expected three host-internal-feet coordinates.", name);
        foreach (var value in values) Finite(value, name);
        return new XYZ(values[0], values[1], values[2]);
    }

    private static void Positive(double value, string name) {
        Finite(value, name);
        if (value <= 0) throw new ArgumentOutOfRangeException(name, "Must be positive.");
    }

    private static void Finite(double value, string name) {
        if (double.IsNaN(value) || double.IsInfinity(value)) throw new ArgumentException("Must be finite.", name);
    }
}
