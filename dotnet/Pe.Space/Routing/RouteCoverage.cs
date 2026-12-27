namespace Pe.Space.Routing;

public sealed partial class CorridorRouter {
    private sealed record Obstacle(Aabb Box, SubjectExclusion? Subject, int? KeepOut, double Error, string? Proposal = null, bool Open = false);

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
                if (!values.All(Valid) || bounds != row.Box || (row.Extent is { } whole && !whole.Contains(bounds)))
                    return "Invalid model bounds.";
                var self = this._self.Contains(subject);
                var open = uncertain == null && !self
                    && (row.Kind != PrimKind.Solid || row.Layer != null || row.Extrusion != null || !Closed(run, bounds));
                if (open && row.Extent is { } e) {
                    bounds = e;
                    values = [e.MinX, e.MinY, e.MinZ, e.MaxX, e.MaxY, e.MaxZ];
                }
                var magnitude = values.Max(Math.Abs);
                if (packed && source.Kind != SourceKind.Host)
                    magnitude = (2 * Math.Sqrt(3) * magnitude + translation) * 1.00001;
                var error = Math.Max(1, magnitude) * (packed || open ? 1.0 / (1 << 23) : 1e-14);
                if (self) continue;
                obstacles.Add(new(bounds, subject, null, error, row.Proposal, open));
                if (uncertain != null || (open && row.Extent != null)) continue;
                if (open)
                    uncertain = row.Proposal is { } edit && row.UniqueId.Length == 0 ? $"Unverified solid for proposed {edit}." : $"Unverified solid for {row.UniqueId}.";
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

    private static bool Closed<T>(ArraySegment<T> faces, Aabb b) where T : struct, ITriangle {
        if (b.MinX >= b.MaxX || b.MinY >= b.MaxY || b.MinZ >= b.MaxZ) return false;
        var unpaired = new Dictionary<(Vec3 From, Vec3 To), int>();
        foreach (var face in faces) {
            var t = face.AsTriangle();
            Walk(t.A, t.B);
            Walk(t.B, t.C);
            Walk(t.C, t.A);
        }
        return unpaired.Count == 0;

        void Walk(Vec3 from, Vec3 to) {
            if (unpaired.TryGetValue((to, from), out var back)) {
                if (back == 1) unpaired.Remove((to, from));
                else unpaired[(to, from)] = back - 1;
            } else {
                unpaired.TryGetValue((from, to), out var same);
                unpaired[(from, to)] = same + 1;
            }
        }
    }
}
