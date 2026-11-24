using Autodesk.Revit.DB.Electrical;
using Autodesk.Revit.DB.Mechanical;
using Autodesk.Revit.DB.Plumbing;
using Pe.Revit.Extensions.FamDocument;
using Pe.Shared.RevitData.Families;

namespace Pe.Revit.FamilyFoundry.Operations;

/// <summary>
///     Create connectors at the intersection of the `on` and `at` planes, constrained so they follow a family-type change.
///     A connector whose `on` is a reference line's end (`line:line-N.end`) is hosted on that end's work plane and follows
///     the line's angle and length, which is how one connector moves between faces.
///     A duct or pipe connector whose position is the centre of a solid form's face on `on` (its stub) is hosted on that
///     face and follows the stub (GROUNDING 28). Every other connector is hosted on the `on` plane and its two centre
///     references are locked to the two `at` planes.
/// </summary>
public sealed class MakeConnectors((string Slug, FamilyModelConnector Spec)[] connectors, FamilyModel model) : DocOperation<DefaultOperationSettings>(new DefaultOperationSettings()) {

    public override string Description => $"Create {connectors.Length} connectors: {string.Join(", ", connectors.Select(c => c.Slug))}";

    public override OperationLog Execute(FamilyDocument doc, FamilyProcessingContext ctx, OperationContext g) {
        var logs = new List<LogEntry>();
        foreach (var (slug, spec) in connectors) {
            try {
                // A connector on a reference line's end is positioned, faced and constrained by that line alone.
                var onLine = spec.On.StartsWith("line:", StringComparison.Ordinal);
                var (reference, plane) = onLine ? FamilyRefs.LineEnd(doc, spec.On) : FamilyRefs.Resolve(doc, spec.On);
                var normal = plane.Normal.Normalize();
                var at = spec.At.Select(entry => FamilyRefs.Resolve(doc, entry)).ToList();
                var center = onLine ? plane.Origin : FamilyRefs.Intersect(plane, at[0].Plane, at[1].Plane);
                var face = !onLine && spec.Domain is ConnectorDomain.Duct or ConnectorDomain.Pipe ? StubFace(doc, plane, center) : null;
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

    /// <summary>
    ///     The face a duct or pipe connector is hosted on: a solid extrusion's face on the `on` plane whose centre is the
    ///     connector's position. A face centred elsewhere (the cabinet side a pipe merely pierces) is not a stub: Revit
    ///     centres a face-hosted connector on its face, so hosting there would move the connector.
    /// </summary>
    private static PlanarFace? StubFace(FamilyDocument doc, Plane on, XYZ center) =>
        new FilteredElementCollector(doc).OfClass(typeof(Extrusion)).Cast<Extrusion>().Where(e => e.IsSolid)
            .Select(e => MakeForms.FaceOn(doc, e, on))
            .FirstOrDefault(f => f is not null && f.Evaluate((f.GetBoundingBox().Min + f.GetBoundingBox().Max) * 0.5).DistanceTo(center) < 1e-4);

    /// <summary>
    ///     Lock a plane-hosted connector's two centre references (stable references `:1` and `:2`, proven on the CAP air
    ///     handlers 2026-11-23) to its two `at` planes. Which reference lies along which plane is the connector's own
    ///     business, so each plane takes the first free reference Revit will align, in any plan or elevation.
    /// </summary>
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

    /// <summary>
    ///     Width runs along X on a horizontal face and horizontally on a vertical one, so height runs along Z there. On a
    ///     reference line's end it runs along the line's rotation axis, the one direction that holds at every angle. The
    ///     host face picks the connector's axes, not the caller (GROUNDING 35); width follows BasisX.
    /// </summary>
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
