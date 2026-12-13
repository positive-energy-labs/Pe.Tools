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
}
