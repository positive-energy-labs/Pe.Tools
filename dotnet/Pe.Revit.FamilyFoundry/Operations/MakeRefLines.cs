using Pe.Revit.Extensions.FamDocument;
using Pe.Shared.RevitData.Families;

namespace Pe.Revit.FamilyFoundry.Operations;

/// <summary>
///     Create named reference lines on a work plane from the intersection of two crossing planes, with an
///     optional labeled angular dimension from `angleFrom` (the rotation hinge, live-proven), or with the end pinned to
///     two more planes (`to`), which lets the line point any way those planes put it.
/// </summary>
public sealed class MakeRefLines((string Name, FamilyModelRefLine Spec)[] lines, FamilyModel model) : DocOperation<DefaultOperationSettings>(new DefaultOperationSettings()) {
    public override string Description => $"Create {lines.Length} reference lines: {string.Join(", ", lines.Select(l => l.Name))}";

    public override OperationLog Execute(FamilyDocument doc, FamilyProcessingContext ctx, OperationContext g) {
        var logs = new List<LogEntry>();
        var labels = new List<(Dimension, FamilyParameter)>();
        foreach (var (name, spec) in lines.OrderBy(line => int.Parse(line.Name[5..]))) {
            try {
                if (FamilyRefs.FindRefLine(doc, name) is not null) { logs.Add(new LogEntry(name).Skip("Already exists.")); continue; }
                var (_, on) = FamilyRefs.Resolve(doc, spec.On);
                var (_, a) = FamilyRefs.Resolve(doc, spec.From[0]);
                var (_, b) = FamilyRefs.Resolve(doc, spec.From[1]);
                var start = FamilyRefs.Intersect(on, a, b);
                var length = spec.Length is { } authored ? FamilyRefs.Feet(doc, authored) : 0;
                var angleFrom = spec.AngleFrom is { } af ? FamilyRefs.Resolve(doc, af).Plane : a;
                var along = on.Normal.CrossProduct(angleFrom.Normal).Normalize();
                var angle = spec.Angle is { Degrees: { } deg } ? deg * Math.PI / 180 : spec.Angle is { Parameter: { } ap } ? AngleOf(doc, ap) : 0;
                // Revit refuses an angular dimension on a line parallel to its datum, so a parameter angle of 0 or 180 is
                // drawn at 30 degrees; the label then drives the line to the parameter's value.
                if (spec.Angle is { Parameter: not null } && Math.Abs(Math.Sin(angle)) < 0.05) angle = Math.PI / 6;
                var direction = Transform.CreateRotationAtPoint(on.Normal, angle, start).OfVector(along);
                var end = spec.To is { } to ? FamilyRefs.Intersect(on, FamilyRefs.Resolve(doc, to[0]).Plane, FamilyRefs.Resolve(doc, to[1]).Plane) : start + (direction * length);
                if (end.DistanceTo(start) < 1e-6) throw new InvalidOperationException($"Reference line '{name}' has its two ends at one point; seed its from and to planes apart.");
                var sketch = FamilyRefs.SketchPlaneFor(doc, spec.On);
                var curve = doc.Document.FamilyCreate.NewModelCurve(Line.CreateBound(start, end), sketch);
                curve.ChangeToReferenceLine();
                doc.Document.Regenerate();
                var view = FamilyRefs.ViewFor(doc, null, on.Normal);
                var startReference = curve.GeometryCurve.GetEndPointReference(0);
                foreach (var from in spec.From)
                    FamilyRefs.Align(doc, view, FamilyRefs.Resolve(doc, from).Reference, startReference);
                foreach (var pin in spec.To ?? [])
                    FamilyRefs.Align(doc, view, FamilyRefs.Resolve(doc, pin).Reference, curve.GeometryCurve.GetEndPointReference(1));
                if (spec.Length?.Parameter is { } lengthLabel) {
                    var endpoints = new ReferenceArray();
                    endpoints.Append(startReference);
                    endpoints.Append(curve.GeometryCurve.GetEndPointReference(1));
                    var dimension = doc.Document.FamilyCreate.NewLinearDimension(view, (Line)curve.GeometryCurve, endpoints);
                    labels.Add((dimension, FamilyRefs.Param(doc, lengthLabel)));
                }
                if (spec.Angle is { Parameter: { } label } && spec.AngleFrom is { } fromName) {
                    var arc = Arc.Create(start, length * 0.5, 0, angle, along, on.Normal.CrossProduct(along));
                    var dim = doc.Document.FamilyCreate.NewAngularDimension(view, arc, FamilyRefs.Resolve(doc, fromName).Reference, curve.GeometryCurve.Reference);
                    labels.Add((dim, FamilyRefs.Param(doc, label)));
                }
                logs.Add(new LogEntry(name).Success($"Created on {spec.On} from {spec.From[0]} × {spec.From[1]}{(spec.To is { } pins ? $" to {pins[0]} × {pins[1]}" : "")}."));
            } catch (Exception ex) { logs.Add(new LogEntry(name).Error(ex)); }
        }
        // A line cannot be zero long. A length parameter whose formula lands after dimensions, or that a type leaves
        // blank, reads 0 on that type, so once the label binds that type has a zero-long line. Every such type takes the
        // drawn length first; the formula or the type's own value replaces it later. This is its own cause, beside the
        // row clobber LabelDimensions repairs: with that repair in, a CAP spec whose line length is a formula parameter
        // still left 27 type cells holding another type's row without this seed, and converged with it (2026-11-23).
        // Plane dimensions need no such seed: two planes may meet, and the pinned-line CAP specs converge without one.
        var fm = doc.FamilyManager;
        var current = fm.CurrentType;
        foreach (var (dimension, parameter) in labels.Where(l => l.Item1.DimensionShape == DimensionShape.Linear && string.IsNullOrEmpty(l.Item2.Formula)))
            foreach (var type in fm.Types.Cast<FamilyType>().Where(t => !(t.AsDouble(parameter) > 1e-9)).ToList()) {
                fm.CurrentType = type;
                fm.Set(parameter, dimension.Value ?? 1.0);
            }
        if (current is not null && fm.CurrentType?.Name != current.Name) fm.CurrentType = current;
        doc.LabelDimensions(labels);
        return new OperationLog(this.Name, logs);
    }

    private static double AngleOf(FamilyDocument doc, string parameter) {
        var p = FamilyRefs.Param(doc, parameter);
        var t = doc.FamilyManager.CurrentType;
        return t is not null && t.HasValue(p) ? t.AsDouble(p) ?? 0 : 0;
    }
}
