using Autodesk.Revit.DB.Electrical;
using Autodesk.Revit.DB.Mechanical;
using Autodesk.Revit.DB.Plumbing;
using Pe.Revit.Loader.Documents;

namespace Pe.Revit.Space;

/// <summary>Operation-owned representation reader. Native wrappers never survive an element read.</summary>
internal sealed class Oriented(SceneBudget budget) {
    private readonly Dictionary<(string, string), LocalBox> _boxes = new();
    internal readonly Ingest.SymbolMeshes Meshes = new();
    private sealed record LocalBox(double[] Min, double[] Max);

    internal SceneOrientedBox? Link(Element element, Transform sourceToHost) {
        // Temporary ADR 0025 exception pending MAP.md Owed: disclose the link frame, never claim
        // an element frame. Full IFC geometry costs ~5 GiB per Chadds read; this envelope contains it.
        if (element is not DirectShape) return null;
        budget.Native();
        using var bounds = element.get_BoundingBox(null);
        budget.AfterNative();
        if (bounds is null) return null;
        using var local = bounds.Transform;
        using var frame = sourceToHost.Multiply(local);
        var center = frame.OfPoint((bounds.Min + bounds.Max) * 0.5);
        var half = (bounds.Max - bounds.Min) * 0.5;
        var x = frame.BasisX; var y = frame.BasisY; var z = frame.BasisZ;
        if (!UnitFrame(x, y, z) || !Finite(center.X, center.Y, center.Z, half.X, half.Y, half.Z)
            || half.X <= 0 || half.Y <= 0 || half.Z <= 0) return null;
        if (x.CrossProduct(y).DotProduct(z) < 0) z = -z;
        return new SceneOrientedBox(V(center), V(x), V(y), V(z), V(half), SceneBoxFrame.Link);
    }

    internal SceneOrientedBox? Family(Element element, Transform sourceToHost) {
        // IFC DirectShapes have identity symbol frames with already-positioned geometry. A symbol box
        // there would merely rotate the document AABB. Only a real family frame establishes orientation.
        if (element is not FamilyInstance family || family.HasModifiedGeometry()) return null;
        // Some MEP families expose only their cuffs at Medium. Use their full Fine symbol bounds.
        using var options = new Options { DetailLevel = ViewDetailLevel.Fine, ComputeReferences = false };
        budget.Geometry();
        using var geometry = family.get_Geometry(options);
        budget.AfterNative();
        if (geometry is null) return null;
        var objects = geometry.ToArray();
        try {
            if (objects.Length != 1 || objects[0] is not GeometryInstance instance) return null;
            using var placement = instance.Transform;
            using var total = family.GetTotalTransform();
            if (!placement.AlmostEqual(total)) return null;
            using var symbolId = instance.GetSymbolGeometryId();
            var key = (PeDocumentIdentity.KeyOf(element.Document).Value, symbolId.AsUniqueIdentifier());
            if (!this._boxes.TryGetValue(key, out var local)) {
                budget.Native();
                using var symbol = instance.GetSymbolGeometry();
                budget.AfterNative();
                // Nested families retain their actual geometry through the recursive mesh route.
                var nested = false;
                foreach (var child in symbol) using (child) nested |= child is GeometryInstance;
                if (nested) return null;
                using var bounds = symbol.GetBoundingBox();
                using var boxFrame = bounds.Transform;
                if (!boxFrame.IsIdentity) return null;
                local = new LocalBox(V(bounds.Min), V(bounds.Max));
                this._boxes.Add(key, local);
            }
            using var frame = sourceToHost.Multiply(total);
            var center = frame.OfPoint((P(local.Min) + P(local.Max)) * 0.5);
            var half = (P(local.Max) - P(local.Min)) * 0.5;
            var x = frame.BasisX; var y = frame.BasisY; var z = frame.BasisZ;
            if (!UnitFrame(x, y, z) || half.X <= 0 || half.Y <= 0 || half.Z <= 0) return null;
            // A reflected box is symmetric about its centre. Flip one axis to keep the wire frame right-handed.
            if (x.CrossProduct(y).DotProduct(z) < 0) z = -z;
            return new SceneOrientedBox(V(center), V(x), V(y), V(z), V(half));
        } finally { foreach (var item in objects) item.Dispose(); }
    }

    internal static SceneRun? Run(Element element, Transform transform) {
        // A tessellated centreline does not prove a swept volume. Flex and curved runs retain native meshes.
        if (element is not (Duct or Pipe or Conduit or CableTray) || element is not MEPCurve curve) return null;
        try {
            if (curve.Location is not LocationCurve location) return null;
            using (location) {
                using var line = location.Curve;
                if (line is not Line) return null;
                var localStart = line.GetEndPoint(0);
                var start = transform.OfPoint(localStart);
                var end = transform.OfPoint(line.GetEndPoint(1));
                using var manager = curve.ConnectorManager;
                using var connectors = manager.Connectors;
                var ends = connectors.Cast<Connector>().ToArray();
                try {
                    var connector = ends.Where(c => c.ConnectorType == ConnectorType.End)
                        .OrderBy(c => c.Origin.DistanceTo(localStart)).FirstOrDefault();
                    if (connector is null) return null;
                    var shape = connector.Shape switch {
                        ConnectorProfileType.Round => SceneRunShape.Round,
                        ConnectorProfileType.Rectangular => SceneRunShape.Rectangular,
                        ConnectorProfileType.Oval => SceneRunShape.Oval,
                        _ => (SceneRunShape?)null
                    };
                    if (shape is null) return null;
                    using var insParam = element.get_Parameter(BuiltInParameter.RBS_REFERENCE_INSULATION_THICKNESS);
                    var insulation = insParam?.AsDouble() ?? 0;
                    if (!Finite(insulation) || insulation < 0) return null;
                    double? width = shape == SceneRunShape.Round ? null : connector.Width + 2 * insulation;
                    double? height = shape == SceneRunShape.Round ? null : connector.Height + 2 * insulation;
                    // Pipe/conduit connectors carry nominal bore, not the physical outside size (Chadds clone).
                    // Missing outside-size data takes the native mesh route, never a nominal-size substitute.
                    double? diameter = null;
                    if (shape == SceneRunShape.Round) {
                        if (element is Pipe) {
                            using var odParam = element.get_Parameter(BuiltInParameter.RBS_PIPE_OUTER_DIAMETER);
                            diameter = odParam?.AsDouble();
                        } else if (element is Conduit) {
                            using var odParam = element.get_Parameter(BuiltInParameter.RBS_CONDUIT_OUTER_DIAM_PARAM);
                            diameter = odParam?.AsDouble();
                        } else {
                            diameter = connector.Radius * 2;
                        }
                    }
                    if (shape == SceneRunShape.Round) {
                        if (diameter is not { } outside || !Finite(outside) || outside <= 0) return null;
                        diameter = outside + 2 * insulation;
                    }
                    if (new[] { width, height, diameter }.Any(n => n is { } v && (!Finite(v) || v <= 0))) return null;
                    var tangent = (end - start).Normalize();
                    using var frame = connector.CoordinateSystem;
                    var x = transform.OfVector(frame.BasisX);
                    x = (x - tangent * x.DotProduct(tangent)).Normalize();
                    if (!Finite(start.X, start.Y, start.Z, end.X, end.Y, end.Z, x.X, x.Y, x.Z)
                        || start.DistanceTo(end) <= 1e-9 || x.GetLength() < 0.99) return null;
                    return new SceneRun(V(start), V(end), shape.Value, width, height, diameter, V(x));
                } finally { foreach (var connector in ends) connector.Dispose(); }
            }
        } catch { return null; } // No inferred frame: unsupported runs use their native mesh.
    }

    internal static Aabb Bounds(SceneOrientedBox box) {
        var c = box.Center; var h = box.HalfSize;
        double E(int i) => Math.Abs(box.AxisX[i]) * h[0] + Math.Abs(box.AxisY[i]) * h[1] + Math.Abs(box.AxisZ[i]) * h[2];
        return new Aabb(c[0] - E(0), c[1] - E(1), c[2] - E(2), c[0] + E(0), c[1] + E(1), c[2] + E(2));
    }

    internal static Aabb Bounds(SceneRun run) {
        var a = P(run.Start); var b = P(run.End); var x = P(run.CrossSectionXAxis);
        var z = (b - a).Normalize(); var y = z.CrossProduct(x).Normalize();
        var halfX = (run.DiameterFt ?? run.WidthFt)!.Value / 2;
        var halfY = (run.DiameterFt ?? run.HeightFt)!.Value / 2;
        var overdraw = Math.Min(halfX, halfY) * run.RadialOverdrawFraction;
        return Bounds(new SceneOrientedBox(V((a + b) * 0.5), V(x), V(y), V(z),
            [halfX + overdraw, halfY + overdraw, a.DistanceTo(b) / 2]));
    }

    private static bool UnitFrame(XYZ x, XYZ y, XYZ z) =>
        new[] { x, y, z }.All(v => Math.Abs(v.GetLength() - 1) < 1e-6)
        && Math.Abs(x.DotProduct(y)) < 1e-6 && Math.Abs(x.DotProduct(z)) < 1e-6 && Math.Abs(y.DotProduct(z)) < 1e-6;
    private static double[] V(XYZ v) => [v.X, v.Y, v.Z];
    private static XYZ P(IReadOnlyList<double> v) => new(v[0], v[1], v[2]);
    private static bool Finite(params double[] values) => values.All(v => !double.IsNaN(v) && !double.IsInfinity(v));
}
