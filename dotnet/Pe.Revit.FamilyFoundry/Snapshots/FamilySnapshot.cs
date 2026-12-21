namespace Pe.Revit.FamilyFoundry.Snapshots;

public class FamilySnapshot {
    public string FamilyName { get; init; } = string.Empty;

    public CapturedCollection<ParameterSnapshot>? Parameters { get; set; }

    public CapturedCollection<LookupTableDefinition>? LookupTables { get; set; }
}
