using Autodesk.Revit.DB.Electrical;
using Autodesk.Revit.DB.Mechanical;
using Autodesk.Revit.DB.Plumbing;
using Pe.Revit.Extensions.FamDocument;
using Pe.Revit.FamilyFoundry.Capture;
using Pe.Shared.RevitData.Families;

namespace Pe.Revit.FamilyFoundry.Operations;

public sealed class MakeConnectors((string Slug, FamilyModelConnector Spec)[] connectors, FamilyModel model) : DocOperation<DefaultOperationSettings>(new DefaultOperationSettings()) {

    public override string Description => $"Create {connectors.Length} connectors: {string.Join(", ", connectors.Select(c => c.Slug))}";

    public override OperationLog Execute(FamilyDocument doc, FamilyProcessingContext ctx, OperationContext g) {
        var logs = new List<LogEntry>();
        FamilyModelCapturer? capture = null;
        foreach (var (slug, spec) in connectors) {
            try {
                var onLine = spec.On.StartsWith("line:", StringComparison.Ordinal);
                var (reference, plane) = onLine ? FamilyRefs.LineEnd(doc, spec.On) : FamilyRefs.Resolve(doc, spec.On);
                var normal = plane.Normal.Normalize();
                var at = spec.At.Select(entry => FamilyRefs.Resolve(doc, entry)).ToList();
                var center = onLine ? plane.Origin : FamilyRefs.Intersect(plane, at[0].Plane, at[1].Plane);
                var face = spec.Domain is not (ConnectorDomain.Duct or ConnectorDomain.Pipe) || Stubless(model, slug, spec) ? null
                    : onLine ? LineStub(doc, spec)
                    : StubFace(capture ??= new FamilyModelCapturer(doc), model, slug, spec, plane, center);
                if (face is not null) reference = face.Reference;
                var connector = spec.Domain switch {
                    ConnectorDomain.Duct => ConnectorElement.CreateDuctConnector(doc, Revit<ConnectorSystemType, DuctSystemType>(spec.SystemType),
                        spec.Shape == ConnectorShape.Rectangular ? ConnectorProfileType.Rectangular : spec.Shape == ConnectorShape.Oval ? ConnectorProfileType.Oval : ConnectorProfileType.Round, reference),
                    ConnectorDomain.Pipe => ConnectorElement.CreatePipeConnector(doc, Revit<ConnectorSystemType, PipeSystemType>(spec.SystemType), reference),
                    ConnectorDomain.Electrical => ConnectorElement.CreateElectricalConnector(doc, Revit<ConnectorSystemType, ElectricalSystemType>(spec.SystemType), reference),
                    ConnectorDomain.CableTray => ConnectorElement.CreateCableTrayConnector(doc, reference),
                    _ => ConnectorElement.CreateConduitConnector(doc, reference)
                };
                doc.Document.Regenerate();

                if (face is null && !onLine) ElementTransformUtils.MoveElement(doc, connector.Id, center - connector.Origin);
                if (connector.CoordinateSystem.BasisZ.DotProduct(normal) < 0) connector.FlipDirection();
                doc.Document.Regenerate();
                if (connector.Shape == ConnectorProfileType.Rectangular) Orient(doc, connector, normal, onLine ? plane.XVec : null);
                if (onLine && connector.Origin.DistanceTo(center) > 1e-4)
                    throw new InvalidOperationException($"Connector '{slug}' did not land on the end of its reference line ({spec.On}).");
                if (face is null && !onLine) Lock(doc, connector, spec.At, at);

                Size(connector, BuiltInParameter.CONNECTOR_DIAMETER, spec.Diameter, doc, slug, logs);
                Size(connector, BuiltInParameter.CONNECTOR_WIDTH, spec.Width, doc, slug, logs);
                Size(connector, BuiltInParameter.CONNECTOR_HEIGHT, spec.Height, doc, slug, logs);
                if (spec.FlowDirection is { } fd && (connector.get_Parameter(BuiltInParameter.RBS_DUCT_FLOW_DIRECTION_PARAM) ?? connector.get_Parameter(BuiltInParameter.RBS_PIPE_FLOW_DIRECTION_PARAM))?.Set((int)Revit<FlowDirection, FlowDirectionType>(fd)) != true)
                    throw new InvalidOperationException($"Connector '{slug}' could not set flow direction '{fd}'.");
                if (spec.FlowConfiguration is { } fc) {
                    var (parameter, value) = spec.Domain switch {
                        ConnectorDomain.Duct => (connector.get_Parameter(BuiltInParameter.RBS_DUCT_FLOW_CONFIGURATION_PARAM),
                            (int)Revit<FlowConfiguration, DuctFlowConfigurationType>(fc)),
                        ConnectorDomain.Pipe => (connector.get_Parameter(BuiltInParameter.RBS_PIPE_FLOW_CONFIGURATION_PARAM),
                            (int)Revit<FlowConfiguration, PipeFlowConfigurationType>(fc)),
                        _ => throw new InvalidOperationException($"{spec.Domain} connectors do not support flow configuration.")
                    };
                    if (parameter?.Set(value) != true)
                        throw new InvalidOperationException($"Connector '{slug}' could not set flow configuration '{fc}'.");
                    doc.Document.Regenerate();
                }
                if (spec.LossMethod is { } lm && (spec.Domain == ConnectorDomain.Pipe
                        ? connector.get_Parameter(BuiltInParameter.RBS_PIPE_FITTING_LOSS_METHOD_PARAM)?.Set((int)Revit<LossMethod, PipeLossMethodType>(lm))
                        : connector.get_Parameter(BuiltInParameter.RBS_DUCT_FITTING_LOSS_METHOD_PARAM)?.Set((int)Revit<LossMethod, DuctLossMethodType>(lm))) != true)
                    throw new InvalidOperationException($"Connector '{slug}' could not set loss method '{lm}'.");
                if (spec.Angle is { } angle) {
                    var slot = connector.get_Parameter(BuiltInParameter.CONNECTOR_ANGLE)
                               ?? throw new InvalidOperationException($"Connector '{slug}' has no Angle parameter for '{angle.Text}'.");
                    if (angle.Parameter is { } driver) {
                        if (!doc.FamilyManager.CanElementParameterBeAssociated(slot))
                            throw new InvalidOperationException($"Connector '{slug}' Angle cannot be associated to '{driver}'.");
                        FamilyRefs.Associate(doc, slot, driver, logs, slug);
                    } else if (!slot.Set(angle.Degrees!.Value * Math.PI / 180))
                        throw new InvalidOperationException($"Connector '{slug}' could not set angle '{angle.Text}'.");
                }
                foreach (var (target, source) in spec.Associate ?? []) {
                    var p = (spec.Domain == ConnectorDomain.Pipe && target == "Fixture Units"
                        ? connector.get_Parameter(BuiltInParameter.RBS_PIPE_FIXTURE_UNITS_PARAM)
                        : connector.LookupParameter(target))
                        ?? throw new InvalidOperationException($"Connector has no parameter '{target}'.");
                    FamilyRefs.Associate(doc, p, source, logs, slug);
                }
                logs.Add(new LogEntry(slug).Success($"{spec.Domain} {spec.SystemType} on {spec.On} at {string.Join(" × ", spec.At)}."));
            } catch (Exception ex) { logs.Add(new LogEntry(slug).Error(ex)); }
        }
        return new OperationLog(this.Name, logs);
    }

    public static bool Stubless(FamilyModel model, string slug, FamilyModelConnector spec) =>
        spec.On.StartsWith("line:", StringComparison.Ordinal)
            ? !model.RefPlanes.ContainsKey(spec.On[5..Math.Max(5, spec.On.LastIndexOf('.'))] + ".w1")
            : FamilyModelMacros.StubOf(model, slug, spec) is null;

    private static PlanarFace StubFace(FamilyModelCapturer capture, FamilyModel model, string slug, FamilyModelConnector spec, Plane on, XYZ center) {
        var key = FamilyModelMacros.StubOf(model, slug, spec) ?? throw new InvalidOperationException($"Connector '{slug}' has no stub form in the model.");
        var stub = capture.FindElements(model.Forms[key]).OfType<Extrusion>().Single();
        var face = MakeForms.FaceOn(stub.Document, stub, on) ?? throw new InvalidOperationException($"Connector '{slug}': its stub form '{key}' has no face on {spec.On}.");
        return face.Evaluate((face.GetBoundingBox().Min + face.GetBoundingBox().Max) * 0.5).DistanceTo(center) < 1e-4 ? face
            : throw new InvalidOperationException($"Connector '{slug}': its stub form '{key}' is not centred on {string.Join(" × ", spec.At)}.");
    }

    private static PlanarFace LineStub(FamilyDocument doc, FamilyModelConnector spec) {
        var name = spec.On[5..spec.On.LastIndexOf('.')];
        var line = FamilyRefs.FindRefLine(doc, name) ?? throw new InvalidOperationException($"Reference line '{name}' is not in this family.");
        var curve = (Line)line.GeometryCurve;
        var (start, end, along) = (curve.GetEndPoint(0), curve.GetEndPoint(1), curve.Direction);
        var axis = line.SketchPlane.GetPlane().Normal.Normalize();
        var across = axis.CrossProduct(along).Normalize();
        var half = FamilyRefs.Feet(doc, spec.Height!.Value) / 2;
        var widthPlanes = new[] { ".w1", ".w2" }.Select(suffix => FamilyRefs.Resolve(doc, name + suffix)).ToList();

        var corners = new[] { start + (across * half), end + (across * half), end - (across * half), start - (across * half) };
        var loop = new CurveArray();
        for (var i = 0; i < 4; i++) loop.Append(Line.CreateBound(corners[i], corners[(i + 1) % 4]));
        var profile = new CurveArrArray();
        profile.Append(loop);
        var sketch = SketchPlane.Create(doc, FamilyRefs.LineOwnPlane(doc, line));
        var support = sketch.GetPlane();
        var caps = widthPlanes.Select(p => support.Normal.DotProduct(p.Plane.Origin - support.Origin)).OrderBy(offset => offset).ToList();
        var stub = doc.Document.FamilyCreate.NewExtrusion(true, profile, sketch, caps[1] - caps[0]);
        stub.StartOffset = caps[0];
        stub.EndOffset = caps[1];
        doc.Document.Regenerate();

        var sides = stub.Sketch.GetAllElements().Select(id => doc.Document.GetElement(id)).OfType<ModelCurve>().ToList();
        Reference Side(int i) => sides.OrderBy(side => side.GeometryCurve.Evaluate(0.5, true).DistanceTo((corners[i] + corners[(i + 1) % 4]) / 2)).First().GeometryCurve.Reference;
        var view = FamilyRefs.ViewFor(doc, null, axis);
        FamilyRefs.Align(doc, view, FamilyRefs.LineEnd(doc, $"line:{name}.end").Reference, Side(1));
        FamilyRefs.Align(doc, view, FamilyRefs.LineEnd(doc, $"line:{name}.start").Reference, Side(3));
        Dimension Across(params Reference[] references) {
            var array = new ReferenceArray();
            foreach (var reference in references) array.Append(reference);
            return doc.Document.FamilyCreate.NewLinearDimension(view, Line.CreateBound(start - across, start + across), array);
        }
        Across(Side(0), curve.Reference, Side(2)).AreSegmentsEqual = true;
        var height = Across(Side(0), Side(2));
        doc.Document.Regenerate();
        if (spec.Height.Value.Parameter is { } label) doc.LabelDimensions([(height, FamilyRefs.Param(doc, label))]);
        else height.IsLocked = true;
        doc.Document.Regenerate();

        IEnumerable<PlanarFace> Faces() => stub.get_Geometry(new Options { ComputeReferences = true }).OfType<Solid>().SelectMany(solid => solid.Faces.OfType<PlanarFace>());
        var capView = FamilyRefs.ViewFor(doc, null, Math.Abs(axis.Z) > 0.95 ? XYZ.BasisX : XYZ.BasisZ);
        foreach (var (reference, plane) in widthPlanes)
            FamilyRefs.Align(doc, capView, reference, Faces().First(f => Math.Abs(Math.Abs(f.FaceNormal.DotProduct(axis)) - 1) < 1e-6 && Math.Abs(axis.DotProduct(f.Origin - plane.Origin)) < 1e-6).Reference);
        doc.Document.Regenerate();
        return Faces().First(f => f.FaceNormal.DotProduct(((Line)line.GeometryCurve).Direction) > 1 - 1e-6);
    }

    private static void Lock(FamilyDocument doc, ConnectorElement connector, IReadOnlyList<string> names, IReadOnlyList<(Reference Reference, Plane Plane)> at) {
        var views = new FilteredElementCollector(doc).OfClass(typeof(View)).Cast<View>()
            .Where(v => !v.IsTemplate && v.ViewType is ViewType.Elevation or ViewType.FloorPlan or ViewType.CeilingPlan).ToList();
        var free = new List<string> { ":1", ":2" };
        for (var i = 0; i < at.Count; i++) {
            var plane = at[i].Reference;
            var locked = free.FirstOrDefault(sub => {
                var centre = Reference.ParseFromStableRepresentation(doc, connector.UniqueId + sub);
                return views.Any(view => {
                    try { _ = doc.Document.FamilyCreate.NewAlignment(view, plane, centre); return true; } catch { return false; }
                });
            }) ?? throw new InvalidOperationException($"Connector could not be locked to '{names[i]}'; it would stay behind when that plane moves.");
            _ = free.Remove(locked);
        }
    }

    private static void Orient(FamilyDocument doc, ConnectorElement connector, XYZ normal, XYZ? axis) {
        var width = axis ?? (Math.Abs(normal.Z) > 0.95 ? XYZ.BasisX : normal.CrossProduct(XYZ.BasisZ).Normalize());
        if (Math.Abs(connector.CoordinateSystem.BasisX.DotProduct(width)) > 0.5) return;
        ElementTransformUtils.RotateElement(doc, connector.Id, Line.CreateUnbound(connector.Origin, normal), Math.PI / 2);
        doc.Document.Regenerate();
    }

    private static TRevit Revit<TContract, TRevit>(TContract value) where TContract : struct, Enum where TRevit : struct, Enum =>
        Enum.TryParse<TRevit>(ConnectorRevitNames.RevitName(value), out var revit) ? revit
        : throw new InvalidOperationException($"{typeof(TContract).Name}.{value} has no Revit {typeof(TRevit).Name}.");

    private static void Size(ConnectorElement connector, BuiltInParameter bip, PortableLength? length, FamilyDocument doc, string key, List<LogEntry> logs) {
        if (length is not { } l || connector.get_Parameter(bip) is not { } p) return;
        if (l.IsParameter) FamilyRefs.Associate(doc, p, l.Parameter!, logs, key);
        else _ = p.Set(l.Feet!.Value);
    }
}
