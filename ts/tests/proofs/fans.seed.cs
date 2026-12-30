using Autodesk.Revit.DB;
string flow = Arg<string>("flow"), pressure = Arg<string>("pressure");
var revit = doc.Application;
var before = revit.SharedParametersFilename;
IEnumerable<Element> All(BuiltInCategory category) => new FilteredElementCollector(doc).OfCategory(category).WhereElementIsNotElementType();
var builtIn = All(BuiltInCategory.OST_DuctTerminal).Concat(All(BuiltInCategory.OST_MechanicalEquipment))
    .SelectMany(element => element.Parameters.Cast<Parameter>()).Select(parameter => parameter.Definition?.Name ?? "")
    .Where(name => name.Contains("PE_")).Distinct().ToList();
var filled = new Dictionary<string, int>();
void Fill(BuiltInCategory category, string name, double value, ForgeTypeId unit) => filled[name] = All(category)
    .Select(element => element.LookupParameter(name)).Count(empty => empty is { HasValue: false, IsReadOnly: false } && empty.Set(UnitUtils.ConvertToInternalUnits(value, unit)));
var file = System.IO.Path.Combine(System.IO.Path.GetTempPath(), $"pe-fans-{Guid.NewGuid():N}.txt");
System.IO.File.WriteAllText(file, "");
using var change = new Transaction(doc, "Give the fans something to write");
change.Start();
try {
    revit.SharedParametersFilename = file;
    var group = revit.OpenSharedParameterFile().Groups.Create("Fans");
    void Bind(string name, ForgeTypeId spec, BuiltInCategory category) {
        var categories = revit.Create.NewCategorySet();
        categories.Insert(Category.GetCategory(doc, category));
        doc.ParameterBindings.Insert(group.Definitions.Create(new ExternalDefinitionCreationOptions(name, spec)),
            revit.Create.NewInstanceBinding(categories), GroupTypeId.Mechanical);
    }
    Bind(flow, SpecTypeId.AirFlow, BuiltInCategory.OST_DuctTerminal);
    Bind(pressure, SpecTypeId.HvacPressure, BuiltInCategory.OST_MechanicalEquipment);
} finally {
    revit.SharedParametersFilename = before;
    System.IO.File.Delete(file);
}
doc.Regenerate();
Fill(BuiltInCategory.OST_DuctTerminal, flow, 100, UnitTypeId.CubicFeetPerMinute);
Fill(BuiltInCategory.OST_MechanicalEquipment, pressure, 0.5, UnitTypeId.InchesOfWater60DegreesFahrenheit);
change.Commit();
Result(new { builtIn, flows = filled[flow], pressures = filled[pressure], restored = revit.SharedParametersFilename == before });
