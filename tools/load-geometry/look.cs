var file = Arg<string>("copy");
var info = BasicFileInfo.Extract(file);
var options = new OpenOptions { DetachFromCentralOption = info.IsWorkshared ? DetachFromCentralOption.DetachAndPreserveWorksets : DetachFromCentralOption.DoNotDetach };
if (info.IsWorkshared) options.SetOpenWorksetsConfiguration(new WorksetConfiguration(WorksetConfigurationOption.CloseAllWorksets));
var d = app.Application.OpenDocumentFile(ModelPathUtils.ConvertUserVisiblePathToModelPath(file), options);
try {
    var regions = new FilteredElementCollector(d).OfClass(typeof(FilledRegion)).Cast<FilledRegion>()
        .Where(r => d.GetElement(r.OwnerViewId) is ViewPlan)
        .GroupBy(r => r.OwnerViewId).Select(g => new { view = d.GetElement(g.Key).Name, uid = d.GetElement(g.Key).UniqueId, level = ((ViewPlan)d.GetElement(g.Key)).GenLevel?.Name,
            types = g.GroupBy(r => d.GetElement(r.GetTypeId())?.Name).Select(t => $"{t.Key} x{t.Count()}").ToList(),
            sqft = Math.Round(g.Sum(r => r.get_Parameter(BuiltInParameter.HOST_AREA_COMPUTED)?.AsDouble() ?? 0)) }).Where(v => v.sqft > 50).OrderByDescending(v => v.sqft).ToList();
    var links = new FilteredElementCollector(d).OfClass(typeof(RevitLinkInstance)).Cast<RevitLinkInstance>().Select(i => new {
        id = i.Id.Value, type = d.GetElement(i.GetTypeId())?.Name, attachment = (d.GetElement(i.GetTypeId()) as RevitLinkType)?.AttachmentType.ToString(), status = (d.GetElement(i.GetTypeId()) as RevitLinkType)?.GetLinkedFileStatus().ToString(),
        file = ExternalFileUtils.IsExternalFileReference(d, i.GetTypeId()), workset = info.IsWorkshared ? d.GetWorksetTable().GetWorkset(i.WorksetId)?.Name : null }).ToList();
    var spatial = new FilteredElementCollector(d).OfClass(typeof(SpatialElement)).Cast<SpatialElement>().GroupBy(s => s.Category?.Name).Select(g => $"{g.Key} {g.Count(s => s.Area > 0)}/{g.Count()}").ToList();
    var blobs = d.ProjectInformation.Parameters.Cast<Parameter>().Where(p => p?.Definition is not null && p.StorageType == StorageType.String && p.AsString() is { Length: > 100 }).Select(p => new { p.Definition.Name, size = p.AsString().Length }).ToList();
    var plans = new FilteredElementCollector(d).OfClass(typeof(ViewPlan)).Cast<ViewPlan>().Where(v => !v.IsTemplate && v.GenLevel is not null && v.ViewType == ViewType.FloorPlan)
        .Select(v => new { v.Name, uid = v.UniqueId, level = v.GenLevel.Name, z = Math.Round(v.GenLevel.ProjectElevation, 2), phase = v.get_Parameter(BuiltInParameter.VIEW_PHASE)?.AsValueString() }).ToList();
    var rooms = new FilteredElementCollector(d).OfClass(typeof(SpatialElement)).OfType<Autodesk.Revit.DB.Architecture.Room>().Where(r => r.Area > 0)
        .GroupBy(r => new { level = r.Level?.Name, phase = r.get_Parameter(BuiltInParameter.ROOM_PHASE)?.AsValueString() }).Select(g => new { g.Key.level, g.Key.phase, count = g.Count(), sqft = Math.Round(g.Sum(r => r.Area)) }).ToList();
    Result(new { title = d.Title, central = info.CentralPath, regions, links, spatial, blobs, plans, rooms });
} finally { d.Close(false); }
