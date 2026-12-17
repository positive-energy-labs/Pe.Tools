using System.Numerics;

namespace Pe.Space;

public static partial class SceneProjector {
    public static SceneOrientedBox OverviewBox(Aabb b) => new(
        [(b.MinX + b.MaxX) / 2, (b.MinY + b.MaxY) / 2, (b.MinZ + b.MaxZ) / 2],
        [1, 0, 0], [0, 1, 0], [0, 0, 1],
        [(b.MaxX - b.MinX) / 2, (b.MaxY - b.MinY) / 2, (b.MaxZ - b.MinZ) / 2],
        SceneBoxFrame.Bounds);

    public static Vec3[] RunReachCorners(SceneRun run, double reachFt) {
        var start = Vec3.Of(run.Start);
        var end = Vec3.Of(run.End);
        var along = (end - start).Normalized();
        var x = Vec3.Of(run.CrossSectionXAxis);
        var y = along.Cross(x);
        var halfX = (run.DiameterFt ?? run.WidthFt ?? 0) / 2 + reachFt;
        var halfY = (run.DiameterFt ?? run.HeightFt ?? 0) / 2 + reachFt;
        var a = start - along * reachFt;
        var b = end + along * reachFt;
        var corners = new Vec3[8];
        var k = 0;
        foreach (var p in new[] { a, b })
        foreach (var sx in new[] { -1, 1 })
        foreach (var sy in new[] { -1, 1 })
            corners[k++] = p + x * (sx * halfX) + y * (sy * halfY);
        return corners;
    }

    /// <summary>Single-linkage grouping over focus elements' grown boxes; members outside the largest group are detached.</summary>
    public static IReadOnlyList<long> FindDetached(IReadOnlyList<(long Id, Aabb Box)> members, double reachFt) {
        if (members.Count <= 1) return [];
        var root = Enumerable.Range(0, members.Count).ToArray();
        int Find(int i) => root[i] == i ? i : root[i] = Find(root[i]);
        for (var i = 0; i < members.Count; i++)
        for (var j = i + 1; j < members.Count; j++)
            if (members[i].Box.Expand(reachFt).Overlaps(members[j].Box.Expand(reachFt))) root[Find(i)] = Find(j);
        var main = Enumerable.Range(0, members.Count).GroupBy(Find).OrderByDescending(g => g.Count()).First().Key;
        return Enumerable.Range(0, members.Count).Where(i => Find(i) != main).Select(i => members[i].Id).Distinct().ToList();
    }

    /// <summary>Single triangle proximity and crop test shared by live acquisition budgeting (<c>Pe.Revit.Space.Scene</c>)
    /// and PSC1 emission (<see cref="Project" />).</summary>
    internal static int CountSurvivingTriangles<T>(
        IReadOnlyList<PrimRow> rows,
        IReadOnlyList<T> triangles,
        Aabb? crop,
        Bvh<Triangle3>? proximity,
        SceneFocusIndex focusIndex,
        SceneFocusIndex runIndex,
        bool hasRuns,
        double padding
    ) where T : struct, ITriangle {
        var count = 0;
        var offset = 0;
        foreach (var row in rows) {
            var end = offset + row.Triangles;
            if (crop is null || row.Box.Overlaps(crop.Value)) {
                var contains = row.Kind == PrimKind.Solid && focusIndex.ContainedBy(row.Box);
                for (var i = offset; i < end; i++) {
                    var t = triangles[i].AsTriangle();
                    var pa = Triangle3.Pack(t.A);
                    var pb = Triangle3.Pack(t.B);
                    var pc = Triangle3.Pack(t.C);
                    if (!PassesContextProximity(pa, pb, pc, contains, proximity, runIndex, hasRuns, padding)) continue;
                    if (proximity is null && crop is { } box && !TriBox(pa, pb, pc).Overlaps(box)) continue;
                    count++;
                }
            }
            offset = end;
        }
        return count;
    }

    internal static bool PassesContextProximity(
        Vector3 a,
        Vector3 b,
        Vector3 c,
        bool contains,
        Bvh<Triangle3>? proximity,
        SceneFocusIndex runIndex,
        bool hasRuns,
        double padding
    ) => contains || proximity is null
        || proximity.WithinPackedTriangle(a, b, c, padding)
        || (hasRuns && runIndex.Overlaps(TriBox(a, b, c), padding));

    internal static Aabb TriBox(Vector3 a, Vector3 b, Vector3 c) => new(
        Math.Min(a.X, Math.Min(b.X, c.X)), Math.Min(a.Y, Math.Min(b.Y, c.Y)), Math.Min(a.Z, Math.Min(b.Z, c.Z)),
        Math.Max(a.X, Math.Max(b.X, c.X)), Math.Max(a.Y, Math.Max(b.Y, c.Y)), Math.Max(a.Z, Math.Max(b.Z, c.Z)));

    private static IEnumerable<(Vector3 A, Vector3 B, Vector3 C)> ClipTriangle(Vector3 a, Vector3 b, Vector3 c, Aabb bounds) {
        var box = TriBox(a, b, c);
        if (!box.Overlaps(bounds)) yield break;
        if (box.MinX >= bounds.MinX && box.MaxX <= bounds.MaxX
            && box.MinY >= bounds.MinY && box.MaxY <= bounds.MaxY
            && box.MinZ >= bounds.MinZ && box.MaxZ <= bounds.MaxZ) {
            yield return (a, b, c);
            yield break;
        }
        var polygon = new List<Vector3> { a, b, c };
        for (var axis = 0; axis < 3 && polygon.Count > 0; axis++) {
            var min = axis == 0 ? bounds.MinX : axis == 1 ? bounds.MinY : bounds.MinZ;
            var max = axis == 0 ? bounds.MaxX : axis == 1 ? bounds.MaxY : bounds.MaxZ;
            polygon = Half(polygon, axis, min, true);
            polygon = Half(polygon, axis, max, false);
        }
        for (var i = 1; i + 1 < polygon.Count; i++) {
            var p0 = polygon[0];
            var p1 = polygon[i];
            var p2 = polygon[i + 1];
            if (Vector3.Cross(p1 - p0, p2 - p0).LengthSquared() >= 1e-12f)
                yield return (p0, p1, p2);
        }
    }

    private static List<Vector3> Half(List<Vector3> input, int axis, double value, bool keepAbove) {
        var output = new List<Vector3>();
        if (input.Count == 0) return output;
        float Component(Vector3 p) => axis == 0 ? p.X : axis == 1 ? p.Y : p.Z;
        var previous = input[^1];
        var previousDistance = Component(previous) - value;
        foreach (var current in input) {
            var distance = Component(current) - value;
            if ((distance >= 0) != (previousDistance >= 0))
                output.Add(Vector3.Lerp(previous, current, (float)(previousDistance / (previousDistance - distance))));
            if (keepAbove ? distance >= 0 : distance <= 0) output.Add(current);
            previous = current;
            previousDistance = distance;
        }
        return output;
    }
}
