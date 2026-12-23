using Newtonsoft.Json.Linq;

var file = Arg<string>("copy");
var allowed = (JObject)Input["links"]!;
var path = ModelPathUtils.ConvertUserVisiblePathToModelPath(file);
var info = BasicFileInfo.Extract(file);
var rows = new List<object>();
if (TransmissionData.ReadTransmissionData(path) is { } sent) {
    foreach (var id in sent.GetAllExternalFileReferenceIds()) {
        var reference = sent.GetLastSavedReferenceData(id);
        var was = ModelPathUtils.ConvertModelPathToUserVisiblePath(reference.GetPath());
        var copy = allowed.Properties().FirstOrDefault(p => was.Contains(p.Name, StringComparison.OrdinalIgnoreCase))?.Value.ToString();
        var nowhere = Path.Combine(Path.GetDirectoryName(file)!, "switched-off" + Path.GetExtension(was));
        if (copy is null) sent.SetDesiredReferenceData(id, ModelPathUtils.ConvertUserVisiblePathToModelPath(nowhere), PathType.Absolute, false);
        else sent.SetDesiredReferenceData(id, ModelPathUtils.ConvertUserVisiblePathToModelPath(copy), PathType.Absolute, true);
        rows.Add(new { id = id.Value, kind = reference.ExternalFileReferenceType.ToString(), was, status = reference.GetLinkedFileStatus().ToString(), now = copy });
    }
    sent.IsTransmitted = true;
    TransmissionData.WriteTransmissionData(path, sent);
}
Result(new { savedIn = info.Format, workshared = info.IsWorkshared, references = rows });
