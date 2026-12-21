using Pe.Shared.RevitData.Schedules;

namespace Pe.Revit.DocumentData.Schedules.Apply.HeaderGroups;

public static class HeaderGroupHandler {
    public static void SerializeHeaderGroups(ViewSchedule schedule, List<ScheduleFieldSpec> fieldSpecs) {
        var tableData = schedule.GetTableData();
        var bodySection = tableData.GetSectionData(SectionType.Body);

        if (bodySection == null) return;

        var def = schedule.Definition;

        var visibleColToFieldIdx = new Dictionary<int, int>();
        var visibleColIndex = 0;

        for (var fieldIdx = 0; fieldIdx < def.GetFieldCount(); fieldIdx++) {
            var field = def.GetField(fieldIdx);
            if (!field.IsHidden) {
                visibleColToFieldIdx[visibleColIndex] = fieldIdx;
                visibleColIndex++;
            }
        }

        if (bodySection.NumberOfRows == 0) return;

        var firstRow = bodySection.FirstRowNumber;
        var processedColumns = new HashSet<int>();

        for (var col = bodySection.FirstColumnNumber; col <= bodySection.LastColumnNumber; col++) {
            if (processedColumns.Contains(col)) continue;

            var mergedCell = bodySection.GetMergedCell(firstRow, col);

            if (mergedCell.Right > mergedCell.Left) {
                var groupName = bodySection.GetCellText(firstRow, col);

                for (var tableCol = mergedCell.Left; tableCol <= mergedCell.Right; tableCol++) {
                    var visibleCol = tableCol - bodySection.FirstColumnNumber;
                    if (visibleColToFieldIdx.TryGetValue(visibleCol, out var fieldIdx) && fieldIdx < fieldSpecs.Count)
                        fieldSpecs[fieldIdx] = fieldSpecs[fieldIdx] with { HeaderGroup = groupName };
                    _ = processedColumns.Add(tableCol);
                }
            } else
                _ = processedColumns.Add(col);
        }
    }

    public static (List<string> Applied, List<string> Skipped, List<string> Warnings) ApplyHeaderGroups(
        ViewSchedule schedule,
        List<ScheduleFieldSpec> fieldSpecs) {
        var applied = new List<string>();
        var skipped = new List<string>();
        var warnings = new List<string>();

        var def = schedule.Definition;

        var fieldIndexMap = new Dictionary<string, int>();
        for (var i = 0; i < def.GetFieldCount(); i++) {
            var field = def.GetField(i);
            fieldIndexMap[field.GetName()] = i;
        }

        var groupRanges = new List<(string GroupName, int StartIdx, int EndIdx)>();
        string? currentGroup = null;
        int? groupStart = null;

        for (var i = 0; i < fieldSpecs.Count; i++) {
            var fieldSpec = fieldSpecs[i];

            if (fieldSpec.CalculatedType.HasValue) continue;

            if (!fieldIndexMap.TryGetValue(GetFieldLabel(fieldSpec), out var columnIdx)) continue;

            var headerGroup = fieldSpec.HeaderGroup;

            if (!string.IsNullOrEmpty(headerGroup)) {
                if (headerGroup == currentGroup) {
                    continue;
                }

                if (currentGroup != null && groupStart.HasValue) {
                    var prevEndIdx = columnIdx - 1;
                    if (prevEndIdx >= groupStart.Value)
                        groupRanges.Add((currentGroup, groupStart.Value, prevEndIdx));
                }

                currentGroup = headerGroup;
                groupStart = columnIdx;
            } else {
                if (currentGroup != null && groupStart.HasValue) {
                    var prevEndIdx = columnIdx - 1;
                    if (prevEndIdx >= groupStart.Value)
                        groupRanges.Add((currentGroup, groupStart.Value, prevEndIdx));
                }

                currentGroup = null;
                groupStart = null;
            }
        }

        if (currentGroup != null && groupStart.HasValue) {
            var lastIdx = def.GetFieldCount() - 1;
            if (lastIdx >= groupStart.Value)
                groupRanges.Add((currentGroup, groupStart.Value, lastIdx));
        }

        foreach (var (groupName, startIdx, endIdx) in groupRanges) {
            if (startIdx < endIdx) {
                try {
                    schedule.GroupHeaders(0, startIdx, 0, endIdx, groupName);
                    var groupInfo = $"{groupName} (columns {startIdx + 1}-{endIdx + 1})";
                    applied.Add(groupInfo);
                } catch (Exception ex) {
                    warnings.Add($"Failed to apply header group '{groupName}': {ex.Message}");
                }
            } else
                skipped.Add($"{groupName} (only 1 column)");
        }

        return (applied, skipped, warnings);
    }

    private static string GetFieldLabel(ScheduleFieldSpec spec) {
        var parameter = spec.GetEffectiveParameter();
        return parameter.Name?.Trim() ??
               parameter.Identity?.Name.Trim() ??
               parameter.SharedGuid?.Trim() ??
               string.Empty;
    }
}
