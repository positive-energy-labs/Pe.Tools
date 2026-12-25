using Autodesk.Revit.DB;

BuiltInCategory[] candidates = [BuiltInCategory.OST_MechanicalEquipment, BuiltInCategory.OST_DuctTerminal, BuiltInCategory.OST_PlumbingFixtures,
    BuiltInCategory.OST_Doors, BuiltInCategory.OST_Windows, BuiltInCategory.OST_LightingFixtures, BuiltInCategory.OST_Furniture];
var (category, elements) = candidates.Select(c => (c, new FilteredElementCollector(doc).OfCategory(c).WhereElementIsNotElementType()
        .Where(e => e.GroupId == ElementId.InvalidElementId && e.get_Parameter(BuiltInParameter.ALL_MODEL_MARK) is { IsReadOnly: false }).ToList()))
    .First(found => found.Item2.Count >= 4);
var neverSet = elements.Where(e => !e.get_Parameter(BuiltInParameter.ALL_MODEL_MARK).HasValue).Select(e => e.Id).ToHashSet();
var emptied = elements.First(e => !neverSet.Contains(e.Id) || neverSet.Count > 1);
neverSet.Remove(emptied.Id);

object Cell(string? text) => new { isNull = text is null, length = text?.Length, codes = text?.Take(8).Select(c => (int)c).ToArray(), blank = string.IsNullOrWhiteSpace(text) };
using var all = new TransactionGroup(doc, "Blank Mark measurement");
all.Start();
ViewSchedule schedule;
using (var change = new Transaction(doc, "Schedule with blank Marks")) {
    change.Start();
    emptied.get_Parameter(BuiltInParameter.ALL_MODEL_MARK).Set("PE-TEMP");
    emptied.get_Parameter(BuiltInParameter.ALL_MODEL_MARK).Set("");
    var number = 0;
    foreach (var element in elements.Where(e => e.Id != emptied.Id && !neverSet.Contains(e.Id)))
        element.get_Parameter(BuiltInParameter.ALL_MODEL_MARK).Set($"PE-{++number}");
    schedule = ViewSchedule.CreateSchedule(doc, new ElementId(category));
    schedule.Definition.IsItemized = true;
    foreach (var wanted in new[] { BuiltInParameter.ALL_MODEL_MARK, BuiltInParameter.ELEM_FAMILY_AND_TYPE_PARAM })
        schedule.Definition.AddField(schedule.Definition.GetSchedulableFields().First(f => f.ParameterId == new ElementId(wanted)));
    if (change.Commit() != TransactionStatus.Committed) throw new InvalidOperationException("Revit did not commit the schedule");
}
var body = schedule.GetTableData().GetSectionData(SectionType.Body);
var rows = Enumerable.Range(body.FirstRowNumber, body.NumberOfRows).Select(row => new {
    row, type = body.GetCellType(row, body.FirstColumnNumber).ToString(),
    view = schedule.GetCellText(SectionType.Body, row, body.FirstColumnNumber),
    section = body.GetCellText(row, body.FirstColumnNumber),
    second = schedule.GetCellText(SectionType.Body, row, body.FirstColumnNumber + 1)
}).ToList();
var blanks = rows.Where(r => string.IsNullOrWhiteSpace(r.view) && !string.IsNullOrWhiteSpace(r.second)).ToList();
var marked = rows.Count(r => r.view.StartsWith("PE-"));
var result = new { category = category.ToString(), elements = elements.Count, neverSet = neverSet.Count, setToEmpty = 1, bodyRows = rows.Count, marked,
    blankRows = blanks.Count, emptiedReads = new { value = Cell(emptied.get_Parameter(BuiltInParameter.ALL_MODEL_MARK).AsString()),
        has = emptied.get_Parameter(BuiltInParameter.ALL_MODEL_MARK).HasValue },
    distinctBlankCells = blanks.Select(r => new { r.type, view = Cell(r.view), section = Cell(r.section) }).Select(c => Newtonsoft.Json.JsonConvert.SerializeObject(c)).Distinct().ToArray(),
    firstRows = rows.Take(6).ToArray() };
all.RollBack();
Result(result);
