using Newtonsoft.Json.Linq;

var file = Arg<string>("copy");
var d = app.Application.Documents.Cast<Document>().First(x => !x.IsLinked && x.Title.StartsWith(Path.GetFileNameWithoutExtension(file)));
var type = new FilteredElementCollector(d).OfClass(typeof(FilledRegionType)).FirstElementId();
using var transaction = new Transaction(d, "Draw rooms typed from a plan");
transaction.Start();
var drawn = 0;
foreach (var (view, rooms) in ((JObject)Input["rooms"]!).Properties().Select(p => ((ViewPlan)d.GetElement(p.Name), (JObject)p.Value)))
    foreach (var (name, points) in rooms.Properties().Select(p => (p.Name, p.Value.ToObject<double[][]>()!))) {
        var at = points.Select(p => new XYZ(p[0], p[1], view.GenLevel.ProjectElevation)).ToList();
        var loop = CurveLoop.Create(at.Select((p, i) => (Curve)Line.CreateBound(p, at[(i + 1) % at.Count])).ToList());
        FilledRegion.Create(d, type, view.Id, [loop]).get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS).Set(name);
        drawn++;
    }
transaction.Commit();
Result(new { drawn });
