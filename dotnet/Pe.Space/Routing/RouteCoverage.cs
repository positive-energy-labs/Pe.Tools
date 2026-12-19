using System.Numerics;

namespace Pe.Space.Routing;

public sealed partial class CorridorRouter {
    private sealed record Obstacle(Aabb Box, SubjectExclusion? Subject, int? KeepOut, double Error, string? Proposal = null);

    // Read only complete, unfiltered native meshes from one full corridor query. Check both
    // directions: a lost triangle run, a lost row or a lost partition is not an empty corridor.
    private string? ReadObstacles<T>(SpatialEvidence evidence, IReadOnlyList<RouteSource<T>> sources,
        List<Obstacle> obstacles, CancellationToken cancellation) where T : struct, ITriangle {
        if (evidence.Revision is not { } revision || string.IsNullOrWhiteSpace(evidence.DocumentKey)
            || evidence.SearchedRegion is not { } region)
            return "Missing document or searched region.";
        try { evidence.RequireBasis(evidence.DocumentKey, revision, region.Fence); }
        catch (InvalidOperationException error) { return error.Message; }
        if (region.Omissions.Any(o => o.Reason == CoverageReason.Nested)
            || evidence.Coverage.Any(g => g.Reason == CoverageReason.Nested))
            return "Nested attached link was not acquired; corridor clearance is unknown.";
        var gate = evidence.Resolved;
        // Resolved categories describe the rows found. The search must have admitted every category.
        var ask = new CoverageAsk(
            new EvidenceBasis(evidence.DocumentKey, region.Fence, revision, evidence.Sources),
            this.Corridor,
            SpaceDetail.Mesh,
            new SpaceCaptureRules(gate.Sources, [], gate.Kinds, gate.Layers, gate.Exclusions, gate.AcquisitionRequested));
        if (region.Reach != this.Corridor || region.Rules.Scope != this.Corridor || region.Omissions.Count != 0
            || !SpaceCoverage.Cover(region.ToBasis(), region.ToSearchedBoxes(), ask).IsCovered)
            return "No complete matching corridor search.";
        var categories = new HashSet<string>(gate.Categories, StringComparer.OrdinalIgnoreCase);
        var uncertain = evidence.Coverage.Count != 0 || evidence.Sources.Any(s => s.Availability != SceneSourceState.Loaded)
            || gate.Exclusions.Count != 0 || gate.Layers.Count != 0 || gate.Detail < SpaceDetail.Mesh
            || !gate.Kinds.Contains(PrimKind.Solid) || !gate.Kinds.Contains(PrimKind.Mesh)
            || !categories.SetEquals(sources.SelectMany(s => s.Rows).Select(row => row.Category))
            || !new HashSet<SourceKind>(gate.Sources).SetEquals(sources.Select(s => s.Kind))
            || gate.Scope != this.Corridor || !gate.CoversBox(this.Corridor)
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
                // A proposed added shape is exact tessellated geometry with no acquisition to account for.
                if ((!ProposalWorld.IsAddedShape(row) && !missing.Remove(subject)) || row.Source != source.Index || row.Triangles <= 0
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
                // The route's own members were read and accounted for above, like every element.
                // They are not obstacles to themselves, and their solidity decides nothing here.
                // The terminal the route lands on is no member: it is an obstacle verified like any other body,
                // and only Verify's confirmed final approach may meet it.
                if (this._self.Contains(subject)) continue;
                obstacles.Add(new(bounds, subject, null, error, row.Proposal));
                if (uncertain != null) continue;
                if (row.Kind != PrimKind.Solid || row.Layer != null || row.Extrusion != null
                    || !ClosedConvex(run, bounds, ref supportBudget))
                    uncertain ??= row.Proposal is { } edit && row.UniqueId.Length == 0 ? $"Unverified solid for proposed {edit}." : $"Unverified solid for {row.UniqueId}.";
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

    private static bool RigidFrame(SourceObservation source) =>
        Frame3.TryFromMatrix(source.ToHost, out var frame) && frame.IsRigid
        && (source.Placement.LinkUniqueId != null || frame.IsIdentity);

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
