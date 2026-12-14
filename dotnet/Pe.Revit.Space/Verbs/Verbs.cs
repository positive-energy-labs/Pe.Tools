using Pe.Shared.RevitData;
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
public static partial class Verbs {
    public const int DefaultMaxSweepWitnesses = 8;
    public const int DefaultMaxProbePoints = 64;

    /// <summary>The scope of a probe from height z anywhere over this plan box: its xy, maxDistanceFt down and up.</summary>
    public static Aabb ProbeScope(Aabb plan, double z, double maxDistanceFt = 200.0) =>
        new(plan.MinX, plan.MinY, z - maxDistanceFt, plan.MaxX, plan.MaxY, z + maxDistanceFt);

    internal static bool Curves(Filter? filter) => filter?.Kinds?.Contains(PrimKind.Curve2D) == true;

    /// <summary>Pure-managed view of one partition, shared by Revit-backed verbs and deterministic tests.</summary>
    internal readonly record struct ManagedSource(
        int Source,
        SourceKind Kind,
        string DocumentKey,
        Placement Placement,
        long? LinkInstanceId,
        string? LinkInstanceUniqueId,
        PrimRow[] Prims,
        Tri[] Tris,
        int[] Starts,
        Bvh Bvh
    ) {
        public static ManagedSource From(Partition p) => new(
            p.Source, p.Kind, p.DocumentKey, p.Placement, p.LinkInstanceId, p.LinkInstanceUniqueId,
            p.Prims, p.Tris, p.Starts, p.Bvh);

        public Handle HandleFor(PrimRow row) => new(
            this.DocumentKey, row.ElementId, row.UniqueId, this.LinkInstanceId, row.Category, row.Kind,
            row.Layer, row.Extrusion, row.HeightRole, this.LinkInstanceUniqueId);
    }

    /// <summary>
    ///     Search 3D free space inside <paramref name="request" />'s corridor and return ranked multi-option routes,
    ///     each certified against exact model triangles via <see cref="SweepCore" />.
    /// </summary>
    public static SpaceRouteAnswer Route(Document document, RouteRequest request, Filter? filter = null) {
        var watch = System.Diagnostics.Stopwatch.StartNew();
        filter ??= Filter.Default;
        var pad = Math.Sqrt(request.Profile.WidthFt * request.Profile.WidthFt + request.Profile.HeightFt * request.Profile.HeightFt) * 0.5
            + Math.Max(0, request.ClearanceFt) + Math.Max(0.25, request.VoxelSizeFt);
        var scope = new Aabb(
            request.Corridor.MinX - pad, request.Corridor.MinY - pad, request.Corridor.MinZ - pad,
            request.Corridor.MaxX + pad, request.Corridor.MaxY + pad, request.Corridor.MaxZ + pad);
        var world = SpaceWorld.Prepare(document, scope, curves: Curves(filter));
        var touched = world.Partitions.Where(p => filter.Wants(p.Kind)).ToList();
        var evidence = world.EvidenceFor(touched, filter);
        var sources = touched.Select(ManagedSource.From).ToArray();
        var result = CorridorRouter.Solve(sources, evidence, request, filter);

        var cats = new HashSet<string>(StringComparer.Ordinal);
        int candidates = 0, examined = 0;
        foreach (var src in sources) {
            foreach (var row in src.Prims) {
                if (!filter.Wants(row, src.DocumentKey, src.Placement)) continue;
                candidates++;
                cats.Add(row.Category);
                if (row.Box.Overlaps(scope)) examined++;
            }
        }
        var options = result.Options
            .Select(o => new SpaceRouteOption(
                o.Label, o.Polyline, o.LengthFt, o.BendCount, o.ElevationChanges,
                o.MinClearanceFt, o.Verdict, o.ClearanceReason, o.CertifiedSegments, o.Score))
            .ToList();
        return new SpaceRouteAnswer(
            evidence,
            new Searched(sources.Length, cats.Count, candidates, examined, 0),
            options,
            result.GridBuildMs,
            result.SearchMs,
            result.CertifyMs,
            result.RefinementRounds,
            result.ActiveVoxels,
            watch.Elapsed.TotalMilliseconds);
    }
}
