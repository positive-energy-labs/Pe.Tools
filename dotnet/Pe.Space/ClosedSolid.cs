namespace Pe.Space;

/// <summary>Solid containment verdict returned by ClosedSolid.Classify.</summary>
/// <finds>containment verdict, inside solid, outside solid</finds>
/// <stability>stable</stability>
public enum Containment { Unknown, Inside, Outside }

public static class ClosedSolid {
    /// <summary>Classifies whether a 3D point lies inside or outside a closed manifold mesh via solid angle.</summary>
    /// <finds>point in solid, containment test, inside mesh, closed solid</finds>
    /// <example>ClosedSolid.Classify(faces, pt, PrimKind.Solid, true)</example>
    /// <stability>stable</stability>
    public static Containment Classify<T>(IReadOnlyList<T> faces, Vec3 point, PrimKind kind, bool coverageComplete)
        where T : struct, ITriangle {
        if (!coverageComplete || kind != PrimKind.Solid || faces.Count < 4) return Containment.Unknown;

        var edges = new Dictionary<(Vec3 From, Vec3 To), int>();
        var parents = Enumerable.Range(0, faces.Count).ToArray();
        var first = faces[0].AsTriangle();
        var volume6 = 0.0;
        var angle = 0.0;
        for (var i = 0; i < faces.Count; i++) {
            var t = faces[i].AsTriangle();
            if (t.Prim != first.Prim || !Edge(t.A, t.B, i) || !Edge(t.B, t.C, i) || !Edge(t.C, t.A, i))
                return Containment.Unknown;
            var normal = (t.B - t.A).Cross(t.C - t.A);
            if (!(normal.Length > 1e-12) || !(Geom.PointTriangle(point, t) > 1e-9)) return Containment.Unknown;
            volume6 += (t.A - first.A).Dot(normal);

            var a = (t.A - point).Normalized();
            var b = (t.B - point).Normalized();
            var c = (t.C - point).Normalized();
            angle += 2 * Math.Atan2(a.Dot(b.Cross(c)), 1 + a.Dot(b) + b.Dot(c) + c.Dot(a));
        }
        if (edges.Keys.Any(e => !edges.ContainsKey((e.To, e.From))) || !(Math.Abs(volume6) > 1e-12)
            || double.IsInfinity(volume6)) return Containment.Unknown;
        for (var i = 1; i < faces.Count; i++)
            if (Root(i) != Root(0)) return Containment.Unknown;

        if (Math.Abs(Math.Abs(angle) - 4 * Math.PI) < 1e-7) return Containment.Inside;
        return Math.Abs(angle) < 1e-7 ? Containment.Outside : Containment.Unknown;

        bool Edge(Vec3 from, Vec3 to, int face) {
            if (edges.ContainsKey((from, to))) return false;
            edges.Add((from, to), face);
            if (edges.TryGetValue((to, from), out var neighbor)) parents[Root(face)] = Root(neighbor);
            return true;
        }

        int Root(int i) {
            while (parents[i] != i) {
                parents[i] = parents[parents[i]];
                i = parents[i];
            }
            return i;
        }
    }
}
