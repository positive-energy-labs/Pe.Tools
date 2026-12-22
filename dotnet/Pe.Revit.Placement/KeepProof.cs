using Pe.Shared.RevitData.Placement;
using Pe.Shared.RevitData.Space;

namespace Pe.Revit.Placement;

internal static class KeepProof {
    internal static ConvertedDto Converted(Document doc, IReadOnlyList<Element> members, IReadOnlyDictionary<string, double[][]> live, string from) => new() {
        From = from,
        Joints = Joints(members).Select(j => new[] { j.A, j.B }).ToList(),
        Geometry = members.Select(m => new MemberGeometryDto { UniqueId = m.UniqueId, Points = Geometry(m), Fingerprint = DraftIdentity.Fingerprint(doc, m) }).ToList(),
        Live = live.Select(path => new LivePathDto { Key = path.Key, Points = path.Value }).ToList()
    };

    internal static PlacementKeepEvidence Read(
        Document doc,
        SolveDto solve,
        IReadOnlyList<string> owned,
        IReadOnlyList<Element> present,
        bool identityIntact
    ) {
        var converted = solve.Converted;
        var recorded = converted?.Geometry.ToDictionary(g => g.UniqueId, g => g.Points, StringComparer.Ordinal);
        var moved = present
            .Where(m => recorded == null || !recorded.TryGetValue(m.UniqueId, out var points) || !PlacementDraftRules.SameGeometry(points, Geometry(m)))
            .Select(m => m.UniqueId)
            .ToList();
        return new PlacementKeepEvidence(
            RecordedMembers: owned,
            PresentMembers: present.Select(m => m.UniqueId).ToList(),
            IdentityIntact: identityIntact,
            MovedMembers: moved,
            RecordedJoints: converted?.Joints.Select(j => PlacementJoint.Of(j[0], j[1])).ToList(),
            PresentJoints: Joints(present).ToList(),
            Clearance: converted is { Live.Count: > 0 } ? Recheck(doc, solve, converted, present) : []);
    }

    private static IReadOnlyList<PlacementClearanceReading> Recheck(Document doc, SolveDto solve, ConvertedDto converted, IReadOnlyList<Element> present) {
        var live = converted.Live.ToDictionary(p => p.Key, p => p.Points, StringComparer.Ordinal);
        var space = Clearance.For(doc, solve, live.Values);
        var self = Clearance.Self(doc, present);
        var runs = space.Check(solve, live, self)
            .Select(c => new PlacementClearanceReading(c.Path.Key, Verdict(c.Verdict), c.Blocker ?? (c.Verdict == RouteVerdict.Clear ? null : c.Reason), c.IsTerminalLoop));
        var fittings = space.CheckFittings(present, self, Clearance.RouteTerminals(doc, solve))
            .Select(f => new PlacementClearanceReading(f.Message, Verdict(f.Verdict), f.Blocker, f.IsTerminalLoop));
        return runs.Concat(fittings).ToList();
    }

    internal static IEnumerable<PlacementJoint> Joints(IEnumerable<Element> members) =>
        members.SelectMany(member => Draft.Physical(member).SelectMany(c => c.AllRefs.Cast<Connector>()
                .Where(r => r.Owner.Id != member.Id
                            && r.ConnectorType is ConnectorType.End or ConnectorType.Curve
                            && c.IsConnectedTo(r) && r.IsConnectedTo(c))
                .Select(r => PlacementJoint.Of(member.UniqueId, r.Owner.UniqueId))))
            .Distinct();

    internal static double[] Geometry(Element e) => e.Location switch {
        LocationCurve { Curve: { } curve } => [..Xyz(curve.GetEndPoint(0)), ..Xyz(curve.GetEndPoint(1))],
        LocationPoint { Point: { } point } => Xyz(point),
        _ => e.get_BoundingBox(null) is { } bb ? [..Xyz(bb.Min), ..Xyz(bb.Max)] : []
    };

    private static double[] Xyz(XYZ p) => [p.X, p.Y, p.Z];

    private static PlacementClearanceVerdict Verdict(RouteVerdict verdict) => verdict switch {
        RouteVerdict.Clear => PlacementClearanceVerdict.Clear,
        RouteVerdict.Blocked => PlacementClearanceVerdict.Blocked,
        _ => PlacementClearanceVerdict.Unknown
    };
}
