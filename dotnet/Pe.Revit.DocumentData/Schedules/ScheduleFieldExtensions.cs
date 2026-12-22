namespace Pe.Revit.DocumentData.Schedules;

public static class ScheduleFieldExtensions {
    public static void ApplyColumnBasics(
        this ScheduleField field,
        string? heading = null,
        bool? isHidden = null,
        double? sheetColumnWidth = null
    ) {
        if (!string.IsNullOrEmpty(heading))
            field.ColumnHeading = heading;
        if (isHidden is { } hidden)
            field.IsHidden = hidden;
        if (sheetColumnWidth is > 0)
            field.SheetColumnWidth = sheetColumnWidth.Value;
    }
}
