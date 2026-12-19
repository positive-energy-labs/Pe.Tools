namespace Pe.Revit.Space;

public static class RegionBounds {
    /// <summary>
    ///     A region is admission for Probe: the probe point lies inside the region; the vertical column may leave it.
    ///     A floor slab and a ceiling sit at or just past a room's box, and they are exactly what Probe reads.
    /// </summary>
    public static void AdmitProbe(this Aabb region, XYZ at) {
        if (!region.Contains(at))
            throw new ArgumentException($"Probe point ({at.X:0.###}, {at.Y:0.###}, {at.Z:0.###}) lies outside the region {region}; the point must lie inside it (its column may leave).");
    }

    private static bool Contains(this Aabb region, XYZ p) =>
        p.X >= region.MinX && p.X <= region.MaxX && p.Y >= region.MinY && p.Y <= region.MaxY && p.Z >= region.MinZ && p.Z <= region.MaxZ;

    public static Aabb Resolve(this Region region, Document document) {
        double[] values;
        if (region.Kind == "box") values = region.Box ?? [];
        else {
            var element = region.UniqueId is { Length: > 0 } ? document.GetElement(region.UniqueId) : null;
            if (!(region.Kind == "room" && element is Autodesk.Revit.DB.Architecture.Room
                  || region.Kind == "space" && element is Autodesk.Revit.DB.Mechanical.Space))
                throw new ArgumentException("Region must name a room or space by UniqueId, or an explicit box.");
            using var bounds = element!.get_BoundingBox(null) ?? throw new ArgumentException("Region has no bounding box.");
            using var xf = bounds.Transform;
            var box = SpaceAcquisitionStore.FrameOf(xf).Bounds(bounds.Min.AsVector(), bounds.Max.AsVector());
            values = [box.MinX, box.MinY, box.MinZ, box.MaxX, box.MaxY, box.MaxZ];
        }
        if (values.Length != 6 || values.Any(v => double.IsNaN(v) || double.IsInfinity(v))
            || values[0] >= values[3] || values[1] >= values[4] || values[2] >= values[5])
            throw new ArgumentException("Region box needs six finite bounds with positive extent.");
        return new Aabb(values[0], values[1], values[2], values[3], values[4], values[5]);
    }
}
