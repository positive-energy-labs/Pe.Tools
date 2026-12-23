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
        if (was.Length == 0 || reference.PathType == PathType.Content) continue;
        var model = reference.ExternalFileReferenceType is ExternalFileReferenceType.RevitLink or ExternalFileReferenceType.CADLink or ExternalFileReferenceType.PointCloud;
        if (!model && !File.Exists(was)) continue;
        var copy = allowed.Properties().FirstOrDefault(p => was.Contains(p.Name, StringComparison.OrdinalIgnoreCase))?.Value.ToString();
        var to = copy ?? Path.Combine(Path.GetDirectoryName(file)!, "switched-off" + Path.GetExtension(was));
        try { sent.SetDesiredReferenceData(id, ModelPathUtils.ConvertUserVisiblePathToModelPath(to), PathType.Absolute, copy is not null); }
        catch (Exception ex) { throw new InvalidOperationException($"{reference.ExternalFileReferenceType} {reference.PathType} '{was}' status {reference.GetLinkedFileStatus()}: {ex.Message}"); }
        rows.Add(new { id = id.Value, kind = reference.ExternalFileReferenceType.ToString(), was, status = reference.GetLinkedFileStatus().ToString(), now = copy });
    }
    sent.IsTransmitted = true;
    TransmissionData.WriteTransmissionData(path, sent);
}
Result(new { savedIn = info.Format, workshared = info.IsWorkshared, references = rows });
