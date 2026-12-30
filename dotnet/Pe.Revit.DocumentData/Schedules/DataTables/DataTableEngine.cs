using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Schedules;

namespace Pe.Revit.DocumentData.Schedules.DataTables;

public static class DataTableEngine {
    public static ScheduleApplyData Apply(Document document, DataTableSpec spec, List<string> warnings) {
        Validate(spec);
        var poolIds = DataTableColumnPool.EnsureBound(document);

        var schedule = FindDataTableSchedule(document, spec.Name)
                       ?? ViewSchedule.CreateKeySchedule(document, ((long)DataTableColumnPool.Category).ToElementId());
        if (!string.Equals(schedule.Name, spec.Name, StringComparison.Ordinal))
            schedule.Name = spec.Name;

        ReconcileFields(schedule, spec, poolIds, warnings);
        document.Regenerate();
        ReconcileRows(document, schedule, spec, warnings);
        document.Regenerate();

        return new ScheduleApplyData {
            Table = Collect(document, schedule),
            Warnings = warnings
        };
    }

    public static DataTableDetailData CollectAll(Document document, DataTableDetailRequest request) {
        var issues = new List<RevitDataIssue>();
        var schedules = document.UserSchedules().Where(schedule => IsDataTableSchedule(document, schedule)).ToList();

        if (request.Names.Count > 0) {
            var wanted = request.Names.ToHashSet(StringComparer.OrdinalIgnoreCase);
            foreach (var name in wanted.Where(name =>
                         !schedules.Any(schedule => string.Equals(schedule.Name, name, StringComparison.OrdinalIgnoreCase)))) {
                issues.Add(new RevitDataIssue(
                    "DataTableNotFound",
                    RevitDataIssueSeverity.Warning,
                    $"No data table named '{name}' exists in the document."));
            }

            schedules = schedules
                .Where(schedule => wanted.Contains(schedule.Name))
                .ToList();
        }

        return new DataTableDetailData {
            Tables = schedules.Select(schedule => Collect(document, schedule)).ToList(),
            Issues = issues
        };
    }

    public static DataTableHandle Collect(Document document, ViewSchedule schedule) {
        var columns = new List<DataTableColumnHandle>();
        var valueFields = new List<DataTableColumnPool.PoolColumn>();
        var definition = schedule.Definition;
        for (var i = 0; i < definition.GetFieldCount(); i++) {
            var field = definition.GetField(i);
            var poolColumn = DataTableColumnPool.Resolve(document, field.ParameterId);
            if (poolColumn == null)
                continue;

            valueFields.Add(poolColumn);
            columns.Add(new DataTableColumnHandle(
                field.ColumnHeading,
                poolColumn.Kind,
                poolColumn.Name,
                poolColumn.Guid.ToString()) {
                Slot = DataTableColumnPool.OfKind(poolColumn.Kind).ToList().FindIndex(c => c.Guid == poolColumn.Guid)
            });
        }

        var rows = new FilteredElementCollector(document, schedule.Id)
            .WhereElementIsNotElementType()
            .Select(keyElement => new DataTableRowHandle(
                RowKey(keyElement),
                keyElement.Id.Value(),
                keyElement.UniqueId) {
                Values = valueFields
                    .Select(poolColumn => ReadCell(keyElement, poolColumn))
                    .ToList()
            })
            .ToList();

        var placements = new FilteredElementCollector(document)
            .OfClass(typeof(ScheduleSheetInstance))
            .Cast<ScheduleSheetInstance>()
            .Where(instance => instance.ScheduleId == schedule.Id)
            .Select(instance => document.GetElement(instance.OwnerViewId))
            .OfType<ViewSheet>()
            .Select(sheet => new DataTablePlacementHandle(sheet.Id.Value(), sheet.SheetNumber, sheet.Name))
            .ToList();

        return new DataTableHandle(schedule.Name, schedule.Id.Value(), schedule.UniqueId) {
            Columns = columns,
            Rows = rows,
            Placements = placements
        };
    }

    public static DataTablePlacementHandle Place(
        Document document,
        ViewSchedule schedule,
        ScheduleSheetPlacementSpec placement
    ) {
        var sheet = Sheets.SheetResolver.ByNumberOrName(document, placement.Sheet)
            ?? throw new ArgumentException($"No sheet is numbered or named '{placement.Sheet}'. Name a sheet that exists, or create it first.");

        var alreadyPlaced = new FilteredElementCollector(document, sheet.Id)
            .OfClass(typeof(ScheduleSheetInstance))
            .Cast<ScheduleSheetInstance>()
            .Any(instance => instance.ScheduleId == schedule.Id);
        if (!alreadyPlaced) {
            var origin = new XYZ(placement.OriginX ?? 1.0, placement.OriginY ?? 1.0, 0);
            _ = ScheduleSheetInstance.Create(document, sheet.Id, schedule.Id, origin);
        }

        return new DataTablePlacementHandle(sheet.Id.Value(), sheet.SheetNumber, sheet.Name);
    }

    public static ViewSchedule? FindDataTableSchedule(Document document, string name) =>
        document.UserSchedules()
            .FirstOrDefault(schedule =>
                string.Equals(schedule.Name, name, StringComparison.OrdinalIgnoreCase) &&
                IsDataTableSchedule(document, schedule));

    private static bool IsDataTableSchedule(Document document, ViewSchedule schedule) {
        if (schedule.IsTemplate || !schedule.Definition.IsKeySchedule)
            return false;
        if (schedule.Definition.CategoryId != ((long)DataTableColumnPool.Category).ToElementId())
            return false;

        var definition = schedule.Definition;
        for (var i = 0; i < definition.GetFieldCount(); i++) {
            if (DataTableColumnPool.IsPoolParameter(document, definition.GetField(i).ParameterId))
                return true;
        }

        return false;
    }

    private static void Validate(DataTableSpec spec) {
        if (string.IsNullOrWhiteSpace(spec.Name))
            throw new ArgumentException("Data table name is required.");
        if (spec.Columns.Count == 0)
            throw new ArgumentException("A data table needs at least one column.");

        foreach (var kind in new[] { DataTableColumnKind.Text, DataTableColumnKind.Number }) {
            var requested = spec.Columns.Count(column => column.Kind == kind);
            var available = DataTableColumnPool.OfKind(kind).Count();
            if (requested > available) {
                throw new ArgumentException(
                    $"Data table requests {requested} {kind} columns; the pool has {available}.");
            }
        }

        var duplicateKeys = spec.Rows
            .GroupBy(row => row.Key, StringComparer.Ordinal)
            .Where(group => group.Count() > 1)
            .Select(group => group.Key)
            .ToList();
        if (duplicateKeys.Count > 0)
            throw new ArgumentException($"Duplicate row keys: {string.Join(", ", duplicateKeys)}.");
        if (spec.Rows.Any(row => string.IsNullOrWhiteSpace(row.Key)))
            throw new ArgumentException("Every row needs a non-empty key.");
    }

    private static void ReconcileFields(
        ViewSchedule schedule,
        DataTableSpec spec,
        Dictionary<Guid, ElementId> poolIds,
        List<string> warnings
    ) {
        var definition = schedule.Definition;

        var assignments = new List<(DataTableColumnSpec Column, DataTableColumnPool.PoolColumn Pool)>();
        foreach (var kind in new[] { DataTableColumnKind.Text, DataTableColumnKind.Number }) {
            var pool = DataTableColumnPool.OfKind(kind).ToList();
            var index = 0;
            foreach (var column in spec.Columns.Where(column => column.Kind == kind))
                assignments.Add((column, pool[index++]));
        }

        var usedIds = assignments
            .Select(assignment => poolIds[assignment.Pool.Guid])
            .ToHashSet();

        for (var i = definition.GetFieldCount() - 1; i >= 0; i--) {
            var field = definition.GetField(i);
            if (DataTableColumnPool.IsPoolParameter(schedule.Document, field.ParameterId) &&
                !usedIds.Contains(field.ParameterId))
                definition.RemoveField(field.FieldId);
        }

        foreach (var (column, pool) in assignments) {
            var parameterId = poolIds[pool.Guid];
            var field = FindField(definition, parameterId);
            if (field == null) {
                var schedulable = definition.GetSchedulableFields()
                    .FirstOrDefault(candidate => candidate.ParameterId == parameterId);
                if (schedulable == null) {
                    warnings.Add($"Pool parameter '{pool.Name}' is not schedulable; column '{column.Heading}' skipped.");
                    continue;
                }

                field = definition.AddField(schedulable);
            }

            field.ApplyColumnBasics(column.Heading, sheetColumnWidth: column.ColumnWidth);
        }

        FindField(definition, ((long)BuiltInParameter.REF_TABLE_ELEM_NAME).ToElementId())
            ?.ApplyColumnBasics(isHidden: !spec.ShowKeyColumn);
    }

    private static void ReconcileRows(
        Document document,
        ViewSchedule schedule,
        DataTableSpec spec,
        List<string> warnings
    ) {
        var existingByKey = CollectKeyElements(document, schedule)
            .GroupBy(RowKey, StringComparer.Ordinal)
            .ToDictionary(group => group.Key, group => group.First(), StringComparer.Ordinal);

        var specKeys = spec.Rows.Select(row => row.Key).ToHashSet(StringComparer.Ordinal);
        if (spec.PruneMissingRows) {
            foreach (var (key, element) in existingByKey.Where(entry => !specKeys.Contains(entry.Key)).ToList()) {
                _ = document.Delete(element.Id);
                _ = existingByKey.Remove(key);
            }
        }

        foreach (var row in spec.Rows) {
            if (!existingByKey.TryGetValue(row.Key, out var element)) {
                element = InsertKeyRow(document, schedule, row.Key);
                existingByKey[row.Key] = element;
            }

            WriteCells(element, spec, row, warnings);
        }
    }

    private static Element InsertKeyRow(Document document, ViewSchedule schedule, string key) {
        // FOOTGUN: Revit Regenerate invalidates TableSectionData after InsertRow. Reusing the section can target stale rows.
        var before = CollectKeyElements(document, schedule).Select(element => element.Id).ToHashSet();
        var body = schedule.GetTableData().GetSectionData(SectionType.Body);
        body.InsertRow(body.LastRowNumber + 1);
        document.Regenerate();

        var created = CollectKeyElements(document, schedule)
                          .FirstOrDefault(element => !before.Contains(element.Id))
                      ?? throw new InvalidOperationException(
                          $"InsertRow produced no new key element for row '{key}'.");

        var keyName = created.get_Parameter(BuiltInParameter.REF_TABLE_ELEM_NAME);
        if (keyName is { IsReadOnly: false })
            _ = keyName.Set(key);
        else
            created.Name = key;
        return created;
    }

    private static void WriteCells(Element element, DataTableSpec spec, DataTableRowSpec row, List<string> warnings) {
        for (var i = 0; i < spec.Columns.Count && i < row.Values.Count; i++) {
            var column = spec.Columns[i];
            var value = row.Values[i];
            var parameter = element.LookupParameter(PoolNameFor(spec, i));
            if (parameter == null) {
                warnings.Add($"Row '{row.Key}': column '{column.Heading}' has no parameter.");
                continue;
            }

            if (string.IsNullOrWhiteSpace(value) && !parameter.HasValue)
                continue;
            if (string.IsNullOrWhiteSpace(value) && column.Kind == DataTableColumnKind.Number)
                throw new ArgumentException(
                    $"Row '{row.Key}', column '{column.Heading}' holds {parameter.AsInvariantString()} and Revit cannot blank a number. Send the number to keep, or move the column to text.");

            if (!parameter.TrySetFromString(value, out var error))
                warnings.Add($"Row '{row.Key}', column '{column.Heading}': {error}");
        }
    }

    private static string PoolNameFor(DataTableSpec spec, int columnIndex) {
        var column = spec.Columns[columnIndex];
        var ordinalWithinKind = spec.Columns
            .Take(columnIndex)
            .Count(candidate => candidate.Kind == column.Kind);
        return DataTableColumnPool.OfKind(column.Kind).ElementAt(ordinalWithinKind).Name;
    }

    private static List<Element> CollectKeyElements(Document document, ViewSchedule schedule) =>
        new FilteredElementCollector(document, schedule.Id)
            .WhereElementIsNotElementType()
            .ToList();

    private static string RowKey(Element keyElement) =>
        keyElement.get_Parameter(BuiltInParameter.REF_TABLE_ELEM_NAME)?.AsString()
        ?? keyElement.Name;

    private static ScheduleField? FindField(ScheduleDefinition definition, ElementId parameterId) {
        for (var i = 0; i < definition.GetFieldCount(); i++) {
            var field = definition.GetField(i);
            if (field.ParameterId == parameterId)
                return field;
        }

        return null;
    }

    private static string? ReadCell(Element keyElement, DataTableColumnPool.PoolColumn poolColumn) =>
        keyElement.LookupParameter(poolColumn.Name)?.AsInvariantString();
}
