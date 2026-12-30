using System.ComponentModel;
using Newtonsoft.Json;
using Newtonsoft.Json.Converters;

namespace Pe.Shared.RevitData.Schedules;

[Description(
    "Contracts for synthetic data tables: key schedules on a dummy category whose rows are\n" +
    "abstract key elements populated from a fixed shared-parameter column pool. Rows carry a\n" +
    "stable key (the Revit key name) and real element handles, so cells stay addressable by\n" +
    "parameter-links and external UIs while remaining freely editable in Revit's schedule editor.\n            ")]
[JsonConverter(typeof(StringEnumConverter))]
public enum DataTableColumnKind {
    Text,
    Number
}

public record DataTableColumnSpec(string Heading) {
    public DataTableColumnKind Kind { get; init; } = DataTableColumnKind.Text;

    [Description("Sheet column width in feet. Null keeps the Revit default.")]
    public double? ColumnWidth { get; init; }
}

public record DataTableRowSpec(string Key) {
    [Description(
        "Cell values aligned to the table's column order. Numbers are invariant-culture strings.\n" +
        "Null clears a text cell and leaves an empty number cell empty; Revit cannot blank a number it already holds.\n" +
        "A shorter list leaves trailing cells untouched.\n            ")]
    public List<string?> Values { get; init; } = [];
}

public record DataTableSpec(string Name) {
    public List<DataTableColumnSpec> Columns { get; init; } = [];
    public List<DataTableRowSpec> Rows { get; init; } = [];

    [Description("Show the key column in the rendered table. Hidden by default.")]
    public bool ShowKeyColumn { get; init; }

    [Description("Delete existing rows whose key is absent from Rows.")]
    public bool PruneMissingRows { get; init; }
}

public record ScheduleSheetPlacementSpec(string Sheet) {
    [Description("Placement origin on the sheet in feet. Defaults to (1, 1).")]
    public double? OriginX { get; init; }
    public double? OriginY { get; init; }
}

[Description("Upsert one synthetic data table. Authored element schedules apply through `schedule.apply`.")]
public record ScheduleApplyRequest {
    public DataTableSpec Table { get; init; } = null!;

    [Description("Optionally place the resulting schedule on a sheet.")]
    public ScheduleSheetPlacementSpec? Placement { get; init; }

    [Description("Run every step in a transaction that is rolled back. Returned handles are discarded ids.")]
    public bool DryRun { get; init; }
}

public record DataTableColumnHandle(
    string Heading,
    DataTableColumnKind Kind,
    string ParameterName,
    string SharedParameterGuid
) {
    [Description(
        "The column's pool slot within its kind: apply binds the n-th spec column of a kind to slot n, so a column\n" +
        "keeps its parameter (and values) only when re-sent at the same ordinal.\n            ")]
    public int Slot { get; init; }
}

public record DataTableRowHandle(string Key, long ElementId, string UniqueId) {
    public List<string?> Values { get; init; } = [];
}

public record DataTablePlacementHandle(long SheetId, string SheetNumber, string SheetName);

public record DataTableHandle(string Name, long ScheduleId, string ScheduleUniqueId) {
    public List<DataTableColumnHandle> Columns { get; init; } = [];
    public List<DataTableRowHandle> Rows { get; init; } = [];
    public List<DataTablePlacementHandle> Placements { get; init; } = [];
}

public record ScheduleApplyData {
    public bool DryRun { get; init; }
    public DataTableHandle? Table { get; init; }
    public DataTablePlacementHandle? Placement { get; init; }
    public List<string> Warnings { get; init; } = [];
}

public record DataTableDetailRequest {
    [Description("Exact table (schedule) names to read. Empty reads every data table in the document.")]
    public List<string> Names { get; init; } = [];
}

public record DataTableDetailData {
    public List<DataTableHandle> Tables { get; init; } = [];
    public List<RevitDataIssue> Issues { get; init; } = [];
}
