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

    /// <summary>Single triangle proximity, clip, budget, and stream-write pass shared by <c>Scene.Write</c>,
    /// <see cref="Project" />, and <see cref="CountSurvivingTriangles{T}" />.</summary>
    internal static (int Count, Aabb Bounds, bool Cropped, bool BudgetHit) EmitRow<T>(
        PrimRow row, IReadOnlyList<T> triangles, int offset, int length,
        Aabb? crop, Bvh<Triangle3>? proximity, SceneFocusIndex focusIndex, SceneFocusIndex runIndex,
        bool hasRuns, double padding, bool isFocus, bool clip, int remainingBudget,
        BinaryWriter? writer, Action check
    ) where T : struct, ITriangle {
        if (crop is { } region && !row.Box.Overlaps(region)) return (0, Aabb.Empty, true, false);
        var cropped = clip && crop is { } clipBox && !BoxContains(clipBox, row.Box);
        var containsMask = !isFocus && proximity is not null
            ? ContainingBodyMask(row, triangles, offset, length, focusIndex) : null;
        var count = 0;
        var bounds = Aabb.Empty;
        bool Take(Vector3 a, Vector3 b, Vector3 c) {
            if (count >= remainingBudget) return false;
            if (writer is not null) {
                writer.Write(a.X); writer.Write(a.Y); writer.Write(a.Z);
                writer.Write(b.X); writer.Write(b.Y); writer.Write(b.Z);
                writer.Write(c.X); writer.Write(c.Y); writer.Write(c.Z);
            }
            bounds = bounds.Union(TriBox(a, b, c));
            count++;
            return true;
        }
        for (var i = 0; i < length; i++) {
            if ((i & 255) == 0) check();
            var t = triangles[offset + i].AsTriangle();
            var pa = Triangle3.Pack(t.A); var pb = Triangle3.Pack(t.B); var pc = Triangle3.Pack(t.C);
            var contains = containsMask is not null && containsMask[i];
            if (!isFocus && !PassesContextProximity(pa, pb, pc, contains, proximity, runIndex, hasRuns, padding)) continue;
            if (clip && crop is { } box) {
                if (isFocus && !BoxContains(box, TriBox(pa, pb, pc))) cropped = true;
                foreach (var c in ClipTriangle(pa, pb, pc, box))
                    if (!Take(c.A, c.B, c.C)) return (count, bounds, cropped, true);
            } else if (!Take(pa, pb, pc)) {
                return (count, bounds, cropped, true);
            }
        }
        return (count, bounds, cropped || count == 0, false);
    }

    internal static int CountSurvivingTriangles<T>(
        IReadOnlyList<PrimRow> rows, IReadOnlyList<T> triangles, Aabb? crop, Bvh<Triangle3>? proximity,
        SceneFocusIndex focusIndex, SceneFocusIndex runIndex, bool hasRuns, double padding
    ) where T : struct, ITriangle {
        var count = 0;
        var offset = 0;
        foreach (var row in rows) {
            count += EmitRow(row, triangles, offset, row.Triangles, crop, proximity, focusIndex, runIndex,
                hasRuns, padding, isFocus: false, clip: proximity is null, int.MaxValue, null, static () => { }).Count;
            offset += row.Triangles;
        }
        return count;
    }

    /// <summary>
    ///     Evaluates solid-containment per vertex-connected body rather than across a whole compound element's
    ///     union box, so a remote disjoint body never inherits containment from a near enclosing body (or from
    ///     the empty gap between two remote bodies) while a single enclosing solid still survives past padding.
    /// </summary>
    internal static bool[]? ContainingBodyMask<T>(
        PrimRow row,
        IReadOnlyList<T> triangles,
        int offset,
        int count,
        SceneFocusIndex focusIndex
    ) where T : struct, ITriangle {
        if (count <= 0 || row.Kind != PrimKind.Solid || !focusIndex.ContainedBy(row.Box))
            return null;

        var parent = new int[count];
        for (var i = 0; i < count; i++) parent[i] = i;

        int Find(int x) {
            while (parent[x] != x) {
                parent[x] = parent[parent[x]];
                x = parent[x];
            }
            return x;
        }

        void Union(int a, int b) {
            var ra = Find(a);
            var rb = Find(b);
            if (ra != rb) parent[rb] = ra;
        }

        var vertexOwner = new Dictionary<Vector3, int>(count);
        var triBoxes = new Aabb[count];
        for (var i = 0; i < count; i++) {
            var t = triangles[offset + i].AsTriangle();
            var pa = NormalizeZero(Triangle3.Pack(t.A));
            var pb = NormalizeZero(Triangle3.Pack(t.B));
            var pc = NormalizeZero(Triangle3.Pack(t.C));
            triBoxes[i] = TriBox(pa, pb, pc);

            void Touch(Vector3 v) {
                if (vertexOwner.TryGetValue(v, out var owner)) Union(i, owner);
                else vertexOwner[v] = i;
            }
            Touch(pa);
            Touch(pb);
            Touch(pc);
        }

        var componentBoxes = new Dictionary<int, Aabb>();
        for (var i = 0; i < count; i++) {
            var root = Find(i);
            componentBoxes[root] = componentBoxes.TryGetValue(root, out var existing)
                ? existing.Union(triBoxes[i])
                : triBoxes[i];
        }

        var containingRoots = new HashSet<int>();
        foreach (var kv in componentBoxes) {
            if (focusIndex.ContainedBy(kv.Value))
                containingRoots.Add(kv.Key);
        }
        if (containingRoots.Count == 0) return null;

        var mask = new bool[count];
        for (var i = 0; i < count; i++)
            mask[i] = containingRoots.Contains(Find(i));
        return mask;
    }

    private static Vector3 NormalizeZero(Vector3 v) =>
        new(v.X == 0f ? 0f : v.X, v.Y == 0f ? 0f : v.Y, v.Z == 0f ? 0f : v.Z);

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

    internal static IEnumerable<(Vector3 A, Vector3 B, Vector3 C)> ClipTriangle(Vector3 a, Vector3 b, Vector3 c, Aabb bounds) {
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
