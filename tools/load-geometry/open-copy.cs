using Newtonsoft.Json.Linq;

var file = Arg<string>("copy");
var links = (JObject)Input["links"]!;
var shared = BasicFileInfo.Extract(file).IsWorkshared;
var options = new OpenOptions { DetachFromCentralOption = shared ? DetachFromCentralOption.DetachAndPreserveWorksets : DetachFromCentralOption.DoNotDetach };
if (shared) options.SetOpenWorksetsConfiguration(new WorksetConfiguration(WorksetConfigurationOption.CloseAllWorksets));
var d = app.Application.OpenDocumentFile(ModelPathUtils.ConvertUserVisiblePathToModelPath(file), options);
if (shared && links.Count == 0) {
    var types = new FilteredElementCollector(d).OfClass(typeof(RevitLinkType)).ToList();
    var live = types.Where(t => !ExternalFileUtils.IsExternalFileReference(d, t.Id)).Select(t => t.Id).ToHashSet();
    var shut = new FilteredElementCollector(d).OfClass(typeof(RevitLinkInstance)).Where(i => live.Contains(i.GetTypeId())).Concat(types.Where(t => live.Contains(t.Id))).Select(e => e.WorksetId).ToHashSet();
    var own = new FilteredWorksetCollector(d).OfKind(WorksetKind.UserWorkset).Where(w => !shut.Contains(w.Id)).Select(w => w.Id).ToList();
    d.Close(false);
    var worksets = new WorksetConfiguration(WorksetConfigurationOption.CloseAllWorksets);
    worksets.Open(own);
    options.SetOpenWorksetsConfiguration(worksets);
    d = app.Application.OpenDocumentFile(ModelPathUtils.ConvertUserVisiblePathToModelPath(file), options);
    if (app.Application.Documents.Cast<Document>().FirstOrDefault(o => o.IsLinked) is { } linked) throw new InvalidOperationException($"A link loaded: {linked.PathName}");
}
var placed = new List<object>();
var were = new FilteredElementCollector(d).OfClass(typeof(RevitLinkInstance)).Cast<RevitLinkInstance>().ToList();
ElementId home = ElementId.InvalidElementId;
foreach (var (part, copy) in links.Properties().Select(p => (p.Name, p.Value.ToString()))) {
    using var transaction = new Transaction(d, "Place a local copy of a closed link");
    transaction.Start();
    if (shared && placed.Count == 0) d.GetWorksetTable().SetActiveWorksetId(Workset.Create(d, "local link copies").Id);
    using var linking = new RevitLinkOptions(false);
    var type = RevitLinkType.Create(d, ModelPathUtils.ConvertUserVisiblePathToModelPath(copy), linking);
    foreach (var was in were.Where(i => i.Name.Contains(part, StringComparison.OrdinalIgnoreCase))) {
        var target = was.GetTotalTransform();
        var now = RevitLinkInstance.Create(d, type.ElementId, ImportPlacement.Origin);
        using var axis = Line.CreateBound(XYZ.Zero, XYZ.BasisZ);
        var turn = Math.Atan2(target.BasisX.Y, target.BasisX.X);
        if (Math.Abs(turn) > 1e-12) ElementTransformUtils.RotateElement(d, now.Id, axis, turn);
        d.Regenerate();
        ElementTransformUtils.MoveElement(d, now.Id, target.Origin - now.GetTotalTransform().Origin);
        d.Regenerate();
        var got = now.GetTotalTransform();
        placed.Add(new { was = was.Name, load = type.LoadResult.ToString(), document = now.GetLinkDocument()?.PathName, turnDegrees = turn * 180 / Math.PI,
            off = got.Origin.DistanceTo(target.Origin) + got.BasisX.DistanceTo(target.BasisX) });
    }
    transaction.Commit();
}
Result(new { title = d.Title, placed });
