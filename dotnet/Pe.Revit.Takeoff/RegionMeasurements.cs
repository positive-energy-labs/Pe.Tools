using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Loader.Documents;

namespace Pe.Revit.Takeoff;

public sealed record RegionMeasurement(
    string GeometryKey, string RunId, double? FloorZ, double? CeilingZ, string? Hold);

/// <summary>Explicit measurement of the designer's native shapes; never changes their geometry or role.</summary>
internal static class RegionMeasurements
{
    internal static string GeometryKey(double elevation, IEnumerable<List<List<double[]>>> boundaries)
    {
        var shapes = boundaries.Select(loops => {
            var geometry = new ZoneScope { Loops = loops }.ExactGeometry();
            geometry.Normalize();
            return geometry.AsText();
        }).OrderBy(value => value, StringComparer.Ordinal);
        using var hash = SHA256.Create();
        return Convert.ToBase64String(hash.ComputeHash(Encoding.UTF8.GetBytes(
            elevation.ToString("R", CultureInfo.InvariantCulture) + "|" + string.Join("|", shapes))));
    }

    internal static string ScopeKey(Document doc, View view, RoomsRegionRecord record, string? zoneId)
    {
        var zone = zoneId != null && record[zoneId]?.Role == TakeoffRecords.RoleZoningRegion
            ? doc.GetElement(zoneId) as FilledRegion : null;
        if (zone != null && zone.OwnerViewId != view.Id)
            throw new InvalidOperationException("Zoning Region and Room Region views disagree");
        var regions = ZoneMaterializer.ReadExisting(doc, view, record, zoneId, TakeoffRecords.RoleRoomRegion)
            .Concat(ZoneMaterializer.ReadExisting(doc, view, record, zoneId, TakeoffRecords.RoleHeldResidue));
        return ScopeKey(view.GenLevel?.ProjectElevation
            ?? throw new InvalidOperationException("Takeoff view has no level"),
            zone == null ? null : TakeoffAtlas.Boundaries(zone), regions.Select(r => r.Loops));
    }

    internal static string ScopeKey(double elevation, List<List<double[]>>? zone, IEnumerable<List<List<double[]>>> regions) =>
        GeometryKey(elevation, (zone == null ? [] : new[] { zone }).Concat(regions));

    internal static TakeoffRegionAnalysis Read(RegionProvenance provenance, string geometryKey)
    {
        var measurement = provenance.Measurement;
        if (measurement is null) return new("unmeasured", null, null, null, "remeasure-required");
        return measurement.GeometryKey == geometryKey
            ? new("current", measurement.RunId, measurement.FloorZ, measurement.CeilingZ, measurement.Hold)
            : new("stale", measurement.RunId, null, null, "geometry-changed");
    }

    internal static void Measure(Document doc, View view, RoomsRegionRecord record, string zoneId, string runId, World? world = null)
    {
        var regions = ZoneMaterializer.ReadExisting(doc, view, record, zoneId, TakeoffRecords.RoleRoomRegion)
            .Concat(ZoneMaterializer.ReadExisting(doc, view, record, zoneId, TakeoffRecords.RoleHeldResidue)).ToList();
        var key = ScopeKey(doc, view, record, zoneId);
        var levelZ = view.GenLevel.ProjectElevation;
        if (regions.Count == 0) return;
        var points = regions.SelectMany(r => r.Loops).SelectMany(loop => loop).ToList();
        world ??= SpaceWorld.Prepare(doc, Pe.Revit.Space.Verbs.ProbeScope(new Aabb(points.Min(p => p[0]), points.Min(p => p[1]), 0,
            points.Max(p => p[0]), points.Max(p => p[1]), 0), levelZ + 3.5));
        foreach (var region in regions)
        {
            var shape = new ZoneScope { Loops = region.Loops }.ExactGeometry();
            var label = shape.InteriorPoint.Coordinate;
            // ponytail: one interior height probe, matching Partition; sample multiple points when variable-height rooms are supported.
            var probe = Pe.Revit.Space.Verbs.Probe(world, new XYZ(label.X, label.Y, levelZ + 3.5), purpose: ProbePurpose.RoomHeights);
            var basis = PeDocumentIdentity.Observe(doc);
            var fence = basis.Fence;
            probe.Evidence.RequireBasis(basis.Key.Value, basis.Revision, new(fence.IncarnationId, fence.OpenId, fence.KeyEpoch));
            var floor = probe.Floor?.Z;
            var ceiling = probe.Ceiling?.Z;
            var knobs = Pe.Revit.Partition.Knobs.Default;
            string? hold = floor is not { } fz || Math.Abs(fz - levelZ) > knobs.FloorTolFt ? "no-floor"
                : ceiling is null ? "no-ceiling"
                : ceiling - floor < knobs.MinHeadroomFt ? "low-headroom" : null;
            var row = record[region.UniqueId]!;
            record.Regions[region.UniqueId] = row with { Provenance = row.Provenance with
            {
                Measurement = new(key + GeometryKey(levelZ, [region.Loops]), runId, floor, ceiling, hold)
            } };
        }
    }
}
