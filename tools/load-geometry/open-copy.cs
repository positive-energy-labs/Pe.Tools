using Newtonsoft.Json.Linq;

var file = Arg<string>("copy");
var links = (JObject)Input["links"]!;
var shared = BasicFileInfo.Extract(file).IsWorkshared;
var options = new OpenOptions { DetachFromCentralOption = shared ? DetachFromCentralOption.DetachAndPreserveWorksets : DetachFromCentralOption.DoNotDetach };
if (shared) options.SetOpenWorksetsConfiguration(new WorksetConfiguration(WorksetConfigurationOption.CloseAllWorksets));
var d = app.Application.OpenDocumentFile(ModelPathUtils.ConvertUserVisiblePathToModelPath(file), options);
var loaded = new List<object>();
foreach (var type in new FilteredElementCollector(d).OfClass(typeof(RevitLinkType)).Cast<RevitLinkType>().ToList()) {
    var copy = links.Properties().FirstOrDefault(p => type.Name.Contains(p.Name, StringComparison.OrdinalIgnoreCase))?.Value.ToString();
    if (copy is null) continue;
    using var open = new WorksetConfiguration(WorksetConfigurationOption.OpenAllWorksets);
    loaded.Add(new { type.Name, result = type.LoadFrom(ModelPathUtils.ConvertUserVisiblePathToModelPath(copy), open).LoadResult.ToString() });
}
var instances = new FilteredElementCollector(d).OfClass(typeof(RevitLinkInstance)).Cast<RevitLinkInstance>()
    .Select(i => new { i.Name, document = i.GetLinkDocument()?.PathName }).ToList();
Result(new { title = d.Title, loaded, instances });
