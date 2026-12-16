using System.Numerics;

namespace Pe.Space.Routing;

public sealed partial class CorridorRouter {
    private sealed record Obstacle(Aabb Box, SubjectExclusion? Subject, int? KeepOut, double Error);

    // Read only complete, unfiltered native meshes from one full corridor query. Check both
    // directions: a lost triangle run, a lost row or a lost partition is not an empty corridor.
    private string? ReadObstacles<T>(SpatialEvidence evidence, IReadOnlyList<RouteSource<T>> sources,
        List<Obstacle> obstacles, CancellationToken cancellation) where T : struct, ITriangle {
        if (evidence.Revision is not { } revision || string.IsNullOrWhiteSpace(evidence.DocumentKey)
            || evidence.Sources.SingleOrDefault(s => s.Placement.LinkUniqueId is null)?.Revision.Opening is not { } opening)
            return "Missing document observation.";
        try { evidence.RequireBasis(evidence.DocumentKey, revision, opening); }
        catch (InvalidOperationException error) { return error.Message; }
        var gate = evidence.Resolved;
        var categories = new HashSet<string>(gate.Categories, StringComparer.OrdinalIgnoreCase);
        var uncertain = evidence.Coverage.Count != 0 || evidence.Sources.Any(s => s.Availability != SceneSourceState.Loaded)
            || gate.Exclusions.Count != 0 || gate.Layers.Count != 0 || gate.Representation != "native-mesh"
            || !gate.Kinds.Contains(PrimKind.Solid) || !gate.Kinds.Contains(PrimKind.Mesh)
            || !categories.SetEquals(sources.SelectMany(s => s.Rows).Select(row => row.Category))
            || !new HashSet<SourceKind>(gate.Sources).SetEquals(sources.Select(s => s.Kind))
            || gate.Scope != this.Corridor || gate.Reach is not { Count: 1 } || !this.FullReach(gate.Reach[0])
            ? "Incomplete or untrusted corridor coverage." : null;
        var missing = new HashSet<SubjectExclusion>();
        var seen = new HashSet<SubjectExclusion>();
        var placements = evidence.Sources.ToDictionary(s => s.Placement);
        foreach (var acquired in evidence.Acquisition) {
            var key = new SubjectExclusion(placements[acquired.Placement].DocumentKey!, acquired.Placement, acquired.SubjectUniqueId);
            if (!seen.Add(key))
                uncertain ??= "Missing, incomplete or ambiguous model geometry.";
            if (acquired.Outcome == AcquisitionOutcome.Empty && acquired.Reason == AcquisitionReason.None)
                continue;
            if (!missing.Add(key)
                || acquired.Outcome != AcquisitionOutcome.Acquired || acquired.Reason != AcquisitionReason.None)
                uncertain ??= "Missing, incomplete or ambiguous model geometry.";
        }

        var indexes = new HashSet<int>();
        var supportBudget = 200_000;
        foreach (var source in sources) {
            if (!indexes.Add(source.Index) || !placements.TryGetValue(source.Placement, out var observed)
                || observed.DocumentKey != source.DocumentKey || string.IsNullOrWhiteSpace(source.DocumentKey)
                || (source.Kind == SourceKind.Host) != (source.Placement.LinkUniqueId is null)
                || !gate.Sources.Contains(source.Kind) || !RigidFrame(observed))
                return "Source does not match the acquisition.";
            placements.Remove(source.Placement);
            var m = observed.ToHost;
            var translation = new Vec3(m[12], m[13], m[14]).Length;
            var offset = 0;
            for (var i = 0; i < source.Rows.Length; i++) {
                cancellation.ThrowIfCancellationRequested();
                var row = source.Rows[i];
                var subject = new SubjectExclusion(source.DocumentKey, source.Placement, row.UniqueId);
                if (!missing.Remove(subject) || row.Source != source.Index || row.Triangles <= 0
                    || row.Triangles > source.Triangles.Length - offset)
                    return "Missing or inconsistent element triangles.";
                var run = new ArraySegment<T>(source.Triangles, offset, row.Triangles);
                offset += row.Triangles;
                var bounds = Aabb.Empty;
                var packed = false;
                foreach (var item in run) {
                    var t = item.AsTriangle();
                    if (t.Prim != i) return "Triangle belongs to another element.";
                    bounds = bounds.Include(t.A).Include(t.B).Include(t.C);
                    packed |= t.Packed;
                }
                var values = new[] { bounds.MinX, bounds.MinY, bounds.MinZ, bounds.MaxX, bounds.MaxY, bounds.MaxZ };
                if (!values.All(Valid) || bounds != row.Box) return "Invalid model bounds.";
                var magnitude = values.Max(Math.Abs);
                // Linked vertices are packed in local feet, then transformed and packed again.
                // Rotation preserves length, so ||local|| <= ||host|| + ||translation||.
                // Bound both roundings, allowing for the rigid-frame tolerance.
                if (packed && source.Kind != SourceKind.Host)
                    magnitude = (2 * Math.Sqrt(3) * magnitude + translation) * 1.00001;
                var error = Math.Max(1, magnitude) * (packed ? 1.0 / (1 << 23) : 1e-14);
                obstacles.Add(new(bounds, subject, null, error));
                if (uncertain != null) continue;
                if (row.Kind != PrimKind.Solid || row.Layer != null || row.Extrusion != null
                    || !ClosedConvex(run, bounds, ref supportBudget))
                    uncertain ??= $"Unverified solid for {row.UniqueId}.";
                foreach (var port in new[] { this._from, this._to }) {
                    if (port.Connection != subject) continue;
                    if (packed || !run.Any(t => Geom.PointTriangle(port.Point, t.AsTriangle()) == 0))
                        uncertain = "Connection face is quantized or unwitnessed.";
                }
            }
            if (offset != source.Triangles.Length) return "Unowned model triangles.";
        }
        if (placements.Count != 0 || missing.Count != 0) return "Missing source or acquired element.";
        return uncertain;
    }

    private bool FullReach(IReadOnlyList<double> vertices) {
        if (vertices.Count != 24) return false;
        var b = this.Corridor;
        var corners = new HashSet<Vec3>();
        for (var i = 0; i < vertices.Count; i += 3) {
            var p = new Vec3(vertices[i], vertices[i + 1], vertices[i + 2]);
            if ((p.X != b.MinX && p.X != b.MaxX) || (p.Y != b.MinY && p.Y != b.MaxY)
                || (p.Z != b.MinZ && p.Z != b.MaxZ) || !corners.Add(p)) return false;
        }
        return true;
    }

    private static bool RigidFrame(SourceObservation source) {
        var m = source.ToHost;
        Vec3 Column(int i) => new(m[i], m[i + 1], m[i + 2]);
        var frame = new Frame3(Column(12), Column(0), Column(4), Column(8));
        return m[3] == 0 && m[7] == 0 && m[11] == 0 && m[15] == 1 && frame.Orthonormal
            && (source.Placement.LinkUniqueId != null || frame == new Frame3(default, Vec3.UnitX, new(0, 1, 0), Vec3.UnitZ));
    }

    // A paired edge graph alone cannot exclude a folded shell. Require every triangle to
    // support the convex hull with the same winding. Then require one closed component
    // covering that hull once (solid angle at the vertex mean). Concave, oversized or
    // uncertain bodies still steer search. Separation uses the whole enclosing volume.
    private static bool ClosedConvex<T>(ArraySegment<T> faces, Aabb b, ref int budget) where T : struct, ITriangle {
        if (faces.Count is < 4 or > 512 || b.MinX >= b.MaxX || b.MinY >= b.MaxY || b.MinZ >= b.MaxZ) return false;
        var vertices = new HashSet<Vec3>();
        foreach (var item in faces) {
            var t = item.AsTriangle();
            vertices.Add(t.A); vertices.Add(t.B); vertices.Add(t.C);
        }
        if (faces.Count != 2 * vertices.Count - 4) return false;
        var centre = vertices.Aggregate(default(Vec3), (sum, v) => sum + v) * (1d / vertices.Count);
        Dictionary<Vec3, ExactPoint>? points = null;
        var winding = 0;
        foreach (var item in faces) {
            var t = item.AsTriangle();
            int side;
            if (t.A.X == t.B.X && t.A.X == t.C.X && (t.A.X == b.MinX || t.A.X == b.MaxX)
                || t.A.Y == t.B.Y && t.A.Y == t.C.Y && (t.A.Y == b.MinY || t.A.Y == b.MaxY)
                || t.A.Z == t.B.Z && t.A.Z == t.C.Z && (t.A.Z == b.MinZ || t.A.Z == b.MaxZ)) {
                side = Math.Sign((t.B - t.A).Cross(t.C - t.A).Dot(centre - t.A));
            } else {
                budget -= vertices.Count;
                if (budget < 0) return false;
                points ??= ExactPoint.Scale(vertices);
                var a = points[t.A];
                var normal = (points[t.B] - a).Cross(points[t.C] - a);
                side = 0;
                foreach (var p in points.Values) {
                    var sign = normal.Side(p - a);
                    if (sign == 0) continue;
                    if (side != 0 && sign != side) return false;
                    side = sign;
                }
            }
            if (side == 0 || winding != 0 && side != winding) return false;
            winding = side;
        }
        return ClosedSolid.Classify(faces, centre, PrimKind.Solid, true) == Containment.Inside;
    }

    // Oblique supporting planes need a reliable sign even for coplanar triangles.
    // Take out the common power of two. This leaves integer significands without
    // rounding away small offsets, including when the shell is far from the origin.
    private readonly record struct ExactPoint(BigInteger X, BigInteger Y, BigInteger Z) {
        public static Dictionary<Vec3, ExactPoint> Scale(HashSet<Vec3> vertices) {
            static int Exponent(double value) => (int)((BitConverter.DoubleToInt64Bits(value) >> 52) & 2047);
            var scale = vertices.SelectMany(v => v.ToArray()).Where(x => x != 0).Min(x => Math.Max(1, Exponent(x)));
            return vertices.ToDictionary(p => p, p => new ExactPoint(Units(p.X), Units(p.Y), Units(p.Z)));

            BigInteger Units(double value) {
                if (value == 0) return BigInteger.Zero;
                var bits = BitConverter.DoubleToInt64Bits(value);
                var exponent = Exponent(value);
                var fraction = bits & ((1L << 52) - 1);
                var significand = exponent == 0 ? fraction : fraction | (1L << 52);
                return new BigInteger(bits < 0 ? -significand : significand) << (Math.Max(1, exponent) - scale);
            }
        }
        public static ExactPoint operator -(ExactPoint a, ExactPoint b) => new(a.X - b.X, a.Y - b.Y, a.Z - b.Z);
        public ExactPoint Cross(ExactPoint b) => new(this.Y * b.Z - this.Z * b.Y, this.Z * b.X - this.X * b.Z, this.X * b.Y - this.Y * b.X);
        public int Side(ExactPoint p) => (this.X * p.X + this.Y * p.Y + this.Z * p.Z).Sign;
    }
}
