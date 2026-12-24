using Autodesk.Revit.DB;
const string Flow = "PE_M_Grd_AirFlow", Pressure = "PE_M_Fan_ExternalStaticPressure", Shown = "J2 values Pe writes";
IEnumerable<Element> All(BuiltInCategory category) => new FilteredElementCollector(doc).OfCategory(category).WhereElementIsNotElementType();
var watched = Arg<string>("watch").Split(',', StringSplitOptions.RemoveEmptyEntries).Select(id => doc.GetElement(id)).ToList();
var revit = doc.Application;
using var change = new Transaction(doc, "Fans to watch");
change.Start();
if (All(BuiltInCategory.OST_DuctTerminal).First().LookupParameter(Flow) is null) {
    var before = revit.SharedParametersFilename;
    var file = System.IO.Path.Combine(System.IO.Path.GetTempPath(), $"pe-j2-{Guid.NewGuid():N}.txt");
    System.IO.File.WriteAllText(file, "");
    try {
        revit.SharedParametersFilename = file;
        var group = revit.OpenSharedParameterFile().Groups.Create("Fans");
        void Bind(string name, ForgeTypeId spec, BuiltInCategory category) {
            var categories = revit.Create.NewCategorySet();
            categories.Insert(Category.GetCategory(doc, category));
            doc.ParameterBindings.Insert(group.Definitions.Create(new ExternalDefinitionCreationOptions(name, spec)),
                revit.Create.NewInstanceBinding(categories), GroupTypeId.Mechanical);
        }
        Bind(Flow, SpecTypeId.AirFlow, BuiltInCategory.OST_DuctTerminal);
        Bind(Pressure, SpecTypeId.HvacPressure, BuiltInCategory.OST_MechanicalEquipment);
    } finally {
        revit.SharedParametersFilename = before;
        System.IO.File.Delete(file);
    }
    doc.Regenerate();
}
void Fill(BuiltInCategory category, string name, double value, ForgeTypeId unit) {
    foreach (var element in All(category))
        if (element.LookupParameter(name) is { HasValue: false } empty) empty.Set(UnitUtils.ConvertToInternalUnits(value, unit));
}
Fill(BuiltInCategory.OST_DuctTerminal, Flow, 100, UnitTypeId.CubicFeetPerMinute);
Fill(BuiltInCategory.OST_MechanicalEquipment, Pressure, 0.5, UnitTypeId.InchesOfWater60DegreesFahrenheit);
ViewSchedule? schedule = null;
if (watched.Count > 0) {
    foreach (var element in All(BuiltInCategory.OST_DuctTerminal).Concat(All(BuiltInCategory.OST_MechanicalEquipment)))
        if (element.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS) is { } comment && comment.AsString() == "J2") comment.Set("");
    foreach (var element in watched) {
        element.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS).Set("J2");
        element.LookupParameter(Flow)?.Set(UnitUtils.ConvertToInternalUnits(100, UnitTypeId.CubicFeetPerMinute));
        element.LookupParameter(Pressure)?.Set(UnitUtils.ConvertToInternalUnits(0.5, UnitTypeId.InchesOfWater60DegreesFahrenheit));
    }
    schedule = new FilteredElementCollector(doc).OfClass(typeof(ViewSchedule)).Cast<ViewSchedule>().FirstOrDefault(view => view.Name == Shown);
    if (schedule is null) {
        schedule = ViewSchedule.CreateSchedule(doc, ElementId.InvalidElementId);
        schedule.Name = Shown;
        var fields = schedule.Definition.GetSchedulableFields().ToLookup(field => field.GetName(doc));
        foreach (var name in new[] { "Family and Type", "Mark", Flow, Pressure, "Comments" })
            if (fields[name].FirstOrDefault() is { } field) schedule.Definition.AddField(field);
        var comments = Enumerable.Range(0, schedule.Definition.GetFieldCount()).Select(schedule.Definition.GetField).Single(field => field.GetName() == "Comments");
        schedule.Definition.AddFilter(new ScheduleFilter(comments.FieldId, ScheduleFilterType.Equal, "J2"));
    }
}
change.Commit();
Result(new { schedule = schedule?.UniqueId });
