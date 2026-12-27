public sealed class Heal : PeScriptContainer
{
    public override void Execute()
    {
        var edits = Arg<Newtonsoft.Json.Linq.JArray>("edits");
        var prepared = edits.Select(edit => {
            var uniqueId = (string)edit["uniqueId"];
            var pipe = doc.GetElement(uniqueId) as Autodesk.Revit.DB.Plumbing.Pipe;
            if (pipe == null) throw new Exception("A pipe is no longer in the model: " + uniqueId);
            var name = pipe.Name + " " + pipe.Id;
            var diameter = (double)edit["diameter"];
            var expected = (double)edit["expected"];
            if (double.IsNaN(diameter) || double.IsInfinity(diameter) || diameter <= 0)
                throw new Exception("The diameter must be above 0 mm: " + name);
            var parameter = pipe.get_Parameter(BuiltInParameter.RBS_PIPE_DIAMETER_PARAM);
            if (parameter == null || parameter.IsReadOnly)
                throw new Exception("Revit does not allow a new diameter on this pipe: " + name);
            if (Math.Abs(parameter.AsDouble() * 304.8 - expected) > 0.11)
                throw new Exception("The diameter changed after it was read: " + name);
            return new { pipe, name, parameter, diameter, expected };
        }).ToList();
        Transact("Apply pipe diameters", () => {
            foreach (var edit in prepared)
            {
                ThrowIfCancelled();
                if (!edit.parameter.Set(edit.diameter / 304.8))
                    throw new Exception("Revit refused the diameter: " + edit.name);
            }
            doc.Regenerate();
            foreach (var edit in prepared)
                if (Math.Abs(edit.parameter.AsDouble() * 304.8 - edit.diameter) > 0.11)
                    throw new Exception("Revit did not keep the diameter: " + edit.name);
        });
        Result(new {
            rows = prepared.Select(edit => new {
                uniqueId = edit.pipe.UniqueId, name = edit.name,
                before = edit.expected, after = edit.parameter.AsDouble() * 304.8
            }).ToList()
        });
    }
}
